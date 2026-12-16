# 直播自动录制 · Windows 后台服务一键注册
#
# 用途：把 macOS 上由 launchd 托管的三个后台组件，在 Windows 上注册为任务计划程序：
#   - 实时转写守护 (LiveRecorder-LiveTranscribe)  → 登录自动启动 + 崩溃自动重启
#   - 摘要推送服务 (LiveRecorder-Summarizer)      → 登录自动启动 + 崩溃自动重启
#   - 115 备份 (LiveRecorder-Backup115)           → 每小时第 5 分钟执行
#
# 均以当前登录用户身份静默运行（无黑框弹窗，可直接读取 %USERPROFILE%\.codex 登录态与配置）。
#
# 用法（PowerShell）：
#   .\install-services-windows.ps1
#
# 幂等：重复运行会先停止旧任务/进程，再更新配置并重新启动。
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
$TOOLS   = Join-Path $APP 'tools'
$LOGS    = Join-Path $APP 'logs'
$TEMP    = Join-Path $env:TEMP ("lr-svc-" + [Guid]::NewGuid().ToString('N').Substring(0,8))
$CURRENT_USER = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$SVC_LIVE = 'LiveRecorder-LiveTranscribe'
$SVC_SUM  = 'LiveRecorder-Summarizer'
$TASK_BAK = 'LiveRecorder-Backup115'

Write-Host ""
Write-Host "=== 直播自动录制 · Windows 后台服务注册（任务计划程序）===" -ForegroundColor White
Write-Info "运行账户: $CURRENT_USER"
Write-Info "录制项目: $APP"
Write-Info "摘要项目: $SUMMARY"

New-Item -ItemType Directory -Force -Path $TOOLS, $LOGS, $TEMP | Out-Null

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
function Find-ProcessByMatch($exeName, $matchText) {
    try {
        return @(Get-CimInstance Win32_Process -Filter "Name='$exeName'" -ErrorAction Stop |
            Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($matchText, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    } catch {
        try {
            return @(Get-WmiObject Win32_Process -Filter "Name='$exeName'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($matchText, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
        } catch { return @() }
    }
}
function Stop-DaemonProcesses($exeName, $matchText) {
    foreach ($p in (Find-ProcessByMatch $exeName $matchText)) {
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
}
function Escape-Vbs([string]$s) {
    return $s.Replace('"', '""')
}
function Write-HiddenVbs($vbsPath, $workDir, $exe, $exeArgsArray, $outLog, $errLog) {
    # Windows 任务计划程序直接启动 node/python 会弹黑框；通过 wscript.exe + 隐藏窗体运行并回传退出码，
    # 既能无窗体静默运行，也能让任务计划程序的 RestartOnFailure 正确感知异常退出。
    $argParts = @()
    foreach ($a in $exeArgsArray) {
        if ($a -eq '-u') {
            $argParts += '"-u"'
        } else {
            $argParts += ('q & "' + (Escape-Vbs $a) + '" & q')
        }
    }
    $argsExpr = $argParts -join ' & " " & '
    $outExpr  = 'q & "' + (Escape-Vbs $outLog) + '" & q'
    if ($errLog -and ($errLog -ne $outLog)) {
        $errExpr   = 'q & "' + (Escape-Vbs $errLog) + '" & q'
        $redirExpr = '" >> " & ' + $outExpr + ' & " 2>> " & ' + $errExpr
    } else {
        $redirExpr = '" >> " & ' + $outExpr + ' & " 2>&1"'
    }
    $cmdExpr = '"cmd.exe /c " & q & q & "' + (Escape-Vbs $exe) + '" & q & " " & ' + $argsExpr + ' & ' + $redirExpr + ' & q'
    $lines = @(
        'Set sh = CreateObject("WScript.Shell")',
        'Set env = sh.Environment("Process")',
        ('env("LR_ROOT") = "' + (Escape-Vbs $APP) + '"'),
        'env("PYTHONIOENCODING") = "utf-8"',
        'env("PYTHONUTF8") = "1"',
        ('sh.CurrentDirectory = "' + (Escape-Vbs $workDir) + '"'),
        'q = Chr(34)',
        ('cmd = ' + $cmdExpr),
        'rc = sh.Run(cmd, 0, True)',
        'WScript.Quit rc'
    )
    # wscript.exe 原生支持 UTF-16LE BOM，彻底避免中文用户名路径乱码。
    [IO.File]::WriteAllText($vbsPath, ($lines -join "`r`n") + "`r`n", [Text.Encoding]::Unicode)
}

# ---------- 1. 前置检查 ----------
Write-Step 1 5 '前置检查'
$NODE = Get-NodeExe
if (-not $NODE) { Fail "未找到 Node.js" "先运行 install.ps1 安装 Node.js 22.12+，或 winget install OpenJS.NodeJS.LTS" }
Write-Ok "Node.js: $NODE"

$LIVE_SCRIPT = Join-Path $APP 'scripts\live-transcribe-daemon.cjs'
if (-not (Test-Path $LIVE_SCRIPT)) {
    Fail "录制项目不完整" "确认 $APP 下有 scripts\live-transcribe-daemon.cjs；先运行 install.ps1"
}
Write-Ok "录制项目已就绪"

# ---------- 2. 摘要服务代码 ----------
Write-Step 2 5 '检查摘要服务 (lr-summarizer)'
$SUM_SCRIPT = Join-Path $SUMMARY 'summary-daemon.cjs'
if (-not (Test-Path $SUM_SCRIPT)) {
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
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($npmCmd) {
        try { & $npmCmd.Source install --no-audit --no-fund 2>$null } catch {}
    } else {
        Write-Warn "未找到 npm，摘要服务依赖可能未安装；请手动 npm install"
    }
    Pop-Location
}
if (-not (Test-Path $SUM_SCRIPT)) {
    Fail "摘要服务仍不可用" "手动放到 $SUMMARY"
}
$SUM_CFG = Join-Path $SUMMARY 'config.json'
if (-not (Test-Path $SUM_CFG)) {
    $example = Join-Path $SUMMARY 'config.example.json'
    if (Test-Path $example) {
        Copy-Item $example $SUM_CFG
        Write-Warn "已生成 config.json（来自 example），请按 Windows完整链路部署手册.md 修改 watchDirs/api/notify.token"
    } else {
        Fail "摘要服务缺少 config.json" "请按 Windows完整链路部署手册.md 第 7 节创建 $SUM_CFG"
    }
}
Write-Ok "摘要服务已就绪: $SUMMARY"

# ---------- 3. 清理旧版 NSSM（若有）并生成静默启动器 ----------
Write-Step 3 5 '生成后台任务启动器'
$LEGACY_NSSM = Join-Path $TOOLS 'nssm.exe'
if (Test-Path $LEGACY_NSSM) {
    foreach ($svcName in @($SVC_LIVE, $SVC_SUM)) {
        $oldSvc = & $LEGACY_NSSM get $svcName Application 2>$null
        if ($LASTEXITCODE -eq 0 -and $oldSvc) {
            Write-Info "检测到旧版 nssm 服务 $svcName，正在停止并移除…"
            & $LEGACY_NSSM stop $svcName 2>$null | Out-Null
            & $LEGACY_NSSM remove $svcName confirm 2>$null | Out-Null
        }
    }
}

$VBS_LIVE = Join-Path $TOOLS 'run-live-transcribe.vbs'
$VBS_SUM  = Join-Path $TOOLS 'run-summarizer.vbs'
$VBS_BAK  = Join-Path $TOOLS 'run-backup115.vbs'

Write-HiddenVbs $VBS_LIVE $APP $NODE @($LIVE_SCRIPT) `
    (Join-Path $LOGS 'live-transcribe.out.log') (Join-Path $LOGS 'live-transcribe.err.log')
Write-HiddenVbs $VBS_SUM $SUMMARY $NODE @($SUM_SCRIPT) `
    (Join-Path $LOGS 'summarizer.out.log') (Join-Path $LOGS 'summarizer.err.log')
Write-Ok "已生成启动器: $TOOLS\run-*.vbs"

# ---------- 4. 注册三个任务计划 ----------
Write-Step 4 5 '注册任务计划（两个常驻守护 + 一个整点备份）'

function Register-DaemonTask($taskName, $vbsPath, $workDir, $desc, $scriptMatch) {
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing) {
        try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch {}
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Stop-DaemonProcesses 'node.exe' $scriptMatch

    $action    = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$vbsPath`"" -WorkingDirectory $workDir
    $trigger   = New-ScheduledTaskTrigger -AtLogOn -User $CURRENT_USER
    $principal = New-ScheduledTaskPrincipal -UserId $CURRENT_USER -LogonType Interactive -RunLevel Limited
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    # 必须显式设为 PT0S（无超时），否则默认 72 小时后系统会强杀守护进程
    $settings.ExecutionTimeLimit = 'PT0S'

    try {
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
            -Principal $principal -Settings $settings -Description $desc | Out-Null
        Start-ScheduledTask -TaskName $taskName
    } catch {
        Fail "注册或启动任务 $taskName 失败: $($_.Exception.Message)" "请尝试「以管理员身份运行」PowerShell 后重跑本脚本。"
    }
    Write-Ok "已注册并启动任务: $taskName"
}

Register-DaemonTask $SVC_LIVE $VBS_LIVE $APP     '直播自动录制 · 边录边转写守护' 'live-transcribe-daemon.cjs'
Register-DaemonTask $SVC_SUM  $VBS_SUM  $SUMMARY '直播自动录制 · 摘要与微信推送守护' 'summary-daemon.cjs'

$PY = Get-PythonExe
$backupScript = Join-Path $APP 'scripts\backup-p115.py'
if ($PY -and (Test-Path $backupScript)) {
    Write-HiddenVbs $VBS_BAK $APP $PY @('-u', $backupScript) `
        (Join-Path $LOGS 'backup-p115.log') (Join-Path $LOGS 'backup-p115.log')

    $existingTask = Get-ScheduledTask -TaskName $TASK_BAK -ErrorAction SilentlyContinue
    if ($existingTask) { Unregister-ScheduledTask -TaskName $TASK_BAK -Confirm:$false }

    $action    = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$VBS_BAK`"" -WorkingDirectory $APP
    # 下一个整点过 5 分；省略 -RepetitionDuration 即为永久每小时重复（传 TimeSpan.MaxValue 会报 XML 超范围）
    $now = Get-Date
    $start = Get-Date -Year $now.Year -Month $now.Month -Day $now.Day -Hour $now.Hour -Minute 5 -Second 0
    if ($start -le $now) { $start = $start.AddHours(1) }
    $trigger   = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1)
    $principal = New-ScheduledTaskPrincipal -UserId $CURRENT_USER -LogonType Interactive -RunLevel Limited
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew

    try {
        Register-ScheduledTask -TaskName $TASK_BAK -Action $action -Trigger $trigger `
            -Principal $principal -Settings $settings -Description '115 网盘备份，每小时第5分钟' | Out-Null
        Write-Ok "定时任务 $TASK_BAK 已注册（首次 $($start.ToString('HH:mm'))，之后每小时 :05）"
    } catch {
        Fail "注册定时任务 $TASK_BAK 失败: $($_.Exception.Message)" "请尝试「以管理员身份运行」PowerShell 后重跑本脚本。"
    }
} else {
    Write-Warn "跳过：Python 或 backup-p115.py 不存在，115 备份未注册"
    Write-Info "安装 Python venv 并 pip install p115client 后重跑本脚本"
}

# ---------- 5. 验收 ----------
Write-Step 5 5 '验收'
Start-Sleep -Seconds 2
Write-Host ""

$liveProcs = Find-ProcessByMatch 'node.exe' 'live-transcribe-daemon.cjs'
$liveTask  = Get-ScheduledTask -TaskName $SVC_LIVE -ErrorAction SilentlyContinue
if ($liveTask -and $liveTask.State -eq 'Running' -and $liveProcs.Count -gt 0) {
    Write-Ok "$SVC_LIVE : 运行中 (PID $($liveProcs[0].ProcessId))"
} else {
    Write-Warn "$SVC_LIVE : 任务状态 $($liveTask.State)，进程数 $($liveProcs.Count)（查看 $LOGS\live-transcribe.err.log）"
}

$sumProcs = Find-ProcessByMatch 'node.exe' 'summary-daemon.cjs'
$sumTask  = Get-ScheduledTask -TaskName $SVC_SUM -ErrorAction SilentlyContinue
if ($sumTask -and $sumTask.State -eq 'Running' -and $sumProcs.Count -gt 0) {
    Write-Ok "$SVC_SUM : 运行中 (PID $($sumProcs[0].ProcessId))"
} else {
    Write-Warn "$SVC_SUM : 任务状态 $($sumTask.State)，进程数 $($sumProcs.Count)（查看 $LOGS\summarizer.err.log）"
}

$bakTask = Get-ScheduledTask -TaskName $TASK_BAK -ErrorAction SilentlyContinue
if ($bakTask) {
    $info = Get-ScheduledTaskInfo -TaskName $TASK_BAK -ErrorAction SilentlyContinue
    Write-Ok "$TASK_BAK : $($bakTask.State)（下次运行: $($info.NextRunTime)）"
} else {
    Write-Warn "$TASK_BAK : 未注册"
}

try { Remove-Item $TEMP -Recurse -Force -ErrorAction SilentlyContinue } catch {}

Write-Host ""
Write-Host "=== 完成 ===" -ForegroundColor Green
Write-Info "日志目录: $LOGS"
Write-Info "卸载: .\uninstall-services-windows.ps1"
Write-Host ""
