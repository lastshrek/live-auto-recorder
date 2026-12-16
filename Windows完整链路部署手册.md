# Windows 完整链路部署手册（与 macOS 功能对齐）

> 适用：Windows 10/11 x64。目标是让 Windows 上的整条链路和当前 macOS 1.0.6 完全一致：
> **录制 → 实时字幕 → 摘要推送 → 115 备份 → 系统通知**。
>
> 本文取代旧的 `AGENT-WINDOWS-SETUP.md` 和 `Windows完整部署联调指南.md`（两者部分命令已过时）。

---

## 0. 一条完整的数据流

```
开播 → App 录 flv → 实时转写写 .live.srt → 下播转 .live.txt → 登记账本
     → 弹「主播下播了」横幅（不等转封装）
     → 摘要服务生成 .摘要.md → 微信 PushPlus 推送 → 账本标 pushed
     → App 收尾出 _纯享版.mp4（静默时段排队到 01:00 执行）
     → 115 备份每小时第 5 分钟上传（含 .live.* 副产物）
```

## 1. 功能对齐表

| 能力 | macOS（当前） | Windows（本手册） |
|---|---|---|
| 录制 App | `/Applications/直播自动录制.app` | `%USERPROFILE%\live-auto-recorder`，`npm start` / `启动直播录制.bat` |
| 应用数据目录 | `~/Library/Application Support/直播自动录制` | `%USERPROFILE%\live-auto-recorder`（便携布局） |
| 录像目录 | `config.outputDir` | `D:\抖音录制`（与摘要服务 `watchDirs` 同一个目录） |
| 实时转写 | launchd `com.live-recorder.live-transcribe` | nssm 服务 `LiveRecorder-LiveTranscribe` |
| 摘要推送 | launchd `com.lr.summarizer` | nssm 服务 `LiveRecorder-Summarizer` + `lr-summarizer` |
| 115 备份 | launchd `com.live-recorder.backup115`，每小时第 5 分钟 | 任务计划 `LiveRecorder-Backup115`，每小时第 5 分钟 |
| 开播/下播通知 | `osascript` 右上角横幅 | Electron 通知（AUMID `com.live-recorder.app`），右下角横幅 |
| 后处理静默时段 | `05:00 → 01:00`（封存排到凌晨 1 点） | 完全相同 |
| 字幕状态识别 | `history-status` 识别 `.live.*` 副产物 | 完全相同 |
| 115 上传 | `backup-p115.py` 直连，绑定物理网卡绕开 xgCloud | `backup-p115.py` 直连，Windows 无 TUN 故跳过绑定 |

---

## 2. 开工前准备 4 个参数

一次性确认，别中途反复打断：

1. **录像目录**：默认 `D:\抖音录制`，必须绝对路径、非系统盘。
2. **PushPlus token**：微信推送用，从 pushplus.plus 扫码获取，或从旧机器 `lr-summarizer\config.json` 的 `notify.token` 复制。
3. **摘要模型**：优先 `codex` CLI（已登录）；没有则用 OpenAI 兼容接口的 `baseUrl / model / apiKey`。
4. **115 cookie**：`%USERPROFILE%\.config\115\backup-cookie.txt`，内容形如 `UID=...; CID=...; SEID=...; KID=...`。需用户自己扫码登录获取，agent 无法代劳。

---

## 3. 安装录制 App（零环境一键）

管理员或普通 PowerShell 均可：

```powershell
$env:LR_INSTALL_DIR = "$env:USERPROFILE\live-auto-recorder"
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install.ps1 | iex
```

脚本自动装 Node.js 22.12+、下载代码、`npm install`（国内镜像）。

**验收**：

```powershell
node -v
Test-Path "$env:USERPROFILE\live-auto-recorder\scripts\live-transcribe-daemon.cjs"
```

期望：Node ≥ 22.12，第二项输出 `True`。

---

## 4. 配置 App

编辑 `$env:USERPROFILE\live-auto-recorder\config.json`，关键项：

```json
{
  "watchlist": [],
  "settings": {
    "outputDir": "D:\\抖音录制",
    "autoTranscribe": false,
    "asrLanguage": "Tianjin",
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

- `outputDir` 必须是绝对路径，双反斜杠，和摘要服务的 `watchDirs` 指向同一目录。
- `autoTranscribe: false`：正式转写由实时链路负责，关闭避免重复排队占 CPU。
- `postQuietStart/End = 05:00/01:00`：和你的 macOS 一致——白天到半夜封存排队，凌晨 1 点开始处理，5 点前清完。字幕推送不受影响（走独立的 live daemon）。
- `upload115: false`：115 备份由 `backup-p115.py` 定时任务负责，不要开 App 内置 OpenList 上传，否则两边会争 `upload-state.json`。

**验收**：

```powershell
Get-Content "$env:USERPROFILE\live-auto-recorder\config.json" |
  ConvertFrom-Json | Select-Object -ExpandProperty settings |
  Select-Object outputDir, autoTranscribe, postQuietStart, postQuietEnd
```

---

## 5. 装 ASR 转写环境

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
npm run transcribe:setup
```

下载 sherpa-onnx + Qwen3-ASR 模型（约 1GB）。国内慢可先设：

```powershell
$env:PIP_INDEX_URL = "https://pypi.tuna.tsinghua.edu.cn/simple"
```

**验收**：

```powershell
npm run transcribe:check
& "$env:USERPROFILE\live-auto-recorder\runtime\asr\venv\Scripts\python.exe" -c "import sherpa_onnx; print(sherpa_onnx.__version__)"
```

期望：check 全绿，打印版本号。

---

## 6. 装 115 备份环境

```powershell
python -m venv C:\p115venv
C:\p115venv\Scripts\pip install p115client
```

写 cookie（第 2 步准备的内容）：

```powershell
$dir = "$env:USERPROFILE\.config\115"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
"UID=xxx; CID=xxx; SEID=xxx; KID=xxx" | Set-Content "$dir\backup-cookie.txt" -Encoding utf8
```

**验收**：

```powershell
& C:\p115venv\Scripts\python.exe -c "import p115client; print('ok')"
Test-Path "$env:USERPROFILE\.config\115\backup-cookie.txt"
```

---

## 7. 一键注册三个后台服务（管理员 PowerShell）

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\install-services-windows.ps1
```

脚本自动完成：下载 nssm → 若父目录没有 `lr-summarizer` 则 clone → 注册两个常驻服务 + 一个定时任务。

- `LiveRecorder-LiveTranscribe`：实时转写守护（nssm，开机自启、退出自动重启）
- `LiveRecorder-Summarizer`：摘要推送服务（nssm）
- `LiveRecorder-Backup115`：115 备份（任务计划，每小时第 5 分钟）

若 `lr-summarizer\config.json` 是从 `config.example.json` 生成的，按第 2 步参数编辑 `<父目录>\lr-summarizer\config.json`：

```json
{
  "watchDirs": ["D:\\抖音录制"],
  "api": {
    "provider": "codex",
    "codexPath": "C:\\Users\\<你>\\AppData\\Local\\Programs\\ChatGPT\\...\\codex.exe",
    "model": "gpt-6-luna"
  },
  "notify": {
    "channel": "pushplus",
    "token": "<第2步的token>",
    "proxy": ""
  }
}
```

没有 Codex CLI 时用 fallback：

```json
"api": {
  "provider": "openai-compatible",
  "fallback": { "baseUrl": "...", "model": "...", "apiKey": "...", "timeoutMs": 180000 }
}
```

改完 config 后**重跑一次** `.\install-services-windows.ps1`（幂等）让服务读取新配置。

**验收**：

```powershell
& "$env:USERPROFILE\live-auto-recorder\tools\nssm.exe" get LiveRecorder-LiveTranscribe State
& "$env:USERPROFILE\live-auto-recorder\tools\nssm.exe" get LiveRecorder-Summarizer State
Get-ScheduledTask -TaskName LiveRecorder-Backup115 | Select-Object TaskName, State
```

期望：两个服务 `SERVICE_RUNNING`，任务 `Ready`。

---

## 8. 启动 App 并添加主播

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\启动直播录制.bat
```

界面里添加主播：

- 直播间链接 / 房间号（秒级监控，开播立即录）
- 个人主页链接（含 `sec_uid`，主页模式；当前实现是**按需短开窗口扫描、扫完即销毁**，轮询下限 120s，不再常驻吃内存）

首次启动弹防火墙提示选「允许」。

---

## 9. 端到端验收清单（10 项）

1. 主播开播后 `D:\抖音录制\<主播>\` 下出现 `.flv` 并增长。
2. `<APP>\logs\live-recorder-live-asr.log` 持续出现 `LR_LIVE seg=N`。
3. `<APP>\pipeline-tasks.json` 出现 `pending-summary`。
4. 下播瞬间右下角弹出「\<主播\> 下播了 · 本次录制 X 小时 Y 分」，**不必等凌晨转封装**。
5. 下播后生成正式命名的 `.live.txt` + `.live.srt`。
6. 摘要日志出现 `完成 xxx.摘要.md` 和 `推送成功`。
7. 微信收到 PushPlus，标题带「主播名 日期：时:分 场次」。
8. 账本变 `pushed`，临时字幕/文字稿被清理。
9. App 收尾产出 `_纯享版.mp4`；历史列表里该场显示「已转录 / 已推送 / 已备份」——状态计算已识别 `.live.*` 异名副产物。
10. 到下一个整点过 5 分运行 `& C:\p115venv\Scripts\python.exe scripts/backup-p115.py --dry-run`，能看到待传文件（含 `.live.*` 副产物）。

重启电脑后两个 nssm 服务和备份任务应自动恢复，无积压卡死。

---

## 10. 通知验证与排障

通知在 Windows 走 Electron Notification，代码已设置固定 AUMID（`com.live-recorder.app`）以保证横幅稳定。手动验证：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
node -e "require('./src/util/notify').notify('直播自动录制','测试通知')"
```

右下角应弹横幅。若被「专注助手/免打扰」屏蔽，到 Windows 设置 → 系统 → 通知里允许本应用通知。

开播/下播通知由 App 自动触发：

- 开播：15 秒内同场次去重（避免主页模式转正时连弹两次）。
- 下播：确认下播（`offCount >= 2`）立即弹，显示本次录制时长和标题。

---

## 11. 升级与卸载

升级（源码安装模式）：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
git pull
npm install
& .\tools\nssm.exe restart LiveRecorder-LiveTranscribe
& .\tools\nssm.exe restart LiveRecorder-Summarizer
# 退出并重新打开录制 App
```

115 备份任务直接调用仓库里的 `scripts\backup-p115.py`，`git pull` 后下次运行自动用新脚本，无需重新注册。

卸载后台服务（不动项目文件和配置）：

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\uninstall-services-windows.ps1
```

---

## 12. 常见故障

| 现象 | 处理 |
|---|---|
| `install.ps1` 下载失败 | 检查网络/代理，脚本已内置国内镜像，不要改镜像地址 |
| Node 版本过低 | 按提示 `winget install OpenJS.NodeJS.LTS`，装完重开终端 |
| nssm 下载失败 | 手动下载 `nssm-2.24.zip`，把 `win64\nssm.exe` 放到 `<APP>\tools\nssm.exe` 后重跑第 7 步 |
| 服务需要管理员 | 以管理员身份重开 PowerShell 再跑 `install-services-windows.ps1` |
| 推送标题只有主播名 | `.live.txt` 命名不对；确认实时转写服务是最新版（含 `formalBaseFromSession`） |
| 时间线全 `00:00:00` | 确认同名 `.live.srt` 存在，摘要服务为最新版 |
| 历史显示「未转录/未生成」但已有字幕 | 确认 App 含 `_sessionSig` / `_liveCandidates`（1.0.6 修复），且 115 备份放行 `.live.*` 副产物 |
| 115 备份没跑 | `Get-ScheduledTask -TaskName LiveRecorder-Backup115` 看状态；cookie 是否过期；`--dry-run` 是否能列出文件 |
| 不弹通知 | 检查 Windows 通知权限/专注助手；`node -e "...notify('test','test')"` 验证 |

---

## 13. 完成报告模板

```
Windows 全链路已部署并通过端到端验收：
- 录制 App：已安装，主播监控已配置
- 实时转写：LiveRecorder-LiveTranscribe 运行中，边录边出字幕
- 摘要推送：LiveRecorder-Summarizer 运行中，微信可收到带场次时间的推送
- 115 备份：LiveRecorder-Backup115 已注册，每小时第 5 分钟执行
- 系统通知：开播/下播横幅已验证
- 账本：状态闭环正常，重启可恢复

日志：
- 实时转写：<APP>\logs\live-recorder-live-asr.log
- 摘要：<父目录>\lr-summarizer\logs\
- 备份：<APP>\logs（任务计划程序历史）
```
