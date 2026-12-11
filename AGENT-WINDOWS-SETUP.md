# Windows 完整部署 · AI 智能体执行手册

> 这份文件是给 AI 智能体读的。Windows 上的 agent 读完本文件后，按顺序执行下面的步骤，把录制→实时字幕→摘要推送→115备份整条链路装好并验收。

---

## 给智能体的硬性规则

1. **严格按本文件的命令执行，不要自行"优化"**：不要改镜像地址、不要跳过步骤、不要换参数、不要用你觉得更好的替代方案。本文件里的命令都是在 macOS 上实际跑通过、并针对 Windows 做过适配的。
2. **每一步都要验收**：命令跑完后按该步骤的「验收」检查，看到期望结果才进入下一步。
3. **失败即停**：任何一步失败，停下来把错误原文报给用户，不要尝试绕过或继续往下装。
4. **不要重复执行安装脚本**：`install.ps1` 和 `install-services-windows.ps1` 都是幂等的，重复跑无妨，但不要在没失败的情况下无谓重跑。
5. **需要用户提供的参数先问**：本文件在第 2 步列了必须问用户的参数，一次性问齐再开始，不要中途反复打断。
6. **路径一律用 `D:\` 等非系统盘**：录像目录不要放 C 盘根目录或 `C:\Program Files`（权限问题）。

---

## 第 0 步：开工前问用户这 4 个参数

一次性问，别分批：

1. **录像目录**：默认 `D:\抖音录制`。用户可改，但必须是绝对路径、非系统盘。
2. **PushPlus token**：微信推送用的。让用户从旧机器 `lr-summarizer\config.json` 的 `notify.token` 复制过来；没有就去 pushplus.plus 扫码拿。
3. **摘要模型方式**：默认用 Codex CLI（`codex` 命令）。用户机器上没有 Codex CLI 的话，问是否有 OpenAI 兼容接口的 `baseUrl / model / apiKey`（填进 fallback）。
4. **115 cookie 文件**：旧机器 `~/.config/115/backup-cookie.txt` 的内容。没有就说明需要先扫码登录 115（agent 无法代劳，让用户自己准备）。

把这 4 项记下来，后面会用到。

---

## 第 1 步：装录制 App（零环境一键）

用户机器上"什么都没有"也能跑。管理员或普通 PowerShell 均可：

```powershell
$env:LR_INSTALL_DIR = "$env:USERPROFILE\live-auto-recorder"
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install.ps1 | iex
```

脚本自动装 Node.js 22.12+、下载代码、npm install（国内镜像）。

**验收**：
```powershell
node -v
Test-Path "$env:USERPROFILE\live-auto-recorder\scripts\live-transcribe-daemon.cjs"
```
期望：Node ≥ 22.12；第二个命令输出 `True`。

---

## 第 2 步：配置 App

编辑 `$env:USERPROFILE\live-auto-recorder\config.json`，用第 0 步问到的录像目录，确保这几项：

```json
{
  "watchlist": [],
  "settings": {
    "outputDir": "D:\\抖音录制",
    "autoStart": false,
    "autoTranscribe": false,
    "asrLanguage": "Tianjin",
    "postQuietEnabled": true,
    "postQuietStart": "23:00",
    "postQuietEnd": "08:00"
  }
}
```

- `outputDir` 必须是第 0 步确认的绝对路径，双反斜杠。
- `autoTranscribe: false`：正式转写已由实时链路替代，关掉避免重复排队。
- `asrLanguage` 按用户需要（天津话 `Tianjin`）。

**验收**：
```powershell
Get-Content "$env:USERPROFILE\live-auto-recorder\config.json" | ConvertFrom-Json | Select-Object -ExpandProperty settings | Select-Object outputDir, autoTranscribe
```
期望：显示你设置的目录，`autoTranscribe` 为 `False`。

---

## 第 3 步：装 ASR 转写环境

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
npm run transcribe:setup
```

会下载 sherpa-onnx + Qwen3-ASR 模型（约 1GB）。国内慢的话可先设：
```powershell
$env:PIP_INDEX_URL = "https://pypi.tuna.tsinghua.edu.cn/simple"
```

**验收**：
```powershell
npm run transcribe:check
& "$env:USERPROFILE\live-auto-recorder\runtime\asr\venv\Scripts\python.exe" -c "import sherpa_onnx; print(sherpa_onnx.__version__)"
```
期望：check 全绿，第二条打印版本号（如 `2.0.1`）。

---

## 第 4 步：装 115 备份环境

```powershell
python -m venv C:\p115venv
C:\p115venv\Scripts\pip install p115client
```

写 cookie（内容来自第 0 步）：
```powershell
$dir = "$env:USERPROFILE\.config\115"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
# 把第0步拿到的 cookie 整串写入（注意替换成真实内容）
"UID=xxx; CID=xxx; SEID=xxx; KID=xxx" | Set-Content "$dir\backup-cookie.txt" -Encoding utf8
```

**验收**：
```powershell
& C:\p115venv\Scripts\python.exe -c "import p115client; print('ok')"
Test-Path "$env:USERPROFILE\.config\115\backup-cookie.txt"
```
期望：`ok` 和 `True`。

---

## 第 5 步：一键注册三个后台服务

**管理员 PowerShell**（不是管理员会失败）:

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\install-services-windows.ps1
```

脚本自动做：
- 下载 nssm
- 若没有 `lr-summarizer` 则自动 clone
- 注册两个常驻服务：实时转写、摘要推送
- 注册定时任务：115 备份（每小时第 5 分钟）
- 打印验收状态

脚本若在 `lr-summarizer` 里没找到 `config.json`，会从 `config.example.json` 生成一份并提示修改。此时按第 0 步的参数编辑 `<父目录>\lr-summarizer\config.json`：

```json
{
  "watchDirs": ["D:\\抖音录制"],
  "api": {
    "provider": "codex",
    "codexPath": "C:\\...\\codex.exe",
    "model": "gpt-6-luna"
  },
  "notify": {
    "channel": "pushplus",
    "token": "<第0步的token>",
    "proxy": ""
  }
}
```

若用户没有 Codex CLI，用 fallback：
```json
"api": {
  "provider": "openai-compatible",
  "fallback": { "baseUrl": "...", "model": "...", "apiKey": "...", "timeoutMs": 180000 }
}
```

改完 config 后**重跑一次** `.\install-services-windows.ps1`（幂等）让服务用新配置。

**验收**：
```powershell
& "$env:USERPROFILE\live-auto-recorder\tools\nssm.exe" get LiveRecorder-LiveTranscribe State
& "$env:USERPROFILE\live-auto-recorder\tools\nssm.exe" get LiveRecorder-Summarizer State
Get-ScheduledTask -TaskName LiveRecorder-Backup115 | Select-Object TaskName, State
```
期望：两个服务都是 `SERVICE_RUNNING`，任务状态 `Ready`。

---

## 第 6 步：启动录制 App

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\启动直播录制.bat
```

在界面里添加要监控的主播（直播间链接或房间号）。

**验收**：界面显示主播列表，状态列显示「离线/直播中」。

---

## 第 7 步：端到端验收（10 项）

按 `Windows完整部署联调指南.md` 第 7 节的清单逐项确认，全部通过才算装好。重点检查：

1. 开播后 `D:\抖音录制\<主播>\` 下 flv 增长
2. `logs\live-recorder-live-asr.log` 持续出现 `LR_LIVE seg=N`
3. 账本 `pipeline-tasks.json` 出现 `pending-summary`
4. 下播后出现正式命名 `.live.txt` + `.live.srt`
5. 摘要日志出现 `完成 xxx.摘要.md` 和 `推送成功`
6. 微信收到 PushPlus 消息，标题带「主播名 日期：时:分 场次」
7. 账本状态变 `pushed`，临时文件被清理
8. `backup-p115.py --dry-run` 能列出待传文件
9. 重启电脑后三个服务自动恢复，无积压卡死

---

## 常见失败处理（agent 照做，别自己发挥）

| 现象 | 处理 |
|---|---|
| `install.ps1` 下载失败 | 检查网络/代理；脚本已内置国内镜像，不要改镜像地址 |
| Node 版本提示过低 | 按提示 `winget install OpenJS.NodeJS.LTS`，装完重开终端 |
| nssm 下载失败 | 让用户手动下载 nssm-2.24.zip，把 win64\nssm.exe 放到 `live-auto-recorder\tools\nssm.exe` 后重跑第 5 步 |
| 摘要服务 config.json 缺字段 | 从 `config.example.json` 重新生成，按第 5 步填 |
| 推送标题只有主播名 | `.live.txt` 命名格式不对；确认实时转写服务是最新版（含 `formalBaseFromSession`） |
| 时间线全 00:00:00 | 确认同名 `.live.srt` 存在，摘要服务是最新版（含时间戳修正） |
| 服务注册说"需要管理员" | 让用户以管理员身份重开 PowerShell 再跑第 5 步 |

---

## 卸载（用户要求拆除时）

```powershell
cd "$env:USERPROFILE\live-auto-recorder"
.\uninstall-services-windows.ps1
```

不动项目文件和配置。

---

## 完成报告模板

全部验收通过后，向用户报告：

```
已完成 Windows 全链路部署并通过端到端验收：
- 录制 App：已安装，主播监控已配置
- 实时转写：服务运行中，边录边出字幕
- 摘要推送：服务运行中，微信可收到带场次时间的推送
- 115 备份：定时任务已注册，每小时第5分钟执行
- 账本：状态闭环正常，重启可恢复

日志位置：
- 实时转写：<APP>\logs\live-recorder-live-asr.log
- 摘要：<父目录>\lr-summarizer\logs\launchd.out.log
- 备份：<APP>\logs（任务计划程序历史）

卸载命令：<APP>\uninstall-services-windows.ps1
```
