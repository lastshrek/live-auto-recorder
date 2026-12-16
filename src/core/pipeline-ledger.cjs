'use strict';
/**
 * 录制→转写→摘要→推送 流水线账本。
 *
 * 目的：防止「静默漏推」。每场录像有一条可恢复的记录，分阶段跟踪：
 *   pending-transcribe → pending-summary → pending-push → pushed
 * 失败时标记 failed-<step>，从对应步骤重试；只有收到推送成功回执
 * 才允许自动清理临时字幕/文字稿。
 *
 * 两个服务（live-transcribe-daemon、lr-summarizer）共享同一文件，
 * 用文件锁 + 读改写保证并发安全（同机进程）。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// 数据目录与录制 App 保持一致（见 src/util/app-paths.js）：
//   Windows → %USERPROFILE%\live-auto-recorder（便携布局，与安装目录一致）
//   macOS   → ~/Library/Application Support/直播自动录制
// 可用 LR_ROOT 显式覆盖。
function dataRoot() {
  if (process.env.LR_ROOT) return path.resolve(process.env.LR_ROOT);
  if (process.platform === 'win32') {
    const repoRoot = path.join(__dirname, '..', '..');
    if (fs.existsSync(path.join(repoRoot, 'config.json')) || fs.existsSync(path.join(repoRoot, 'package.json'))) {
      return repoRoot;
    }
    const portable = path.join(os.homedir(), 'live-auto-recorder');
    if (fs.existsSync(portable)) return portable;
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '直播自动录制');
  }
  return path.join(os.homedir(), 'Library/Application Support/直播自动录制');
}

const LEDGER = path.join(dataRoot(), 'pipeline-tasks.json');
const LOCK = LEDGER + '.lock';
const STAGES = ['pending-transcribe', 'pending-summary', 'pending-push', 'pushed'];

function empty() {
  return { version: 1, updatedAt: Date.now(), tasks: {} };
}

/** 简单文件锁：创建独占锁文件，失败重试。同机进程足够。 */
function withLock(fn, attempts = 50) {
  let handle;
  for (let i = 0; i < attempts; i++) {
    try {
      handle = fs.openSync(LOCK, 'wx');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // 清理超过 30 秒的陈旧锁
      try {
        if (Date.now() - fs.statSync(LOCK).mtimeMs > 30000) fs.unlinkSync(LOCK);
      } catch {}
      const end = Date.now() + 20;
      while (Date.now() < end) {} // busy wait，锁持有时间极短
    }
  }
  if (!handle) throw new Error('获取账本锁超时');
  try {
    return fn();
  } finally {
    try { fs.closeSync(handle); } catch {}
    try { fs.unlinkSync(LOCK); } catch {}
  }
}

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    if (!d || typeof d !== 'object' || !d.tasks || typeof d.tasks !== 'object') return empty();
    return d;
  } catch (e) {
    if (e.code === 'ENOENT') return empty();
    return empty(); // 损坏时重置，避免整体卡死
  }
}

function write(d) {
  d.updatedAt = Date.now();
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  const tmp = LEDGER + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, LEDGER);
}

/** key 用场次的正式 base 名（不含扩展名） */
function upsert(key, patch) {
  return withLock(() => {
    const d = read();
    const prev = d.tasks[key] || {};
    d.tasks[key] = { ...prev, ...patch, key, updatedAt: Date.now() };
    write(d);
    return d.tasks[key];
  });
}

function get(key) {
  return read().tasks[key] || null;
}

function all() {
  return read().tasks;
}

function remove(key) {
  return withLock(() => {
    const d = read();
    delete d.tasks[key];
    write(d);
  });
}

/** 统计各阶段数量，供 --status 展示积压 */
function summary() {
  const d = read();
  const out = {};
  for (const s of STAGES) out[s] = 0;
  const failed = {};
  for (const t of Object.values(d.tasks)) {
    if (out[t.status] !== undefined) out[t.status]++;
    else if (String(t.status || '').startsWith('failed-')) failed[t.status] = (failed[t.status] || 0) + 1;
  }
  return { updatedAt: d.updatedAt, stages: out, failed, total: Object.keys(d.tasks).length };
}

module.exports = { LEDGER, STAGES, upsert, get, all, remove, summary };
