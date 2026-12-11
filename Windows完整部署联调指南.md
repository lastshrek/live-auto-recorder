# Windows 完整部署联调指南

把当前 macOS 上的整套链路在 Windows 上复刻。本文按「先跑通录制 → 再加后台服务 → 最后联调验收」顺序。

---

## 0. 先理解你在复刻什么

当前 macOS 上实际运行的组件（5 个）：

| 组件 | 作用 | macOS 托管 | Windows 对应 |
|---|---|---|---|
| 录制 App | 监控开播、录制、转封装/合并 | 手动启动 / 登录项 | **安装包 + 任务计划程序**（已有支持） |
| 实时转写守护 | 边录边生成 `.live.srt`，下播转 `.live.txt` | launchd `com.live-recorder.live-transcribe` | **任务计划程序 / nssm**，需适配代码 |
| 摘要服务 `lr-summarizer` | 生成 `.摘要.md` 并推送微信 | launchd `com.lr.summarizer` | 仓库已有 `run.bat`，需配置 |
| 115 备份 | 每天传成品到 115 网盘 | launchd `com.live-recorder.backup115` | **任务计划程序**，需适配代码 |
| 流水线账本 | 跨服务状态跟踪，防静默漏推 | 共享 JSON 文件 | 平台无关，但**路径硬编码需改** |

一条完整数据流：

```
开播 → App 录 flv → 实时转写写 .live.srt → 下播转 .live.txt → 登记账本
     → 摘要服务生成 .摘要.md → 推送微信 → 账本标 pushed → 清理临时文件
     → App 收尾出纯享版 mp4 → 115 备份上传
```

---

## 1. 明确阻塞项（必须先改代码）

我后续新增的三个组件在 Windows 上**不能直接跑**，因为硬编码了 macOS 路径和命令。需在 Windows 机器上先做以下适配（我可以提前改好，你直接用改完的版本）：

### 1.1 数据目录路径

| 文件 | 当前硬编码 | 需改为 |
|---|---|---|
| `src/core/pipeline-ledger.cjs` | `~/Library/Application Support/直播自动录制/pipeline-tasks.json` | 与 App 数据目录一致（Windows: `%APPDATA%/直播自动录制` 或安装目录） |
| `scripts/backup-p115.py` | `~/Library/Application Support/直播自动录制/upload-state.json`、`~/.config/115/backup-cookie.txt` | 同上数据目录；cookie 放 `%USERPROFILE%\.config\115\` |
| `scripts/live-transcribe-daemon.cjs` | `OUT_DIR='/Volumes/DATA/抖音录制'`、config 路径 | 从 config.json 的 `outputDir` 读取（相对安装目录解析） |

### 1.2 实时转写守护的平台命令

`live-transcribe-daemon.cjs` 里这些 macOS 专属调用要加 `win32` 分支：

| macOS 写法 | Windows 替代 |
|---|---|
| `nice -n 15 <cmd>` | 直接 `spawn(cmd)`；用 Node 的 `priority` 或任务计划程序设低优先级 |
| `spawn('nice', ...)` | `spawn(ffmpeg)` / `spawn(py)` |
| `SIGSTOP` / `SIGCONT` | Windows 无此信号；改为"检测用户活动时跳过新段识别"或直接去掉暂停 |
| `ioreg -c IOHIDSystem` 检测空闲 | PowerShell `[System.Windows.Forms.SystemInformation]::UserInteractive` 或 `GetLastInputInfo` API；简化可去掉 |
| `runtime/asr/venv/bin/python3` | `runtime/asr/venv/Scripts/python.exe`（setup-transcribe 已支持 win32） |
| `/Volumes/DATA/抖音录制` | config.json 的 `outputDir` |

### 1.3 摘要服务配置

`lr-summarizer/config.json` 里这些是 macOS 路径，Windows 上必须改：

```json
{
  "watchDirs": ["D:\\抖音录制"],
  "api": {
    "codexPath": "C:\\Users\\<你>\\AppData\\Local\\Programs\\ChatGPT\\...\\codex.exe"
  },
  "notify": {
    "proxy": ""   // Windows 若不需要代理就清空；否则填 http://127.0.0.1:端口
  }
}
```

模型方面：macOS 用 `codex` CLI（官方登录）。Windows 上 Codex CLI 同样可用；如果没有，可用 `fallback` 里的 OpenAI 兼容接口（填 baseUrl/model/apiKey）。

---

## 2. 安装录制 App（已有成熟流程）

### 2.1 一键安装（零环境）

PowerShell 执行：

```powershell
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install.ps1 | iex
```

自动完成：装 Node.js 22.12+ → 下载代码 → npm install（国内镜像）→ 自检。项目默认装在 `%USERPROFILE%\live-auto-recorder`。

改安装位置：

```powershell
$env:LR_INSTALL_DIR = "D:\live-auto-recorder"
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install.ps1 | iex
```

### 2.2 手动安装（推荐，便于后续改代码）

```powershell
git clone https://github.com/lastshrek/live-auto-recorder.git D:\live-auto-recorder
cd D:\live-auto-recorder
node scripts/install-windows.cjs
```

### 2.3 配置 App

编辑 `config.json`（或界面里设置）：

```json
{
  "settings": {
    "outputDir": "D:\\抖音录制",
    "autoStart": true,
    "autoTranscribe": false
  }
}
```

- `outputDir` 建议用**绝对路径**，和后面摘要服务的 `watchDirs` 指向同一个目录。
- `autoTranscribe: false`：正式转写已由实时链路替代，关闭避免重复排队（macOS 上已验证）。
- 如果磁盘空间有限，`outputDir` 放非系统盘（如 D 盘）。

### 2.4 启动与自启

```powershell
.\启动直播录制.bat
```

自启：任务计划程序创建任务，触发器「登录时」，操作指向 `启动直播录制.bat`，勾选「不管用户是否登录都要运行」不需要（登录时启动即可）。

App 已有 Windows 守护机制（`LiveRecorder-Independent-Guardian` 任务），安装脚本会处理。

### 2.5 验收录制

添加主播 → 等开播 → 确认 `D:\抖音录制\<主播>\` 下出现 `*_part1.flv` 且持续增长 → 下播后出现 `_纯享版.mp4`。

---

## 3. 安装 ASR 转写环境

两套 Python 环境要分清：

| 用途 | 环境 | 安装方式 |
|---|---|---|
| 录制 App 的「转字幕」按钮 | `runtime/asr/venv` | `npm run transcribe:setup` |
| 115 备份 | 独立 venv（如 `C:\p115venv`） | 手动 `pip install p115client` |

### 3.1 App 的 ASR 环境

```powershell
cd D:\live-auto-recorder
npm run transcribe:setup
```

脚本已支持 Windows：venv 在 `runtime/asr/venv/Scripts/python.exe`，会下载 sherpa-onnx + Qwen3-ASR 模型（约 1GB）。国内网络慢的话可先设 `PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple`。

验收：

```powershell
npm run transcribe:check
.\runtime\asr\venv\Scripts\python.exe -c "import sherpa_onnx; print(sherpa_onnx.__version__)"
```

### 3.2 115 备份环境

```powershell
python -m venv C:\p115venv
C:\p115venv\Scripts\pip install p115client
```

登录 115 拿 cookie（需扫码），写入：

```
C:\Users\<你>\.config\115\backup-cookie.txt
```

内容格式：`UID=...; CID=...; SEID=...; KID=...`（从 115 抓包或扫码登录工具获取）。

---

## 4. 部署实时转写守护

### 4.1 前置：先完成 1.2 的 Windows 适配

确认 `live-transcribe-daemon.cjs` 已去掉 `nice`、`SIGSTOP`、`ioreg`，python 路径用 `Scripts/python.exe`，`OUT_DIR` 从 config 读。

### 4.2 用 nssm 注册为服务（推荐）

nssm（Non-Sucking Service Manager）比任务计划程序更适合常驻守护：

```powershell
# 下载 nssm 并解压到 C:\nssm
nssm install LiveTranscribe "D:\nodejs\node.exe" "D:\live-auto-recorder\scripts\live-transcribe-daemon.cjs"
nssm set LiveTranscribe AppDirectory "D:\live-auto-recorder"
nssm set LiveTranscribe Start SERVICE_AUTO_START
nssm set LiveTranscribe AppStdout "D:\logs\live-asr.log"
nssm set LiveTranscribe AppStderr "D:\logs\live-asr.err.log"
nssm start LiveTranscribe
```

不用 nssm 的话，用任务计划程序：触发器「登录时」，操作 `node.exe D:\live-auto-recorder\scripts\live-transcribe-daemon.cjs`，勾选「如果任务失败，重新启动，间隔 1 分钟」。

### 4.3 验收

```powershell
type D:\logs\live-asr.log
```

开播后应持续出现 `字幕 xxx → LR_LIVE seg=N`；`runtime/live-transcribe-state.json` 里 `running` 数量等于在录场次数。

---

## 5. 部署摘要服务

### 5.1 获取代码

```powershell
git clone https://github.com/lastshrek/lr-summarizer.git D:\lr-summarizer
cd D:\lr-summarizer
npm install
```

### 5.2 配置

复制 `config.example.json` 为 `config.json`，按 1.3 改路径、模型、推送。

关键字段：

```json
{
  "enabled": true,
  "watchDirs": ["D:\\抖音录制"],
  "api": { "provider": "codex", "codexPath": "...", "model": "gpt-6-luna" },
  "notify": { "channel": "pushplus", "token": "你的token", "proxy": "" }
}
```

### 5.3 启动与自启

```powershell
.\启动摘要服务.bat
```

自启用任务计划程序（登录时启动 `启动摘要服务.bat`），或 `wscript silent-start.vbs` 无窗口运行。仓库已有崩溃自动重启的 `run.bat`。

### 5.4 验收

```powershell
type D:\lr-summarizer\logs\launchd.out.log
```

应看到 `摘要守护已启动`；下播后 `.live.txt` 出现，约 45 秒后开始总结，完成后 `推送成功`。

---

## 6. 部署 115 备份

### 6.1 前置：完成 1.1 的 backup-p115.py 路径适配

### 6.2 用任务计划程序（每小时第 5 分钟）

```powershell
$action = New-ScheduledTaskAction -Execute "C:\p115venv\Scripts\python.exe" `
  -Argument "D:\live-auto-recorder\scripts\backup-p115.py" `
  -WorkingDirectory "D:\live-auto-recorder"
$trigger = New-ScheduledTaskTrigger -Daily -At "04:05"
Register-ScheduledTask -TaskName "LiveRecorderBackup115" -Action $action -Trigger $trigger -User "$env:USERNAME"
```

macOS 上已从「每天 04:00」改成「每小时第 5 分钟」触发，Windows 建议同样用每小时：

```powershell
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(5) `
  -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration ([TimeSpan]::MaxValue)
```

### 6.3 验收

```powershell
& C:\p115venv\Scripts\python.exe D:\live-auto-recorder\scripts\backup-p115.py --dry-run
```

应列出待传文件；不带 `--dry-run` 实际上传。

---

## 7. 端到端联调验收清单

按顺序逐项确认，全部通过才算复刻成功：

| # | 检查项 | 命令/操作 | 期望结果 |
|---|---|---|---|
| 1 | 录制 App 运行 | 任务计划程序 / 进程 | `直播自动录制.exe` 在跑 |
| 2 | 开播自动录制 | 添加主播等开播 | flv 文件增长 |
| 3 | 实时字幕生成 | `type D:\logs\live-asr.log` | `LR_LIVE seg=N` 持续增加 |
| 4 | 账本登记 | `type D:\...\pipeline-tasks.json` | 有 `pending-summary` 记录 |
| 5 | 下播转文字稿 | 看录像目录 | 出现正式命名 `.live.txt` + `.live.srt` |
| 6 | 摘要生成 | `type D:\lr-summarizer\logs\launchd.out.log` | `完成 xxx.摘要.md` |
| 7 | 微信推送 | 看手机 | 收到 PushPlus 消息，标题带场次时间 |
| 8 | 账本闭环 | 查账本 | 状态变 `pushed`，临时文件被清理 |
| 9 | 备份上传 | `--dry-run` | 待传数随新成品增加，上传后归零 |
| 10 | 重启恢复 | 重启电脑 | 三个服务自动起来，无积压卡死 |

---

## 8. 常见问题

**Q：摘要服务读不到字幕时间线**
A：确认 `.live.txt` 和 `.live.srt` **同名**（只差扩展名）。摘要服务按同名找 SRT 解析时间轴。

**Q：推送标题只有主播名没有场次时间**
A：`.live.txt` 必须用正式命名 `YYYY-MM-DD_主播_HH-MM-SS_标题.live.txt`。实时转写守护已内置 `formalBaseFromSession` 转换。

**Q：推送时间线全 00:00:00**
A：确保同名 `.live.srt` 存在，且摘要服务是最新版（含时间戳 token 匹配修正）。

**Q：Windows 上风扇狂转**
A：实时转写 1 线程占用小；App 静默时段设置 `postQuietStart/End` 保持 23:00-08:00。

**Q：电脑睡眠错过备份**
A：备份已改成每小时第 5 分钟触发；任务计划程序还要勾选「唤醒计算机运行此任务」。

---

## 9. 已提供的一键脚本（无需手动改代码）

仓库已完成全部 Windows 适配，直接 clone 即可用：

- `src/core/pipeline-ledger.cjs`：数据目录跨平台（Windows → `%USERPROFILE%\live-auto-recorder` 或 `%APPDATA%\直播自动录制`，支持 `LR_ROOT`）
- `scripts/live-transcribe-daemon.cjs`：去掉 `nice`/`SIGSTOP`/`ioreg` 的 Windows 分支，路径从 config 读，python 用 `Scripts/python.exe`
- `scripts/backup-p115.py`：状态文件/cookie/录像目录跨平台，录像根目录从 config 的 `outputDir` 读

### 一键注册三个后台服务

```powershell
# 管理员 PowerShell
.\install-services-windows.ps1
```

脚本自动完成：下载 nssm → clone 摘要服务（若没有）→ 注册两个常驻服务（实时转写、摘要）→ 注册 115 备份定时任务（每小时第 5 分钟）→ 验收打印状态。

远程一键执行：

```powershell
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install-services-windows.ps1 | iex
```

卸载：

```powershell
.\uninstall-services-windows.ps1
```

### 最终 Windows 部署流程（精简）

```powershell
# 1. 装 App（零环境）
irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install.ps1 | iex

# 2. 改 config.json：outputDir 设绝对路径，autoTranscribe=false

# 3. 装 ASR 环境
cd $env:USERPROFILE\live-auto-recorder
npm run transcribe:setup

# 4. 装 115 备份环境 + 写 cookie
python -m venv C:\p115venv
C:\p115venv\Scripts\pip install p115client

# 5. 一键注册三个后台服务（管理员）
.\install-services-windows.ps1

# 6. 按第 7 节 10 项清单验收
```

注意：第 5 步要求摘要服务的 `config.json` 里 `watchDirs`/`codexPath`/pushplus token 已按你的环境配好；脚本在缺失时会从 `config.example.json` 生成一份并提示你修改。
