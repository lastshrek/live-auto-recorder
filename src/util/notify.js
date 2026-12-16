'use strict';
// 跨平台通知：
// - macOS 走 osascript 弹右上角横幅（未签名的 Electron Notification 会被系统静默吞掉）。
// - Windows 优先走 PowerShell WinRT Toast（源码未打包运行也能稳定弹窗，node -e 亦可直接验证），
//   失败时回退 Electron Notification；其它平台直接走 Electron Notification。
// 用户文本一律通过 argv（macOS）或环境变量（Windows）传入，不拼进脚本字符串，避免注入。
const { spawn } = require('node:child_process');

const APPLE_SCRIPT = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"',
  'end run',
].join('\n');

const WIN_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null',
  "function Esc([string]$s) { $s -replace '&','&amp;' -replace '<','&lt;' -replace '>','&gt;' }",
  "$xmlText = \"<toast activationType='foreground'><visual><binding template='ToastGeneric'><text>$(Esc $env:LR_TOAST_TITLE)</text><text>$(Esc $env:LR_TOAST_BODY)</text></binding></visual></toast>\"",
  '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$xml.LoadXml($xmlText)',
  '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
  "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
].join('; ');

const WIN_TOAST_ENCODED = Buffer.from(WIN_TOAST_SCRIPT, 'utf16le').toString('base64');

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
    let fellBack = false;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      electronNotify(title, body, Notif);
    };
    try {
      const child = spawnFn('osascript', ['-e', APPLE_SCRIPT, String(title || ''), String(body || '')],
        { stdio: 'ignore', windowsHide: true });
      // 子进程启动失败（osascript 不可用）时回退 Electron 通知。
      if (child && typeof child.once === 'function') child.once('error', fallback);
      return true;
    } catch {
      fallback();
      return false;
    }
  }
  if (platform === 'win32') {
    let fellBack = false;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      electronNotify(title, body, Notif);
    };
    try {
      const env = {
        ...(deps.env || process.env),
        LR_TOAST_TITLE: String(title || '').slice(0, 120),
        LR_TOAST_BODY: String(body || '').slice(0, 400),
      };
      // 用 UTF-16LE Base64 传给 -EncodedCommand，绕开 CreateProcess 与 PowerShell 双层引号吞转义。
      const child = spawnFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', WIN_TOAST_ENCODED],
        { stdio: 'ignore', windowsHide: true, env },
      );
      if (child && typeof child.once === 'function') {
        child.once('error', fallback);
        child.once('exit', (code) => { if (code !== 0) fallback(); });
      }
      return true;
    } catch {
      fallback();
      return false;
    }
  }
  electronNotify(title, body, Notif);
  return false;
}

module.exports = { notify, APPLE_SCRIPT, WIN_TOAST_SCRIPT, electronNotify };
