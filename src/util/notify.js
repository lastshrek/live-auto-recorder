'use strict';
// 跨平台通知：macOS 走 osascript 弹右上角横幅（未签名的 Electron Notification
// 会被系统静默吞掉），其它平台维持 Electron Notification。
// 用户文本一律通过 argv 传入 AppleScript，不拼进脚本字符串，避免引号/换行注入。
const { spawn } = require('node:child_process');

const APPLE_SCRIPT = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"',
  'end run',
].join('\n');

function electronNotify(title, body, Notif) {
  try {
    const N = Notif || require('electron').Notification;
    if (N && typeof N.isSupported === 'function' && N.isSupported()) new N({ title, body }).show();
  } catch {}
}

function notify(title, body, deps = {}) {
  const platform = deps.platform || process.platform;
  const spawnFn = deps.spawn || spawn;
  const Notif = deps.Notification;
  if (platform === 'darwin') {
    try {
      const child = spawnFn('osascript', ['-e', APPLE_SCRIPT, String(title || ''), String(body || '')],
        { stdio: 'ignore', windowsHide: true });
      // 子进程启动失败（osascript 不可用）时回退 Electron 通知。
      if (child && typeof child.once === 'function') child.once('error', () => electronNotify(title, body, Notif));
      return true;
    } catch {
      electronNotify(title, body, Notif);
      return false;
    }
  }
  electronNotify(title, body, Notif);
  return false;
}

module.exports = { notify, APPLE_SCRIPT, electronNotify };
