#!/usr/bin/env node
'use strict';
/**
 * 小时汇报：检查直播录制→实时字幕→摘要推送整条链路，推送到微信(pushplus)。
 * 由 automation 每小时调用一次，独立于 T3 Code 会话，确保用户能收到通知。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');

const HOME = os.homedir();
const ROOT = path.join(__dirname, '..');
const SUMMARY_CFG = '/Users/lastshrek/Documents/Github/lr-summarizer/config.json';

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function fmtTime(ms) {
  try { return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return '?'; }
}

function check() {
  const lines = [];
  const now = new Date();
  lines.push(`**时间**：${now.toLocaleString('zh-CN')}`);

  // 1. 活跃录制
  const jobs = readJson(path.join(HOME, 'Library/Application Support/直播自动录制/recording-jobs.json'), {});
  const active = (jobs.jobs || []).filter(j => ['recording', 'sealing', 'recovering'].includes(j.status));
  lines.push(`**录制**：${active.length} 场` + (active.length ? '\n' + active.map(j =>
    `- ${j.nickname} ${j.status}（${fmtTime(j.updatedAt)}）`).join('\n') : ''));

  // 2. 实时转写状态
  const st = readJson(path.join(ROOT, 'runtime/live-transcribe-state.json'), {});
  const running = st.running || [];
  lines.push(`**实时转写**：${running.length} 路（状态更新 ${fmtTime(st.updatedAt)}）`);
  for (const r of running) lines.push(`- ${r.session} parts=${r.parts} ${r.paused ? '已暂停' : '运行中'}`);

  // 3. ASR 进程是否真活着
  let asrCount = 0;
  try {
    const { execSync } = require('node:child_process');
    const out = execSync("ps -Ao command | grep 'runtime/asr/venv/bin/python3' | grep -v grep", { encoding: 'utf8' });
    asrCount = out.trim().split('\n').filter(Boolean).length;
  } catch {}
  lines.push(`**ASR 进程**：${asrCount} 个`);
  if (running.length && asrCount < running.length) {
    lines.push(`⚠️ **异常**：有 ${running.length} 路转写但只有 ${asrCount} 个 ASR 进程，可能存在静默故障`);
  }

  // 4. 字幕日志
  try {
    const logPath = path.join(HOME, 'Library/Logs/live-recorder-live-asr.log');
    const tail = fs.readFileSync(logPath, 'utf8').trim().split('\n').slice(-3);
    const last = tail[tail.length - 1] || '';
    const m = last.match(/([\d-]+T[\d:.]+Z)/);
    if (m) {
      const age = (Date.now() - new Date(m[1]).getTime()) / 1000;
      lines.push(`**字幕日志**：${last.slice(-80)}${age > 300 ? ` ⚠️ 已 ${Math.round(age)}s 无新内容` : ''}`);
    } else {
      lines.push(`**字幕日志**：${last.slice(-80)}`);
    }
  } catch (e) { lines.push(`字幕日志读取失败: ${e.message}`); }

  // 5. 后台服务
  const { execSync } = require('node:child_process');
  const services = ['com.live-recorder.live-transcribe', 'com.lr.summarizer', 'com.live-recorder.backup115'];
  const svc = [];
  for (const s of services) {
    let state = '未知';
    try {
      const out = execSync(`launchctl print gui/$(id -u)/${s} 2>/dev/null | grep -m1 -E 'state = running|state = not running'`, { encoding: 'utf8' });
      state = out.includes('running') && !out.includes('not running') ? '运行中' : '空闲';
    } catch {}
    svc.push(`${s.split('.').pop()}:${state}`);
  }
  lines.push(`**服务**：${svc.join(' ')}`);

  // 6. 摘要/推送
  try {
    const out = execSync("grep -E '推送成功|跳过' /Users/lastshrek/Documents/Github/lr-summarizer/logs/launchd.out.log | tail -3", { encoding: 'utf8' });
    lines.push(`**最近推送**：\n${out.trim().split('\n').map(l => '- ' + l.slice(0, 120)).join('\n')}`);
  } catch {}

  // 7. 转写队列
  const ts = readJson(path.join(HOME, 'Library/Application Support/直播自动录制/transcribe-state.json'), {});
  const counts = {};
  for (const it of ts.items || []) counts[it.status] = (counts[it.status] || 0) + 1;
  const pending = (counts.queued || 0) + (counts.waiting || 0);
  lines.push(`**转写队列**：${JSON.stringify(counts)}${pending ? ' ⚠️ 有堆积' : ''}`);

  return lines.join('\n\n');
}

function pushplus(title, content) {
  const cfg = readJson(SUMMARY_CFG, {});
  const n = cfg.notify || {};
  if (!n.token) return Promise.resolve({ ok: false, detail: '缺少 notify.token' });
  const payload = JSON.stringify({
    token: n.token, title, content, template: 'markdown', channel: 'wechat',
  });
  return new Promise(resolve => {
    const req = https.request('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 20000,
    }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try { const j = JSON.parse(body); resolve({ ok: j.code === 200, detail: JSON.stringify(j).slice(0, 200) }); }
        catch { resolve({ ok: false, detail: body.slice(0, 200) }); }
      });
    });
    req.on('error', e => resolve({ ok: false, detail: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, detail: 'timeout' }); });
    req.write(payload);
    req.end();
  });
}

(async () => {
  const report = check();
  const title = `直播链路小时汇报 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  console.log(title + '\n' + report);
  const r = await pushplus(title, report);
  console.log('\n推送结果:', JSON.stringify(r));
  if (!r.ok) process.exitCode = 1;
})();
