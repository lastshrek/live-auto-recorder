#!/usr/bin/env node
'use strict';
/**
 * 边录边转写守护进程（独立于录制 App，不修改 App 本体）。
 *
 * 轮询录制目录下的活跃 .flv；对每个新场次启动一条低优先级管道：
 *   ffmpeg(边写边读 flv → 16k 单声道 PCM) | python(live_asr.py → 增量 .live.srt)
 *
 * 关键约束（白天能安心工作）：
 *   - 只给 1 个线程
 *   - 整条管道 nice +15（macOS 无需 sudo；nice +19 需要 root，故用 15）
 *   - 检测到用户在工作（空闲 < 120 秒）时暂停识别，只保留 ffmpeg 缓冲丢弃
 *   - 不碰正在写的 flv；flv 稳定 60 秒（下播）后停止并清理，正式字幕由 App 事后覆盖
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = '/Volumes/DATA/抖音录制';
const CONFIG = path.join(os.homedir(), 'Library/Application Support/直播自动录制/config.json');
const ASR_CONFIG = path.join(ROOT, 'runtime/asr/config.json');
const SCRIPT = path.join(ROOT, 'src/transcribe/live_asr.py');
const STATE = path.join(ROOT, 'runtime/live-transcribe-state.json');
const LOG = path.join(os.homedir(), 'Library/Logs/live-recorder-live-asr.log');

const POLL_MS = 8000;
const STABLE_SEC = 60;      // flv 多久没增长算下播
const USER_BUSY_SEC = 120;  // 空闲小于这个秒数算「在用电脑」
const NICE = 15;
const THREADS = 1;

function log(msg) {
  // launchd 已把 stdout/stderr 重定向到 LOG，这里只写一次，避免重复行
  process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function userBusy() {
  if (process.platform !== 'darwin') return false;
  try {
    const r = spawnSync('ioreg', ['-c', 'IOHIDSystem'], { encoding: 'utf8', timeout: 5000 });
    const m = String(r.stdout).match(/HIDIdleTime\s*=\s*(\d+)/);
    if (!m) return false;
    return Number(m[1]) / 1e9 < USER_BUSY_SEC;
  } catch { return false; }
}

function activeFlvs() {
  const out = [];
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(OUT_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(OUT_DIR, entry.name);
      for (const f of fs.readdirSync(dir)) {
        if (!/_part\d+\.flv$/i.test(f)) continue;
        const p = path.join(dir, f);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.size < 1024 * 1024) continue;
        const age = (now - st.mtimeMs) / 1000;
        if (age > STABLE_SEC) continue;  // 已稳定 = 下播，交给正式转写
        out.push({ path: p, size: st.size, mtime: st.mtimeMs, dir, name: f });
      }
    }
  } catch (e) { log('扫描目录失败: ' + e.message); }
  return out;
}

function liveSrtFor(flv) { return flv.replace(/_part\d+\.flv$/i, '_part1.live.srt').replace(/\.flv$/i, '.live.srt'); }

/** 从 live.srt 生成供摘要服务识别的 .txt（去掉序号与时间轴，保留正文）。 */
function srtToTxt(srtPath, txtPath) {
  const content = fs.readFileSync(srtPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = content.split('\n');
  const text = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (/^\d+$/.test(line) && /-->/.test(lines[i + 1] || '')) { i += 2; continue; }
    if (/-->/.test(line)) { i++; continue; }
    if (line) text.push(line);
    i++;
  }
  if (!text.length) return false;
  fs.writeFileSync(txtPath, text.join('\n') + '\n');
  return true;
}

/** 热词：与正式转写同源（主播名/球队名），降低专名误识别。 */
function hotwordsFor(flv, cfg) {
  try {
    const { autoHotwords, withTeamHotwords } = require('../src/core/hotwords');
    const { ROOT } = require('../src/core/store');
    const nickname = path.basename(path.dirname(flv)).split('_')[0];
    const base = autoHotwords({ inputPath: flv, nickname });
    return withTeamHotwords(base, {
      root: ROOT, enabled: cfg.teamHotwords !== false, limit: cfg.teamHotwordsLimit ?? 6,
    });
  } catch { return ''; }
}

class LiveJob {
  constructor(flv, cfg, asr) {
    this.flv = flv;
    this.srt = liveSrtFor(flv);
    this.cfg = cfg;
    this.asr = asr;
    this.children = [];
    this.lastSize = 0;
    this.stableSince = Date.now();
    this.paused = false;
  }
  start() {
    const ffmpeg = require('ffmpeg-static');
    const py = this.asr.python;
    const niceArgs = ['-n', String(NICE)];
    const ffArgs = ['-v', 'error', '-nostdin', '-rw_timeout', '3000000', '-i', this.flv,
      '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'];
    const asrArgs = [SCRIPT,
      '--model-dir', this.asr.modelDir, '--vad-model', this.asr.vadModel,
      '--srt', this.srt, '--threads', String(THREADS),
      '--max-speech', '10'];
    if (this.cfg.asrLanguage) asrArgs.push('--language', this.cfg.asrLanguage);
    // 实时字幕不传热词：Qwen3-ASR 会把长热词列表本身吐成文字（实测）。
    // 正式转写（静默时段）仍用热词生成高质量字幕，会覆盖 .live.srt。

    const ff = spawn('nice', [...niceArgs, ffmpeg, ...ffArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
    const asr = spawn('nice', [...niceArgs, py, ...asrArgs], { stdio: ['pipe', 'pipe', 'pipe'] });
    ff.stdout.pipe(asr.stdin);
    ff.stderr.on('data', () => {});
    let asrErr = '';
    asr.stderr.on('data', c => {
      const s = String(c);
      asrErr = (asrErr + s).slice(-8000);
      const m = s.match(/LR_LIVE seg=(\d+)/g);
      if (m) log(`字幕 ${path.basename(this.flv)} → ${m[m.length - 1]}`);
    });
    asr.on('error', e => log('ASR 启动失败: ' + e.message));
    ff.on('error', e => log('ffmpeg 启动失败: ' + e.message));
    asr.on('close', code => {
      if (code !== 0 && !this.stopping) log(`ASR 退出(${code}): ${asrErr.slice(-300)}`);
    });
    this.children = [ff, asr];
    log(`启动边录边转写: ${path.basename(this.flv)} → ${path.basename(this.srt)} (nice ${NICE}, ${THREADS}线程)`);
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    for (const c of this.children) { try { c.kill('SIGSTOP'); } catch {} }
    log('用户在工作，暂停实时转写: ' + path.basename(this.flv));
  }
  resume() {
    if (!this.paused) return;
    this.paused = false;
    for (const c of this.children) { try { c.kill('SIGCONT'); } catch {} }
    log('用户已离开，恢复实时转写: ' + path.basename(this.flv));
  }
  stop() {
    this.stopping = true;
    for (const c of this.children) { try { c.kill('SIGTERM'); } catch {} }
    setTimeout(() => { for (const c of this.children) { try { c.kill('SIGKILL'); } catch {} } }, 3000).unref();
  }
}

const jobs = new Map();
let cfg = {}, asrCfg = {};

function tick() {
  cfg = readJson(CONFIG, {}).settings || {};
  if (!asrCfg.python) {
    const a = readJson(ASR_CONFIG, {});
    const py = path.join(ROOT, 'runtime/asr/venv/bin/python3');
    asrCfg = {
      python: fs.existsSync(py) ? py : (a.python || 'python3'),
      modelDir: a.modelDir || path.join(ROOT, 'runtime/asr/models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25'),
      vadModel: a.vadModel || path.join(ROOT, 'runtime/asr/models/silero_vad.onnx'),
    };
  }
  const busy = userBusy();
  const flvs = activeFlvs();
  const seen = new Set();
  for (const f of flvs) {
    seen.add(f.path);
    let job = jobs.get(f.path);
    if (!job) {
      job = new LiveJob(f.path, cfg, asrCfg);
      job.start();
      jobs.set(f.path, job);
    }
    if (f.size > job.lastSize) { job.lastSize = f.size; job.stableSince = Date.now(); }
    if (busy) job.pause(); else job.resume();
  }
  for (const [p, job] of jobs) {
    if (!seen.has(p)) {
      log(`场次结束/稳定，停止实时转写: ${path.basename(p)}（正式字幕随后由 App 生成）`);
      job.stop();
      jobs.delete(p);
      // 下播后立即把实时字幕转成 .txt，触发摘要服务（45秒稳定后总结+推送）。
      // 文件名与实时字幕同源（xxx.live.txt），正式 .txt 由 App 生成在不同命名空间。
      const liveTxt = job.srt.replace('.live.srt', '.live.txt');
      try {
        if (srtToTxt(job.srt, liveTxt)) {
          log(`已生成摘要用文字稿: ${path.basename(liveTxt)} → 等待摘要服务推送`);
        }
      } catch (e) { log(`生成文字稿失败: ${e.message}`); }
      // 正式 .srt 出现后清掉临时字幕和文字稿，避免两套内容混淆。
      // 用延时轮询：App 收尾通常几分钟内完成，最多等 2 小时。
      const tryCleanup = (deadline) => {
        const formal = job.srt.replace('.live.srt', '.srt');
        if (fs.existsSync(formal)) {
          try { fs.unlinkSync(job.srt); } catch {}
          try { fs.unlinkSync(liveTxt); } catch {}
          log(`已清理临时字幕/文字稿（正式字幕已生成）: ${path.basename(job.srt)}`);
          return;
        }
        if (Date.now() < deadline) setTimeout(() => tryCleanup(deadline), 60000).unref();
      };
      tryCleanup(Date.now() + 2 * 3600 * 1000);
    }
  }
  fs.writeFileSync(STATE, JSON.stringify({
    updatedAt: Date.now(),
    userBusy: busy,
    running: [...jobs.values()].map(j => ({ flv: j.flv, srt: j.srt, paused: j.paused, segFile: fs.existsSync(j.srt) })),
  }, null, 2));
}

log(`边录边转写守护启动: nice ${NICE}, ${THREADS}线程, 目录 ${OUT_DIR}`);
tick();
setInterval(tick, POLL_MS);
process.on('SIGTERM', () => { for (const j of jobs.values()) j.stop(); process.exit(0); });
process.on('SIGINT', () => { for (const j of jobs.values()) j.stop(); process.exit(0); });
