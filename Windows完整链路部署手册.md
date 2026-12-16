# Windows 完整链路部署手册（与 macOS 功能对齐）

> 适用：Windows 10/11 x64。目标是让 Windows 上的整条链路和当前 macOS 1.0.6 完全一致：
> **录制 → 实时字幕 → 摘要推送 → 115 备份 → 系统通知**。
>
> 本文是唯一的 Windows 部署与验收手册，已合并并取代旧的 `AGENT-WINDOWS-SETUP.md`、`Windows接入指南.md` 与 `Windows完整部署联调指南.md`。

### 给执行人 / AI 智能体的前置规则

1. **严格按步骤与镜像执行**：不要擅自删改脚本内置的国内镜像、不要跳过验收命令。
2. **每步验收通过再往下走**：看到期望输出再进入下一步；任何一步报错即停并保留原文报错。
3. **参数一次性问齐**：先确认第 2 节的 4 个参数，再开始执行。
4. **路径规范**：录像目录一律放在非系统盘（如 `D:\抖音录制`），App 不要放进 `C:\Program Files`。

---

## 0. 一条完整的数据流

```
开播（弹开播横幅）→ App 录 flv → 实时转写写 .live.srt
  → 下播确认立即弹「<主播> 下播了」横幅（不等转封装）
  → 实时转写转出正式命名 .live.txt + .live.srt → 登记账本 pending-summary
  → 摘要服务生成 .摘要.md → 微信 PushPlus 推送 → 账本标 pushed 并清理冗余临时文件
  → App 收尾出 _纯享版.mp4（静默时段排队到 01:00 执行）
  → 115 备份每小时第 5 分钟上传（含 .live.* 副产物，本地保留 7 天）
```

## 1. 功能对齐表

| 能力 | macOS（当前线上） | Windows（本手册） |
|---|---|---|
| 录制 App | `/Applications/直播自动录制.app` | `%USERPROFILE%\live-auto-recorder`，`启动直播录制.bat` / `npm start` |
| 应用数据目录 | `~/Library/Application Support/直播自动录制` | `%USERPROFILE%\live-auto-recorder`（便携布局） |
| 录像目录 | `config.outputDir` | `D:\抖音录制`（与摘要服务 `watchDirs` 同一目录） |
| 录制画质 | `lowest`（省 70–85% 体积） | `lowest`（完全相同） |
| 实时转写 | launchd `com.live-recorder.live-transcribe` | 任务计划 `LiveRecorder-LiveTranscribe`（登录自启+崩溃重启） |
| 摘要推送 | launchd `com.lr.summarizer` | 任务计划 `LiveRecorder-Summarizer` + `lr-summarizer` |
| 115 备份 | launchd `com.live-recorder.backup115`，每小时 `:05` | 任务计划 `LiveRecorder-Backup115`，每小时 `:05` |
| 开播/下播通知 | `osascript` 右上角横幅 | PowerShell WinRT Toast（失败回退 Electron 通知） |
| 后处理静默时段 | `05:00 → 01:00`（封存排到凌晨 1 点） | 完全相同 |
| 字幕状态识别 | `history-status` 识别 `.live.*` 副产物 | 完全相同 |
| 账本闭环 | `pending-summary → pushed` | 完全相同 |
| 115 上传 | `backup-p115.py` 直连，绑定物理网卡绕开 xgCloud | `backup-p115.py` 直连，Windows 无 TUN 跳过绑定 |

---

## 2. 开工前准备 4 个参数

一次性确认，别中途反复打断：

1. **录像目录**：默认 `D:\抖音录制`，必须是绝对路径、非系统盘。
2. **PushPlus token**：微信推送用，从 pushplus.plus 扫码获取，或从旧机器 `lr-summarizer\config.json` 的 `notify.token` 复制。
3. **摘要模型**：优先 `codex` CLI（已登录 ChatGPT）；没有则准备 OpenAI 兼容接口的 `baseUrl / model / apiKey`。
4. **115 cookie**：`%USERPROFILE%\.config\115\backup-cookie.txt`，内容形如 `UID=...; CID=...; SEID=...; KID=...`。需用户自己扫码登录获取。

---

## 3. 安装录制 App 与 Python（零环境一键）

### 3.1 装录制 App（自动装 Node.js 22.12+ 与项目依赖）

打开 PowerShell（普通或管理员均可）：

```powershell
$env:LR_INSTALL_DIR = "$env:USERPROFILE\live-auto-recorder"
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install.ps1 | iex
```

> 若后续希望直接用 `git pull` 升级（而不是重新下 zip），可先装 Git，然后用 `git clone https://github.com/lastshrek/live-auto-recorder.git "$env:USERPROFILE\live-auto-recorder"` 后再跑上面的脚本（脚本会自动复用已有目录并跑完 `npm run install:win`）。

### 3.2 装 Python 3.12（ASR 转写与 115 备份必需）

> 推荐 **Python 3.10–3.13**（`sherpa-onnx` 对这些版本均有预编译轮子，避免 3.14 无轮子报错）。

```powershell
winget install Python.Python.3.12
```

或从 `https://www.python.org/downloads/` 下载安装包，安装时**务必勾选 `Add python.exe to PATH`**。装完**重开一个新的 PowerShell** 让 PATH 生效。

**验收**：

```powershell
node -v
python --version
Test-Path "$env:USERPROFILE\live-auto-recorder\scripts\live-transcribe-daemon.cjs"
```

期望：Node ≥ `v22.12`，Python 在 `3.10`–`3.13` 之间，第三项输出 `True`。

---

## 4. 配置 App 并建录像目录

先建好录像目录（避免后续命令因目录不存在失败）：

```powershell
New-Item -ItemType Directory -Force -Path "D:\抖音录制" | Out-Null
```

编辑 `$env:USERPROFILE\live-auto-recorder\config.json`（若文件尚不存在可直接新建；务必用无 BOM 的 UTF-8 保存）：

```json
{
  "watchlist": [],
  "settings": {
    "outputDir": "D:\\抖音录制",
    "quality": "lowest",
    "autoTranscribe": false,
    "asrLanguage": "Tianjin",
    "teamHotwords": true,
    "teamHotwordsLimit": 25,
    "postQuietEnabled": true,
    "postQuietStart": "05:00",
    "postQuietEnd": "01:00",
    "preventSleep": true,
    "autoStart": true,
    "upload115": false
  }
}
```

要点：

- `outputDir` 必须是绝对路径，双反斜杠，和摘要服务 `watchDirs` 指向同一目录。
- `quality: "lowest"`：和 macOS 线上一致，稳定取最低档直拷（省 70–85% 磁盘；需要原画改成 `"highest"`）。
- `autoTranscribe: false`：正式转写由实时链路负责，关闭避免重复排队占 CPU。
- `postQuietStart/End = 05:00/01:00`：白天到半夜封存排队，凌晨 1 点处理、5 点前清完；字幕推送走独立守护，不受影响。
- `upload115: false`：115 备份由 `backup-p115.py` 定时任务负责，不要开 App 内置 OpenList 上传，否则两边会争 `upload-state.json`。

**验收**：

```powershell
Get-Content "$env:USERPROFILE\live-auto-recorder\config.json" |
  ConvertFrom-Json | Select-Object -ExpandProperty settings |
  Select-Object outputDir, quality, autoTranscribe, postQuietStart, postQuietEnd, upload115
```

---

## 5. 装 ASR 转写环境

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
$env:LR_PIP_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"
npm run transcribe:setup
```

下载 `sherpa-onnx` + `Qwen3-ASR` 模型（约 850MB）。

**验收**：

```powershell
npm run transcribe:check
& "$env:USERPROFILE\live-auto-recorder\runtime\asr\venv\Scripts\python.exe" -c "import sherpa_onnx; print(sherpa_onnx.__version__)"
```

期望：`transcribe:check` 退出码 0，打印版本号。

---

## 6. 装 115 备份环境

```powershell
python -m venv C:\p115venv
C:\p115venv\Scripts\pip install -i https://pypi.tuna.tsinghua.edu.cn/simple p115client
```

写入 115 cookie（**必须无 BOM UTF-8**；不要在 Windows PowerShell 5.1 里用 `Set-Content -Encoding utf8`，否则会带 `\ufeff` BOM 导致 HTTP 头出错）：

```powershell
$dir = "$env:USERPROFILE\.config\115"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
[IO.File]::WriteAllText("$dir\backup-cookie.txt", "UID=xxx; CID=xxx; SEID=xxx; KID=xxx", [Text.UTF8Encoding]::new($false))
```

**验收**（验证依赖 + cookie 在线鉴权 + 本地目录扫描三项连通）：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
& C:\p115venv\Scripts\python.exe -c "import p115client; print('ok')"
& C:\p115venv\Scripts\python.exe scripts\backup-p115.py --check-auth
& C:\p115venv\Scripts\python.exe scripts\backup-p115.py --dry-run
```

期望：第一条输出 `ok`；第二条输出 `115 鉴权通过: <昵称> (uid=...)`；第三条无报错并输出 `共 X 个文件，已传 Y 个，待传 Z 个`。

---

## 7. 一键注册三个后台任务（任务计划程序）

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\install-services-windows.ps1
```

> 若普通 PowerShell 提示权限不足（如「拒绝访问」），请右键 PowerShell 选择「以管理员身份运行」后再执行脚本（仍会使用当前登录用户身份注册任务）。

脚本会自动完成：

1. 若父目录没有 `lr-summarizer` 则自动 clone（或下载 zip）并 `npm install`。
2. 在 `<APP>\tools\` 生成静默启动器（`run-*.vbs`，无黑框弹窗，自动注入 `LR_ROOT` 和 `PYTHONUTF8=1`，并落盘日志）。
3. 以**当前登录用户身份**注册三个 Windows 任务计划（无需额外密码、可读取当前用户 `.codex` 登录态）：
   - `LiveRecorder-LiveTranscribe`：实时转写守护（登录自启 + 崩溃 1 分钟后自动重启 + 无运行时长限制）
   - `LiveRecorder-Summarizer`：摘要推送服务（同上）
   - `LiveRecorder-Backup115`：115 备份（每小时 `:05` 执行）

### 配置 `<父目录>\lr-summarizer\config.json`

若该文件是从 `config.example.json` 新生成的，按第 2 步参数编辑为与 macOS 线上一致的配置：

```json
{
  "enabled": true,
  "watchDirs": [
    "D:\\抖音录制"
  ],
  "api": {
    "provider": "codex",
    "codexPath": "C:\\Users\\<你>\\AppData\\Local\\Programs\\...\\codex.exe",
    "model": "gpt-6-luna",
    "timeoutMs": 900000
  },
  "useTimestamps": true,
  "minChars": 60,
  "minEffectiveChars": 60,
  "maxChunkChars": 6000,
  "stableSeconds": 45,
  "pollSeconds": 20,
  "outputSuffix": ".摘要.md",
  "requestIntervalMs": 1500,
  "maxAttempts": 3,
  "retryCooldownMs": 1800000,
  "logDir": "logs",
  "stateFile": "state.json",
  "notify": {
    "channel": "pushplus",
    "token": "<第2步的token>",
    "pushBody": "full",
    "pushSections": [
      "一句话概括",
      "主要内容",
      "时间线",
      "提及的人物与名词",
      "值得记录的观点或金句",
      "详细纪要"
    ],
    "toast": true,
    "cooldownMs": 900000,
    "notifyOnSuccess": true,
    "timeoutSec": 20,
    "pushGapMs": 45000
  }
}
```

- **没有 Codex CLI 时**：直接把 OpenAI 兼容参数写在 `api` 顶层（**不要**放进 `api.fallback` 后留空顶层，否则缺少 `api.apiKey` 会直接报错退出）：

```json
"api": {
  "provider": "openai-compatible",
  "baseUrl": "https://api.example.com/v1",
  "model": "deepseek-chat",
  "apiKey": "sk-xxx",
  "timeoutMs": 180000
}
```

- **若 Codex CLI 需要走本机代理**：在 Windows 用户环境变量里配置 `HTTP_PROXY` / `HTTPS_PROXY`（如 `http://127.0.0.1:7897`）；PushPlus 推送代码已内置 `--noproxy *` 强制直连，不会被代理干扰。

改完 `config.json` 后**重跑一次** `.\install-services-windows.ps1`（幂等），让新配置生效并立即验收。

**验收**：

```powershell
Get-ScheduledTask -TaskName LiveRecorder-LiveTranscribe, LiveRecorder-Summarizer, LiveRecorder-Backup115 |
  Select-Object TaskName, State
node ..\lr-summarizer\summary-daemon.cjs --status
node ..\lr-summarizer\summary-daemon.cjs --notify-test
```

期望：前两个任务 `State = Running`，备份任务 `State = Ready`；`--status` 显示运行中；`--notify-test` 返回发送成功且微信收到测试消息。

---

## 8. 启动 App 并添加主播

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\启动直播录制.bat
```

首次启动若弹 Windows 防火墙提示选「允许」。在界面中添加主播：

- 直播间链接 / 房间号（秒级监控，开播立即录）
- 个人主页链接（含 `sec_uid`，主页模式为**按需短开窗口扫描、扫完即销毁**，轮询下限 120s）

---

## 9. 端到端验收清单（10 项）

1. 主播开播瞬间右下角弹出「`<主播> 开播了`」横幅，且 `D:\抖音录制\<主播>\` 下出现 `.flv` 并持续增长。
2. `<APP>\logs\live-recorder-live-asr.log` 持续出现 `LR_LIVE seg=N`。
3. 下播确认瞬间右下角弹出「`<主播> 下播了`」横幅（正文：`本次录制 X 小时 Y 分 · <标题>`），**不必等凌晨转封装**。
4. 下播约 1 分钟后生成正式命名的 `.live.txt` + `.live.srt`，`<APP>\pipeline-tasks.json` 出现 `pending-summary`。
5. 摘要服务日志（`<父目录>\lr-summarizer\logs\daemon-*.log`）出现 `完成 xxx.摘要.md` 和 `推送成功`。
6. 微信收到 PushPlus，标题带「主播名 年月日 时:分 场次」，含完整 6 个小节。
7. `<APP>\pipeline-tasks.json` 对应记录变为 `pushed`，冗余的原始临时 `.live.srt` / `.live.concat` 被清理（正式 `.live.txt` / `.live.srt` 保留供 115 备份）。
8. App 收尾产出 `_纯享版.mp4`；历史列表三列显示「已转录 / 已推送 / 已备份（或待备份）」。
9. 到下一个整点 `:05`（或手动跑 `Start-ScheduledTask -TaskName LiveRecorder-Backup115`），`<APP>\logs\backup-p115.log` 记录上传完成，`--dry-run` 不再重复列出已传文件（含 `.live.*`）。
10. 重启 Windows 并登录后，录制 App 与三个计划任务自动恢复运行，无黑框弹窗、无积压卡死。

---

## 10. 通知验证与排障

Windows 系统通知已改为优先走 PowerShell WinRT Toast（失败回退 Electron Notification），源码未打包模式也能稳定弹出。手动验证：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
node -e "require('./src/util/notify').notify('直播自动录制','测试通知')"
```

右下角应弹出横幅。若没看到，检查 Windows 设置 → 系统 → 通知，确认通知总开关开启且未开启「专注助手 / 请勿打扰」。

开播/下播通知机制：

- 开播：15 秒内同场次去重（避免主页模式转正时连弹两次）。
- 下播：确认下播（`offCount >= 2`）立即弹，不等夜间转封装。

---

## 11. 升级与卸载

**方式 A：如果你是用 `git clone` 安装的**

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
git pull
npm run install:win
.\install-services-windows.ps1
# 退出并重新打开录制 App
```

**方式 B：如果你是用 `install.ps1`（zip 包）安装的**

从 `https://github.com/lastshrek/live-auto-recorder/archive/refs/heads/master.zip` 下载新版 zip 覆盖源码目录（**保留** `config.json`、`runtime/`、`logs/`、`pipeline-tasks.json`、`upload-state.json`），再执行：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
npm run install:win
.\install-services-windows.ps1
```

摘要服务同理进入 `<父目录>\lr-summarizer` 更新代码后重跑 `.\install-services-windows.ps1` 重启任务即可。

**卸载后台任务（不动项目文件、配置和录像）**：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\uninstall-services-windows.ps1
```

---

## 12. 常见故障

| 现象 | 处理 |
|---|---|
| `install.ps1` 下载失败 | 检查网络/代理，脚本已内置国内镜像，不要改镜像地址 |
| `python` 未找到或 3.14 装不上 `sherpa-onnx` | 安装 Python 3.10–3.13（勾选 Add to PATH），装完重开终端 |
| 115 备份报编码 / cookie 错误 | 确认 cookie 用无 BOM UTF-8 写入；`backup-p115.py` 已内置 UTF-8 输出保护 |
| 任务计划显示 `Ready` 但守护没跑 | 检查 `<APP>\logs\live-transcribe.err.log` 或 `summarizer.err.log` |
| 摘要服务报 `缺少 api.apiKey` | 无 Codex 时 `baseUrl/model/apiKey` 要写在 `api` 顶层，不要只放 `fallback` |
| 推送标题只有主播名 | `.live.txt` 命名不对；确认实时转写守护是最新版（含 `formalBaseFromSession`） |
| 时间线全 `00:00:00` | 确认同名 `.live.srt` 存在且摘要服务为最新版 |
| 历史显示「未转录/未生成」但已有字幕 | 确认 App 含 `_sessionSig` / `_liveCandidates`，且 115 备份放行 `.live.*` 副产物 |
| 不弹通知 | 检查 Windows 通知权限与勿扰模式；用第 10 节 `node -e` 命令单测 |

---

## 13. 完成报告模板

```text
Windows 全链路已部署并通过端到端验收：
- 录制 App：已安装，主播监控已配置（quality=lowest，静默时段 05:00-01:00）
- 实时转写：任务计划 LiveRecorder-LiveTranscribe 运行中，边录边出字幕
- 摘要推送：任务计划 LiveRecorder-Summarizer 运行中，微信可收到完整摘要推送
- 115 备份：任务计划 LiveRecorder-Backup115 已注册，每小时第 5 分钟执行
- 系统通知：开播/下播 WinRT Toast 横幅已验证
- 账本：pending-summary -> pushed 状态闭环正常，重启可恢复

日志：
- 实时转写：<APP>\logs\live-recorder-live-asr.log（异常：live-transcribe.err.log）
- 摘要：<父目录>\lr-summarizer\logs\（异常：<APP>\logs\summarizer.err.log）
- 备份：<APP>\logs\backup-p115.log
```
