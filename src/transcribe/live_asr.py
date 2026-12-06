#!/usr/bin/env python3
"""边录边转写：从 stdin 读 16kHz 单声道 PCM，实时切段识别，增量写 SRT。

设计要点：
- 单线程 + 可由外部 nice 到低优先级，占用极小（实测 1 线程约 5% 一台 20 核机器）。
- Silero VAD 边接收边吐语音段：窗口喂满后立刻取走已完成的段，不等整场结束。
- 每段识别完立刻追加到 SRT，直播中就能看到字幕。
- 不改动原视频/音频文件；ffmpeg 只读正在写入的 flv。

stdin 协议：裸 16-bit 小端单声道 PCM，16kHz；EOF 表示直播结束。
输出：
  - SRT 文件实时增量写入
  - stderr 打印状态行 LR_LIVE status=... seg=N，供 Node 侧观察
  - 退出码 0 正常
"""
import argparse
import json
import os
import sys
import time

for _s in (sys.stdout, sys.stderr):
    try:
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def die(msg, code=2):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False), flush=True)
    sys.exit(code)


def fmt_srt_time(seconds):
    if seconds < 0:
        seconds = 0
    ms = int(round(seconds * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def main():
    ap = argparse.ArgumentParser(description="边录边转写（stdin PCM → 增量 SRT）")
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--vad-model", required=True)
    ap.add_argument("--srt", required=True, help="实时字幕输出路径")
    ap.add_argument("--resume", action="store_true", help="从已有 srt 恢复：跳过已转写的音频时长，字幕追加而非覆盖")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--hotwords", default="")
    ap.add_argument("--language", default="")
    ap.add_argument("--max-speech", type=float, default=10.0)
    ap.add_argument("--vad-threshold", type=float, default=0.5)
    ap.add_argument("--min-silence", type=float, default=0.5)
    ap.add_argument("--min-speech", type=float, default=0.25)
    args = ap.parse_args()

    import numpy as np
    import sherpa_onnx

    vad_cfg = sherpa_onnx.VadModelConfig()
    vad_cfg.silero_vad.model = args.vad_model
    vad_cfg.silero_vad.threshold = args.vad_threshold
    vad_cfg.silero_vad.min_silence_duration = args.min_silence
    vad_cfg.silero_vad.min_speech_duration = args.min_speech
    vad_cfg.silero_vad.max_speech_duration = args.max_speech
    vad_cfg.sample_rate = 16000
    vad = sherpa_onnx.VoiceActivityDetector(vad_cfg, buffer_size_in_seconds=120)

    recognizer = sherpa_onnx.OfflineRecognizer.from_qwen3_asr(
        conv_frontend=os.path.join(args.model_dir, "conv_frontend.onnx"),
        encoder=os.path.join(args.model_dir, "encoder.int8.onnx"),
        decoder=os.path.join(args.model_dir, "decoder.int8.onnx"),
        tokenizer=os.path.join(args.model_dir, "tokenizer"),
        num_threads=args.threads,
        max_new_tokens=256,
        max_total_len=1024,
        hotwords=args.hotwords or "",
    )

    language_ok = False
    if args.language:
        probe = recognizer.create_stream()
        if hasattr(probe, "set_option"):
            try:
                probe.set_option("language", args.language)
                language_ok = True
            except Exception:
                pass

    # 恢复模式：从已有 srt 读回已写条数和最后时间戳，字幕追加而非清空
    import re
    existing_index = 0
    skip_seconds = 0.0
    if args.resume and os.path.exists(args.srt):
        with open(args.srt, encoding="utf-8") as f:
            old = f.read()
        numbers = [int(x) for x in re.findall(r'(?m)^(\d+)$', old)]
        existing_index = max(numbers) if numbers else 0
        times = re.findall(r'(\d{2}):(\d{2}):(\d{2}),(\d{3}) -->', old)
        if times:
            h, m, s, ms = times[-1]
            skip_seconds = int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000
        log_msg = f"恢复模式：已有 {existing_index} 条字幕，跳过前 {skip_seconds:.1f}s 音频"
        print(log_msg, file=sys.stderr, flush=True)
    else:
        with open(args.srt, "w", encoding="utf-8") as f:
            f.write("")

    index = existing_index
    skip_samples = int(skip_seconds * 16000)
    fed_samples = 0         # 本次进程已送入 VAD 的采样数
    sample_pos = skip_samples  # 全局采样位置（用于时间戳）
    window = 512            # Silero 固定窗长（16k 下 32ms）
    buf = bytearray()
    t0 = time.time()

    def flush_segment(start_sample, seg_samples):
        nonlocal index
        stream = recognizer.create_stream()
        if language_ok:
            stream.set_option("language", args.language)
        stream.accept_waveform(16000, seg_samples)
        recognizer.decode_stream(stream)
        text = (stream.result.text or "").strip()
        if not text or text.strip("。，、,.!?！？ ") == "":
            return
        index += 1
        start = start_sample / 16000
        end = start + len(seg_samples) / 16000
        block = f"{index}\n{fmt_srt_time(start)} --> {fmt_srt_time(end)}\n{text}\n\n"
        with open(args.srt, "a", encoding="utf-8") as f:
            f.write(block)
        print(f"LR_LIVE seg={index} start={start:.1f} text={text[:40]}", file=sys.stderr, flush=True)

    def feed_chunk(samples):
        nonlocal fed_samples
        for i in range(0, len(samples), window):
            piece = samples[i:i + window]
            # 恢复模式：丢弃已转写过的音频，但保持 VAD 的采样位置连续
            if fed_samples < skip_samples:
                remain = skip_samples - fed_samples
                if len(piece) <= remain:
                    fed_samples += len(piece)
                    continue
                piece = piece[remain:]
                fed_samples += remain
            vad.accept_waveform(piece)
            while not vad.empty():
                seg = vad.front
                # VAD 的 seg.start 是相对本次已喂入音频的位置，叠加跳过量得到全局时间戳
                flush_segment(skip_samples + int(seg.start), seg.samples.copy())
                vad.pop()
            fed_samples += len(piece)

    try:
        while True:
            raw = sys.stdin.buffer.read(4096)
            if not raw:
                break
            buf.extend(raw)
            # 只处理 16-bit 完整样本
            usable = len(buf) - (len(buf) % 2)
            if usable <= 0:
                continue
            samples = np.frombuffer(bytes(buf[:usable]), dtype="<i2").astype(np.float32) / 32768.0
            buf = buf[usable:]
            feed_chunk(samples)
        # EOF：冲刷 VAD 尾部
        vad.flush()
        while not vad.empty():
            seg = vad.front
            flush_segment(skip_samples + int(seg.start), seg.samples.copy())
            vad.pop()
    except BrokenPipeError:
        pass
    except Exception as e:
        die(f"实时转写异常: {e}", 3)

    elapsed = time.time() - t0
    print(json.dumps({
        "ok": True, "segments": index,
        "seconds": round((skip_samples + fed_samples) / 16000, 1),
        "elapsed": round(elapsed, 1),
        "srt": args.srt,
    }, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
