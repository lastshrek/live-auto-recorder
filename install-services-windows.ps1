# 直播自动录制 · Windows 后台服务一键注册
#
# 用途：把 macOS 上由 launchd 托管的三个后台组件，在 Windows 上注册为：
#   - 实时转写守护 (LiveRecorder-LiveTranscribe)  → nssm 常驻服务
#   - 摘要推送服务 (LiveRecorder-Summarizer)      → nssm 常驻服务
#   - 115 备份 (LiveRecorder-Backup115)           → 任务计划程序，每小时第 5 分钟
#
# 用法（PowerShell，建议以管理员身份运行）：
#   .\install-services-windows.ps1
#
# 也可远程一键执行：
#   irm https://raw.githubusercontent.com/lastshrek/live-auto-recorder/master/install-services-windows.ps1 | iex
#
# 幂等：重复运行不会重复注册；已存在的服务/任务会先停止再重新配置。
# 兼容 Windows PowerShell 5.1（不用 PS7 语法）。

$ErrorActionPreference = 'Stop'

# ---------- 显示 ----------
function Write-Step($n, $total, $msg) {
    Write-Host ""
    Write-Host "[$n/$total] $msg" -ForegroundColor Cyan
}
function Write-Ok($msg)   { Write-Host "  OK  $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  !   $msg" -ForegroundColor Yellow }
function Write-Info($msg) { Write-Host "      $msg" -ForegroundColor Gray }
function Fail($msg, $hint) {
    Write-Host ""
    Write-Host "[失败] $msg" -ForegroundColor Red
    if ($hint) { Write-Host ""; Write-Host $hint -ForegroundColor Yellow }
    exit 1
}

if (-not $env:USERPROFILE) {
    Fail "本脚本仅用于 Windows（缺少 USERPROFILE）" "请在 Windows PowerShell 中运行。"
}
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {
    Write-Warn "无法设置 TLS 1.2，下载可能失败"
}

# ---------- 路径 ----------
$APP     = if ($env:LR_INSTALL_DIR) { $env:LR_INSTALL_DIR } else { Join-Path $env:USERPROFILE 'live-auto-recorder' }
$SUMMARY = if ($env:LR_SUMMARY_DIR) { $env:LR_SUMMARY_DIR } else { Join-Path (Split-Path $APP -Parent) 'lr-summarizer' }
$NSSM    = Join-Path $APP 'tools\nssm.exe'
$LOGS    = Join-Path $APP 'logs'
$TEMP    = Join-Path $env:TEMP ("lr-svc-" + [Guid]::NewGuid().ToString('N').Substring(0,8))

$SVC_LIVE = 'LiveRecorder-LiveTranscribe'
$SVC_SUM  = 'LiveRecorder-Summarizer'
$TASK_BAK = 'LiveRecorder-Backup115'

Write-Host ""
Write-Host "=== 直播自动录制 · Windows 后台服务注册 ===" -ForegroundColor White
Write-Info "录制项目: $APP"
Write-Info "摘要项目: $SUMMARY"
Write-Info "nssm:     $NSSM"

New-Item -ItemType Directory -Force -Path $LOGS | Out-Null
New-Item -ItemType Directory -Force -Path $TEMP | Out-Null

# ---------- 工具 ----------
function Get-NodeExe {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}
function Get-PythonExe {
    # 优先 115 备份专用 venv，其次系统 python
    $venv = 'C:\p115venv\Scripts\python.exe'
    if (Test-Path $venv) { return $venv }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}
function Download-File($urls, $dest, $label) {
    if (Test-Path $dest) { Remove-Item $dest -Force -ErrorAction SilentlyContinue }
    foreach ($u in $urls) {
        try {
            Write-Info "下载 $label : $u"
            $wc = New-Object System.Net.WebClient
            $wc.Headers.Add('User-Agent', 'Mozilla/5.0')
            $wc.DownloadFile($u, $dest)
            $wc.Dispose()
            if ((Test-Path $dest) -and ((Get-Item $dest).Length -gt 0)) { return $true }
        } catch {
            Write-Warn "下载失败: $($_.Exception.Message)"
        }
    }
    return $false
}
function Is-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p  = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ---------- 1. 前置检查 ----------
Write-Step 1 6 '前置检查'
$NODE = Get-NodeExe
if (-not $NODE) { Fail "未找到 Node.js" "先运行 install.ps1 安装 Node.js 22.12+，或 winget install OpenJS.NodeJS.LTS" }
Write-Ok "Node.js: $NODE"

if (-not (Test-Path (Join-Path $APP 'scripts\live-transcribe-daemon.cjs'))) {
    Fail "录制项目不完整" "确认 $APP 下有 scripts\live-transcribe-daemon.cjs；先运行 install.ps1"
}
Write-Ok "录制项目已就绪"

# ---------- 2. 获取 nssm ----------
Write-Step 2 6 '准备 nssm（服务托管工具）'
if (Test-Path $NSSM) {
    Write-Ok "nssm 已存在"
} else {
    $zip = Join-Path $TEMP 'nssm.zip'
    $ok = Download-File @(
        'https://nssm.cc/release/nssm-2.24.zip',
        'https://github.com/nssm/nssm/releases/download/2.24/nssm-2.24.zip'
    ) $zip 'nssm'
    if (-not $ok) { Fail "nssm 下载失败" "手动下载 nssm-2.24.zip，把 win64\nssm.exe 放到 $APP\tools\nssm.exe 后重试" }
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $extract = Join-Path $TEMP 'nssm'
        [IO.Compression.ZipFile]::ExtractToDirectory($zip, $extract)
        $src = Get-ChildItem $extract -Recurse -Filter nssm.exe | Where-Object { $_.FullName -match 'win64' } | Select-Object -First 1
        if (-not $src) { $src = Get-ChildItem $extract -Recurse -Filter nssm.exe | Select-Object -First 1 }
        if (-not $src) { throw "压缩包里没找到 nssm.exe" }
        New-Item -ItemType Directory -Force -Path (Split-Path $NSSM -Parent) | Out-Null
        Copy-Item $src.FullName $NSSM -Force
        Write-Ok "nssm 已安装: $NSSM"
    } catch {
        Fail "nssm 解压失败: $($_.Exception.Message)"
    }
}

# ---------- 3. 摘要服务代码 ----------
Write-Step 3 6 '检查摘要服务 (lr-summarizer)'
if (-not (Test-Path (Join-Path $SUMMARY 'summary-daemon.cjs'))) {
    Write-Info "摘要服务不存在，尝试 clone…"
    $parent = Split-Path $SUMMARY -Parent
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    $git = Get-Command git -ErrorAction SilentlyContinue
    if ($git) {
        Push-Location $parent
        try { git clone https://github.com/lastshrek/lr-summarizer.git $SUMMARY } finally { Pop-Location }
    } else {
        $zip = Join-Path $TEMP 'lr-summarizer.zip'
        if (-not (Download-File @('https://github.com/lastshrek/lr-summarizer/archive/refs/heads/master.zip') $zip 'lr-summarizer')) {
            Fail "摘要服务下载失败" "手动 git clone https://github.com/lastshrek/lr-summarizer.git 到 $SUMMARY"
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $extract = Join-Path $TEMP 'lr-sum'
        [IO.Compression.ZipFile]::ExtractToDirectory($zip, $extract)
        $inner = Get-ChildItem $extract -Directory | Select-Object -First 1
        Copy-Item $inner.FullName $SUMMARY -Recurse -Force
    }
    Push-Location $SUMMARY
    # npm 在 Windows 上是 npm.cmd，用 Get-Command 找可靠路径；失败只警告不中断
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($npmCmd) {
        try { & $npmCmd.Source install --no-audit --no-fund 2>$null } catch {}
    } else {
        Write-Warn "未找到 npm，摘要服务依赖可能未安装；请手动 npm install"
    }
    Pop-Location
}
if (-not (Test-Path (Join-Path $SUMMARY 'summary-daemon.cjs'))) {
    Fail "摘要服务仍不可用" "手动放到 $SUMMARY"
}
$SUM_CFG = Join-Path $SUMMARY 'config.json'
if (-not (Test-Path $SUM_CFG)) {
    $example = Join-Path $SUMMARY 'config.example.json'
    if (Test-Path $example) {
        Copy-Item $example $SUM_CFG
        Write-Warn "已生成 config.json（来自 example），请按你的环境修改 watchDirs/codexPath/pushplus token"
    } else {
        Fail "摘要服务缺少 config.json" "手动创建，参考 Windows完整部署联调指南.md 第 5.2 节"
    }
}
Write-Ok "摘要服务已就绪: $SUMMARY"

# ---------- 4. 注册常驻服务 ----------
Write-Step 4 6 '注册常驻服务 (nssm)'
if (-not (Is-Admin)) {
    Fail "需要管理员权限" "右键 PowerShell → 以管理员身份运行，再执行本脚本"
}

function Register-NssmService($name, $exe, $args, $dir, $logName) {
    $out = Join-Path $LOGS ($logName + '.out.log')
    $err = Join-Path $LOGS ($logName + '.err.log')
    $existing = & $NSSM get $name Application 2>$null
    if ($LASTEXITCODE -eq 0 -and $existing) {
        Write-Info "更新已有服务 $name"
        & $NSSM stop $name 2>$null | Out-Null
    } else {
        & $NSSM install $name $exe $args | Out-Null
    }
    & $NSSM set $name Application $exe | Out-Null
    & $NSSM set $name AppParameters $args | Out-Null
    & $NSSM set $name AppDirectory $dir | Out-Null
    & $NSSM set $name AppStdout $out | Out-Null
    & $NSSM set $name AppStderr $err | Out-Null
    & $NSSM set $name Start SERVICE_AUTO_START | Out-Null
    & $NSSM set $name AppRestartDelay 5000 | Out-Null
    & $NSSM start $name | Out-Null
    Write-Ok "服务 $name 已注册并启动"
}

Register-NssmService $SVC_LIVE $NODE (Join-Path $APP 'scripts\live-transcribe-daemon.cjs') $APP 'live-transcribe'
Register-NssmService $SVC_SUM  $NODE (Join-Path $SUMMARY 'summary-daemon.cjs') $SUMMARY 'summarizer'

# ---------- 5. 注册 115 备份定时任务 ----------
Write-Step 5 6 '注册 115 备份定时任务'
$PY = Get-PythonExe
$backupScript = Join-Path $APP 'scripts\backup-p115.py'
if ($PY -and (Test-Path $backupScript)) {
    $existingTask = Get-ScheduledTask -TaskName $TASK_BAK -ErrorAction SilentlyContinue
    if ($existingTask) { Unregister-ScheduledTask -TaskName $TASK_BAK -Confirm:$false }
    $action = New-ScheduledTaskAction -Execute $PY -Argument "`"$backupScript`"" -WorkingDirectory $APP
    # 每小时第 5 分钟（与 macOS 一致；睡眠错过也有 RunAtLoad 式的每小时补跑）
    $start = (Get-Date).Date.AddMinutes(5)
    if ($start -lt (Get-Date)) { $start = $start.AddHours(1) }
    $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration ([TimeSpan]::MaxValue)
    $settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)
    Register-ScheduledTask -TaskName $TASK_BAK -Action $action -Trigger $trigger -Settings $settings -Description '115 网盘备份，每小时第5分钟' | Out-Null
    Write-Ok "定时任务 $TASK_BAK 已注册（每小时第 5 分钟）"
} else {
    Write-Warn "跳过：Python 或 backup-p115.py 不存在，115 备份未注册"
    Write-Info "安装 Python venv 并 pip install p115client 后重跑本脚本"
}

# ---------- 6. 验收 ----------
Write-Step 6 6 '验收'
Write-Host ""
foreach ($s in @($SVC_LIVE, $SVC_SUM)) {
    $state = & $NSSM get $s State 2>$null
    $pid = & $NSSM get $s ProcessId 2>$null
    if ($state -eq 'SERVICE_RUNNING') { Write-Ok "$s : 运行中 (PID $pid)" }
    else { Write-Warn "$s : 状态 $state（查看 $LOGS\$($s.ToLower()).err.log）" }
}
if (Get-ScheduledTask -TaskName $TASK_BAK -ErrorAction SilentlyContinue) {
    Write-Ok "$TASK_BAK : 已注册"
} else {
    Write-Warn "$TASK_BAK : 未注册"
}
Write-Host ""
Write-Host "=== 完成 ===" -ForegroundColor Green
Write-Info "日志目录: $LOGS"
Write-Info "卸载: .\uninstall-services-windows.ps1"
Write-Host ""
