// 历史条目的「转录 / 摘要推送」状态计算。
//
// 设计取舍：
//   - 状态以磁盘产物为准：同目录有 .txt/.srt 就算转录完成，有 .摘要.md 就算摘要已生成。
//     这样不依赖 lr-summarizer 的内部状态文件，两个程序各自独立、跨机器也成立。
//   - 转录进行中的实时进度优先用队列快照（有百分比）；队列里没有的，回落到产物文件判断。
//   - stat 结果按 (文件+产物mtime) 缓存 2 秒，避免每秒快照都扫磁盘。
//     产物生成时 mtime 会变，缓存自动失效，不需要主动通知。
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const CACHE_MS = 2000;
const _cache = new Map(); // key -> { at, value }
const _dirCache = new Map(); // dir -> { at, mtimeMs, value:Map<场次签名, {txt,srt,md}> }
let _uploadCache = null;  // { at, mtimeMs, records:Set<绝对路径> }

function _resetCache() { _cache.clear(); _dirCache.clear(); _uploadCache = null; }

// 边录边转守护进程写的是「主播_房间号_20261206_180732.live.srt」或
// 「2026-12-14_主播_13-18-22_未命名主题.live.srt」，与成片文件名不同。
// 用「日期 + 开场时间」当场次签名，把两套命名对起来。
function _sessionSig(name) {
  // 必须带边界，否则「910674086035」会被误当成 9106-74-08。
  const d = String(name).match(/(?:^|[^\d])(\d{4})-?(\d{2})-?(\d{2})(?:[^\d]|$)/);
  if (!d) return '';
  const rest = String(name).slice(d.index + d[0].length);
  const t = rest.match(/(\d{2})-?(\d{2})-?(\d{2})/);
  if (!t) return '';
  return d[1] + d[2] + d[3] + '|' + t[1] + t[2] + t[3];
}

// 本地文件清理后目录里已没有副产物，用成片名推导 .live.* 候选路径去查上传记录。
function _liveCandidates(name) {
  const m = String(name).match(/^(\d{4}-\d{2}-\d{2}(?:凌晨)?_.+?_\d{2}-\d{2}-\d{2})_/);
  if (!m) return { txt: [], srt: [], md: [] };
  const p = m[1] + '_未命名主题.live';
  return { txt: [p + '.txt'], srt: [p + '.srt'], md: [p + '.摘要.md'] };
}

// 扫描录像目录里的 .live.* 副产物，按目录 mtime 缓存，避免每条历史都扫盘。
function _liveIndex(dir) {
  let st;
  try { st = fs.statSync(dir); } catch { return new Map(); }
  const hit = _dirCache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs && Date.now() - hit.at < CACHE_MS) return hit.value;
  const idx = new Map();
  try {
    for (const f of fs.readdirSync(dir)) {
      const sig = _sessionSig(f);
      if (!sig) continue;
      let kinds = idx.get(sig);
      if (!kinds) { kinds = { txt: [], srt: [], md: [] }; idx.set(sig, kinds); }
      const lower = f.toLowerCase();
      if (lower.endsWith('.live.txt')) kinds.txt.push(f);
      else if (lower.endsWith('.live.srt')) kinds.srt.push(f);
      else if (lower.endsWith('.live.摘要.md')) kinds.md.push(f);
    }
  } catch {}
  _dirCache.set(dir, { at: Date.now(), mtimeMs: st.mtimeMs, value: idx });
  if (_dirCache.size > 50) _dirCache.clear();
  return idx;
}

/** 统一成小写绝对路径，避免盘符/分隔符差异导致匹配失败 */
function _norm(p) {
  try { return path.resolve(p).toLowerCase(); } catch { return String(p).toLowerCase(); }
}

/**
 * 读取 115 备份脚本写的 upload-state.json，返回已上传文件的绝对路径集合。
 * 键就是绝对路径，值为 {size, mtimeMs, remote, at}。
 * 按文件 mtime 缓存：备份脚本每天跑一次，重复读 33KB 文件没必要。
 */
function _loadUploaded(statePath) {
  if (!statePath) return new Set();
  try {
    const st = fs.statSync(statePath);
    if (_uploadCache && _uploadCache.mtimeMs === st.mtimeMs && _uploadCache.path === statePath) {
      return _uploadCache.records;
    }
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const records = new Set(Object.keys(data).map(_norm));
    _uploadCache = { path: statePath, mtimeMs: st.mtimeMs, records };
    return records;
  } catch { return new Set(); }
}

/** 把历史条目里的相对文件路径还原成绝对路径 */
function _resolve(entry, fallbackRoot) {
  const file = entry && Array.isArray(entry.files) ? entry.files.find(f => /\.(mp4|mkv|mov|webm|flv)$/i.test(f)) : '';
  if (!file) return '';
  const root = (entry && typeof entry.outRoot === 'string' && entry.outRoot.trim()) || fallbackRoot || '';
  if (!root) return '';
  return path.isAbsolute(file) ? file : path.join(root, file);
}

function _exists(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * 计算单条历史的状态。
 * @param {object} entry 历史条目
 * @param {string} fallbackRoot 当前保存目录（老条目没有 outRoot 时兜底）
 * @param {object} runningMap 转录队列里 file(绝对路径)->item 的映射，含实时进度
 * @param {Set} uploaded 已上传文件绝对路径集合（来自 upload-state.json）
 * @returns {{transcribe:object, summary:object, upload:object}}
 */
function statusFor(entry, fallbackRoot, runningMap, uploaded) {
  const video = _resolve(entry, fallbackRoot);
  if (!video) {
    return {
      transcribe: { status: 'none', label: '—', percent: 0, segments: 0, detail: '' },
      summary: { status: 'none', label: '—', detail: '' },
      upload: { status: 'none', label: '—', detail: '' },
    };
  }

  const base = video.replace(/\.[^.]+$/, '');
  const txt = base + '.txt';
  const srt = base + '.srt';
  const md = base + '.摘要.md';

  // 缓存键带上三个产物的存在状态与 mtime，产物一生成/变化就失效
  const stamp = (p) => { try { const s = fs.statSync(p); return s.isFile() ? s.mtimeMs : 0; } catch { return 0; } };
  const key = [video, stamp(txt), stamp(srt), stamp(md)].join('|');
  let cached = _cache.get(key);
  if (!cached || Date.now() - cached.at > CACHE_MS) {
    const hasTxt = _exists(txt), hasSrt = _exists(srt), hasMd = _exists(md);
    cached = { at: Date.now(), value: { hasTxt, hasSrt, hasMd } };
    _cache.set(key, cached);
    // 缓存别无限涨
    if (_cache.size > 400) _cache.clear();
  }
  const { hasTxt, hasSrt, hasMd } = cached.value;
  // 本地文件可能已上传 115 后被清理；这时以 upload-state.json 的记录兜底，
  // 否则界面会误显示成「未转录 / 未生成」。
  const remoteHas = (p) => !!(uploaded && uploaded.has(_norm(p)));

  // 实时字幕链路(.live.*)与成片同名副产物并存，按场次签名把它们对上。
  const dir = path.dirname(video);
  const liveFiles = _liveIndex(dir).get(_sessionSig(path.basename(video))) || { txt: [], srt: [], md: [] };
  const candidates = _liveCandidates(path.basename(video));
  const liveHas = (k) => liveFiles[k].length > 0;
  const liveRemote = (k) => !!(uploaded &&
    (liveFiles[k].some(f => uploaded.has(_norm(path.join(dir, f)))) ||
      candidates[k].some(f => uploaded.has(_norm(path.join(dir, f))))));
  const txtDone = hasTxt || remoteHas(txt) || liveHas('txt') || liveRemote('txt');
  const srtDone = hasSrt || remoteHas(srt) || liveHas('srt') || liveRemote('srt');
  const mdDone = hasMd || remoteHas(md) || liveHas('md') || liveRemote('md');

  // 转录状态：队列实时进度优先，其次看产物，再次看是否排队
  const live = (runningMap && runningMap.get(video)) || null;
  let transcribe;
  if (live && (live.status === 'processing' || live.status === 'waiting' || live.status === 'queued')) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(live.percent) || 0)));
    transcribe = {
      status: live.status,
      label: live.status === 'processing' ? `转录中 ${pct}%` : '待转录',
      percent: pct,
      segments: live.done || 0,
      detail: live.stage || '',
    };
  } else if (txtDone || srtDone) {
    transcribe = { status: 'done', label: '已转录', percent: 100, segments: 0, detail: '' };
  } else if (live && live.status === 'failed') {
    transcribe = { status: 'failed', label: '转录失败', percent: 0, segments: 0, detail: live.error || '' };
  } else {
    transcribe = { status: 'pending', label: '未转录', percent: 0, segments: 0, detail: '' };
  }

  // 摘要/推送状态：摘要文件存在即视为已生成并推送（推送紧随生成）
  const summary = mdDone
    ? { status: 'done', label: '已推送', detail: '' }
    : { status: 'pending', label: '未生成', detail: '' };

  // 上传状态：以主录像 mp4 是否进 upload-state 为准。
  // 备份脚本按大小匹配，每天 04:00 跑一次；未上传不代表失败，只是还没轮到。
  const isUploaded = uploaded && uploaded.has(_norm(video));
  const upload = isUploaded
    ? { status: 'done', label: '已备份', detail: '已上传 115 网盘' }
    : { status: 'pending', label: '待备份', detail: '等待每日 04:00 备份' };

  return { transcribe, summary, upload };
}

/** 把状态附加到 history 的每条记录上，返回新数组（不改原对象） */
function attach(history, fallbackRoot, transcriberSnapshot, uploadStatePath) {
  if (!Array.isArray(history)) return [];
  const runningMap = new Map();
  for (const it of ((transcriberSnapshot && transcriberSnapshot.items) || [])) {
    if (it && it.file) runningMap.set(it.file, it);
  }
  const run = transcriberSnapshot && transcriberSnapshot.running;
  if (run && run.file) runningMap.set(run.file, run);
  const uploaded = _loadUploaded(uploadStatePath);

  return history.map(h => {
    const s = statusFor(h, fallbackRoot, runningMap, uploaded);
    return { ...h, transcribeStatus: s.transcribe, summaryStatus: s.summary, uploadStatus: s.upload };
  });
}

module.exports = { statusFor, attach, _resetCache, _sessionSig, _liveCandidates };
