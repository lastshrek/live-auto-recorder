#!/usr/bin/env node
'use strict';
/**
 * 边录边转写守护进程（独立于录制 App，不修改 App 本体）。
 *
 * 轮询录制目录下的活跃 .flv；按「场次」启动一条低优先级管道：
 *   ffmpeg(边写边读该场所有 flv → 16k 单声道 PCM) | python(live_asr.py → 增量 .live.srt)
 *
 * 场次 = 主播目录 + 开播时间戳，例如 天津&杨哥_933896025404_20261206_140811。
 * 断流重连产生的 part2/part3 属于同一场次，共用一条转写管道，避免多进程
 * 写同一个 srt 互相踩踏。新分片出现时重启 ffmpeg（concat 全部 part），
 * Python 侧通过 --start-offset 跳过已转写的音频，继续往后写。
 *
 * 关键约束（白天能安心工作）：
 *   - 只给 1 个线程；整条管道 nice +15
 *   - 检测用户在工作（空闲 < 120 秒）时暂停识别
 *   - 不碰正在写的 flv；所有分片稳定 60 秒（下播）后停止并转 txt 触发摘要
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const ledger = require('../src/core/pipeline-ledger.cjs');

const ROOT = path.join(__dirname, '..');
const IS_WIN = process.platform === 'win32';
// 数据目录与 App 一致，可用 LR_ROOT 覆盖
function dataRoot() {
  if (process.env.LR_ROOT) return path.resolve(process.env.LR_ROOT);
  if (IS_WIN) {
    if (fs.existsSync(path.join(ROOT, 'config.json')) || fs.existsSync(path.join(ROOT, 'package.json'))) {
      return ROOT;
    }
    const portable = path.join(os.homedir(), 'live-auto-recorder');
    if (fs.existsSync(portable)) return portable;
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '直播自动录制');
  }
  return path.join(os.homedir(), 'Library/Application Support/直播自动录制');
}
const DATA = dataRoot();
const CONFIG = path.join(DATA, 'config.json');
const ASR_CONFIG = path.join(ROOT, 'runtime/asr/config.json');
const SCRIPT = path.join(ROOT, 'src/transcribe/live_asr.py');
const STATE = path.join(ROOT, 'runtime/live-transcribe-state.json');
const LOG = IS_WIN
  ? path.join(DATA, 'logs', 'live-recorder-live-asr.log')
  : path.join(os.homedir(), 'Library/Logs/live-recorder-live-asr.log');
// 录像根目录从 config.outputDir 读（相对路径按数据目录解析），回退到平台默认值
function resolveOutDir() {
  const cfg = readJson(CONFIG, {}).settings || {};
  const raw = cfg.outputDir;
  if (!raw) return IS_WIN ? path.join(DATA, 'recordings') : '/Volumes/DATA/抖音录制';
  return path.isAbsolute(raw) ? raw : path.resolve(DATA, raw);
}
let OUT_DIR = resolveOutDir();

const POLL_MS = 8000;
const STABLE_SEC = 60;      // 所有分片多久没增长算下播
const USER_BUSY_SEC = 120;  // 空闲小于这个秒数算「在用电脑」
const NICE = 15;
const THREADS = 1;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  if (IS_WIN) {
    try {
      fs.mkdirSync(path.dirname(LOG), { recursive: true });
      fs.appendFileSync(LOG, line);
    } catch {}
  }
  process.stdout.write(line);
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function userBusy() {
  // Windows 上暂无可靠的空闲检测；返回 false 表示不暂停（1 线程占用很小，无需暂停）
  if (process.platform !== 'darwin') return false;
  try {
    const r = spawnSync('ioreg', ['-c', 'IOHIDSystem'], { encoding: 'utf8', timeout: 5000 });
    const m = String(r.stdout).match(/HIDIdleTime\s*=\s*(\d+)/);
    if (!m) return false;
    return Number(m[1]) / 1e9 < USER_BUSY_SEC;
  } catch { return false; }
}

/** 扫描所有活跃 flv，按场次分组。场次 key = 目录名 + 开播时间戳。 */
function activeSessions() {
  const all = new Map();
  const now = Date.now();
  // 第一遍：收集所有分片（不管 mtime），按场次分组
  try {
    for (const entry of fs.readdirSync(OUT_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || /损坏原片备份/.test(entry.name)) continue;
      const dir = path.join(OUT_DIR, entry.name);
      for (const f of fs.readdirSync(dir)) {
        const m = f.match(/^(.+)_part(\d+)\.flv$/i);
        if (!m) continue;
        const p = path.join(dir, f);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.size < 1024 * 1024) continue;
        const key = path.join(dir, m[1]);  // 目录 + 开播时间戳（不含 _partN）
        if (!all.has(key)) all.set(key, { key, dir, base: m[1], parts: [], newest: 0, active: false });
        const s = all.get(key);
        s.parts.push({ path: p, part: Number(m[2]), size: st.size, mtime: st.mtimeMs });
        s.newest = Math.max(s.newest, st.mtimeMs);
        // 只要有一个分片最近在写，整个场次就算活跃
        if ((now - st.mtimeMs) / 1000 <= STABLE_SEC) s.active = true;
      }
    }
  } catch (e) { log('扫描目录失败: ' + e.message); }
  // 第二遍：只保留活跃场次；活跃场次包含它的所有分片（含已稳定的旧分片）
  const out = new Map();
  for (const [key, s] of all) {
    if (!s.active) continue;
    s.parts.sort((a, b) => a.part - b.part);
    out.set(key, s);
  }
  return out;
}

/**
 * ffmpeg concat 读取某场所有 flv，输出 16k 单声道 PCM。
 * 用 concat 协议（文件列表）让多个分片无缝拼接成一个音频流。
 */
function buildConcatList(session, listPath) {
  const lines = session.parts.map(p => `file '${p.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listPath, lines.join('\n') + '\n');
}

/**
 * 实时字幕的原始名「主播_房间号_20261206_140811」转成摘要服务可解析的正式名：
 *   「2026-12-06_主播_14-08-11_未命名主题」
 * 这样推送标题能解析出「主播 2026年12月6日：14:08 场次」，
 * 而不是回退到只有主播名。
 */
function formalBaseFromSession(session) {
  const m = session.base.match(/^(.+)_(\d+)_(\d{8})_(\d{6})$/);
  if (!m) return null;
  const [, nick, , dateStr, timeStr] = m;
  const y = dateStr.slice(0, 4), mo = dateStr.slice(4, 6), d = dateStr.slice(6, 8);
  const hh = timeStr.slice(0, 2), mm = timeStr.slice(2, 4), ss = timeStr.slice(4, 6);
  const nickClean = nick.replace(/（$/g, '');   // 截断的半括号修复由 session.js 处理
  return `${y}-${mo}-${d}_${nickClean}_${hh}-${mm}-${ss}_未命名主题`;
}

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

class LiveJob {
  constructor(session, cfg, asr) {
    this.session = session;
    this.key = session.key;
    this.srt = path.join(session.dir, session.base + '.live.srt');
    // 后缀不带 .txt，避免摘要服务扫描 .txt 时把 concat 清单误当字幕
    this.concatList = path.join(session.dir, session.base + '.live.concat');
    this.cfg = cfg;
    this.asr = asr;
    this.children = [];
    this.partCount = 0;
    this.paused = false;
    this.stopping = false;
  }

  start() {
    const ffmpeg = require('ffmpeg-static');
    const py = this.asr.python;
    // Windows 没有 nice 命令，直接启动；1 线程占用很小足够温和
    const niceArgs = IS_WIN ? [] : ['-n', String(NICE)];
    const launcher = IS_WIN ? null : 'nice';
    buildConcatList(this.session, this.concatList);
    const ffArgs = ['-v', 'error', '-nostdin', '-rw_timeout', '3000000',
      '-f', 'concat', '-safe', '0', '-i', this.concatList,
      '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'];
    const asrArgs = [SCRIPT,
      '--model-dir', this.asr.modelDir, '--vad-model', this.asr.vadModel,
      '--srt', this.srt, '--threads', String(THREADS), '--max-speech', '10'];
    if (this.needResume) asrArgs.push('--resume');
    if (this.cfg.asrLanguage) asrArgs.push('--language', this.cfg.asrLanguage);
    // 实时字幕不传热词：Qwen3-ASR 会把长热词列表本身吐成文字（实测）。

    const ff = launcher
      ? spawn(launcher, [...niceArgs, ffmpeg, ...ffArgs], { stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(ffmpeg, ffArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const asr = launcher
      ? spawn(launcher, [...niceArgs, py, ...asrArgs], { stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(py, asrArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    // EPIPE 保护：任一端退出时，另一端写入会抛错，必须捕获，否则整个守护进程崩溃。
    ff.stdout.on('error', () => {});
    asr.stdin.on('error', () => {});
    ff.stdout.pipe(asr.stdin);
    ff.stderr.on('data', () => {});
    let asrErr = '';
    asr.stderr.on('data', c => {
      const s = String(c);
      asrErr = (asrErr + s).slice(-8000);
      const m = s.match(/LR_LIVE seg=(\d+)/g);
      if (m) log(`字幕 ${path.basename(this.key)} → ${m[m.length - 1]}`);
    });
    asr.on('error', e => log('ASR 启动失败: ' + e.message));
    ff.on('error', e => log('ffmpeg 启动失败: ' + e.message));
    asr.on('close', code => {
      if (code !== 0 && !this.stopping) log(`ASR 退出(${code}): ${asrErr.slice(-300)}`);
    });
    this.children = [ff, asr];
    this.partCount = this.session.parts.length;
    log(`启动边录边转写: ${path.basename(this.key)} (${this.partCount}分片) → ${path.basename(this.srt)} (${IS_WIN ? 'win32' : 'nice ' + NICE}, ${THREADS}线程)`);
  }

  /** 出现新分片时，重启整条管道：Python 用 --resume 从已有 srt 接续，不重复写字幕。 */
  onNewParts(session) {
    log(`新分片加入，重启转写管道: ${path.basename(this.key)} (${session.parts.length}分片)`);
    this.stop();
    this.stopping = false;
    this.session = session;
    this.needResume = true;   // 下一轮 start 会用 --resume 接续已有字幕
    this.start();
  }

  pause() {
    if (this.paused || IS_WIN) return; // Windows 无 SIGSTOP，且 1 线程占用很小无需暂停
    this.paused = true;
    for (const c of this.children) { try { c.kill('SIGSTOP'); } catch {} }
    log('用户在工作，暂停实时转写: ' + path.basename(this.key));
  }
  resume() {
    if (!this.paused || IS_WIN) return;
    this.paused = false;
    for (const c of this.children) { try { c.kill('SIGCONT'); } catch {} }
    log('用户已离开，恢复实时转写: ' + path.basename(this.key));
  }
  stop() {
    this.stopping = true;
    // 捕获当前子进程的局部快照：延时强杀只针对这一批旧进程。
    // 否则重启后 start() 替换了 this.children，3 秒前的 setTimeout 会杀掉新进程，
    // 形成「启动→3秒被杀→检测死亡→重启」的死循环。
    const old = this.children;
    for (const c of old) { try { c.kill('SIGTERM'); } catch {} }
    setTimeout(() => { for (const c of old) { try { c.kill('SIGKILL'); } catch {} } }, 3000).unref();
  }

  /** ASR 进程是否还活着（ffmpeg 可能提前读完后退出，只看 python）。 */
  isAlive() {
    const asr = this.children[1];
    return !!asr && asr.exitCode === null && asr.signalCode === null && !asr.killed;
  }
}

const jobs = new Map();
let cfg = {}, asrCfg = {};

function tick() {
  cfg = readJson(CONFIG, {}).settings || {};
  OUT_DIR = resolveOutDir(); // 配置热更新（改了 outputDir 不用重启守护）
  if (!asrCfg.python) {
    const a = readJson(ASR_CONFIG, {});
    const py = IS_WIN
      ? path.join(ROOT, 'runtime/asr/venv/Scripts/python.exe')
      : path.join(ROOT, 'runtime/asr/venv/bin/python3');
    asrCfg = {
      python: fs.existsSync(py) ? py : (a.python || (IS_WIN ? 'python' : 'python3')),
      modelDir: a.modelDir || path.join(ROOT, 'runtime/asr/models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25'),
      vadModel: a.vadModel || path.join(ROOT, 'runtime/asr/models/silero_vad.onnx'),
    };
  }
  const busy = userBusy();
  const sessions = activeSessions();
  for (const [key, session] of sessions) {
    let job = jobs.get(key);
    if (!job) {
      job = new LiveJob(session, cfg, asrCfg);
      job.start();
      jobs.set(key, job);
    } else if (!job.isAlive()) {
      // 子进程意外退出（管道破裂等）：重启管道，--resume 从已有字幕接续
      log(`检测到转写进程已退出，重启中: ${path.basename(key)}`);
      job.stop();
      job.stopping = false;
      job.needResume = true;
      job.start();
    } else if (session.parts.length !== job.partCount) {
      job.onNewParts(session);
    }
    if (busy) job.pause(); else job.resume();
  }
  for (const [key, job] of jobs) {
    if (!sessions.has(key)) {
      log(`场次结束，停止实时转写: ${path.basename(key)}（正式字幕随后由 App 生成）`);
      job.stop();
      jobs.delete(key);
      // 用正式命名格式生成 .live.txt，让摘要服务解析出完整标题（含场次时间）
      const formal = formalBaseFromSession(job.session);
      const liveTxt = formal
        ? path.join(job.session.dir, formal + '.live.txt')
        : job.srt.replace('.live.srt', '.live.txt');
      const formalSrt = formal ? path.join(job.session.dir, formal + '.live.srt') : null;
      try {
        if (srtToTxt(job.srt, liveTxt)) {
          // 摘要服务按「同名 .srt」解析时间轴生成时间线。
          const srtReady = formalSrt ? (fs.copyFileSync(job.srt, formalSrt), true) : false;
          // 登记账本：摘要服务据此接手；清理必须等 status=pushed。
          ledger.upsert(liveTxt, {
            status: 'pending-summary',
            txt: liveTxt,
            srt: formalSrt || job.srt,
            video: path.join(job.session.dir, formal ? formal + '.mp4' : job.session.base + '.mp4'),
            dir: job.session.dir,
            createdAt: Date.now(),
            lastError: '',
          });
          log(`已生成文字稿+时间轴并登记账本: ${path.basename(liveTxt)} (srt=${srtReady}) → 等待摘要服务`);
        }
      } catch (e) {
        log(`生成文字稿失败: ${e.message}`);
        ledger.upsert(liveTxt, { status: 'failed-transcribe', lastError: e.message, lastAttempt: Date.now() });
      }
      // 清理：只有收到推送成功回执（账本 status=pushed）才删临时文件。
      // 注意：正式命名的 .live.txt / .live.srt 需保留给 115 备份脚本上传与保留期清理，
      // 这里只删原始命名的冗余 .live.srt（job.srt）与 .live.concat，否则 history-status 会回退成「未转录」。
      const tryCleanup = (deadline) => {
        const rec = ledger.get(liveTxt);
        if (rec && rec.status === 'pushed') {
          if (formalSrt && formalSrt !== job.srt) {
            try { fs.unlinkSync(job.srt); } catch {}
          }
          try { fs.unlinkSync(job.concatList); } catch {}
          log(`推送已确认，清理临时文件: ${path.basename(liveTxt)}`);
          return;
        }
        if (rec && rec.status === 'skipped') {
          try { fs.unlinkSync(job.concatList); } catch {}
          return;
        }
        if (Date.now() < deadline) setTimeout(() => tryCleanup(deadline), 60000).unref();
        else log(`警告：超时仍未收到推送回执，保留临时文件: ${path.basename(liveTxt)}`);
      };
      tryCleanup(Date.now() + 12 * 3600 * 1000);
    }
  }
  fs.writeFileSync(STATE, JSON.stringify({
    updatedAt: Date.now(),
    userBusy: busy,
    pipeline: ledger.summary(),
    running: [...jobs.values()].map(j => ({
      session: path.basename(j.key), srt: j.srt, paused: j.paused,
      parts: j.partCount, segFile: fs.existsSync(j.srt),
    })),
  }, null, 2));
}

log(`边录边转写守护启动: nice ${NICE}, ${THREADS}线程, 目录 ${OUT_DIR}`);
tick();
setInterval(tick, POLL_MS);
process.on('SIGTERM', () => { for (const j of jobs.values()) j.stop(); process.exit(0); });
process.on('SIGINT', () => { for (const j of jobs.values()) j.stop(); process.exit(0); });
process.on('uncaughtException', e => log('未捕获异常（已忽略，守护继续）: ' + e.message));
