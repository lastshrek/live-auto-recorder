# 直播自动录制 · Windows 后台任务卸载
#
# 停止并删除 install-services-windows.ps1 注册的三个任务计划（含旧版遗留的 nssm 服务）。
# 不删除项目文件、不删除 config、不删除日志。
#
# 用法（PowerShell）：
#   .\uninstall-services-windows.ps1

$ErrorActionPreference = 'Continue'

if (-not $env:USERPROFILE) {
    Write-Host "本脚本仅用于 Windows。" -ForegroundColor Yellow
    exit 1
}
$APP   = if ($env:LR_INSTALL_DIR) { $env:LR_INSTALL_DIR } else { Join-Path $env:USERPROFILE 'live-auto-recorder' }
$NSSM  = Join-Path $APP 'tools\nssm.exe'
$TASKS = @('LiveRecorder-LiveTranscribe', 'LiveRecorder-Summarizer', 'LiveRecorder-Backup115')

foreach ($name in $TASKS) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        try { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue } catch {}
        Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "已删除任务计划 $name" -ForegroundColor Green
    } else {
        Write-Host "任务计划 $name 不存在，跳过" -ForegroundColor Gray
    }
}

# 确保由任务拉起的守护进程也一并退出
foreach ($match in @('live-transcribe-daemon.cjs', 'summary-daemon.cjs', 'backup-p115.py')) {
    try {
        $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($match, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
        foreach ($p in $procs) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}

# 兼容清理旧版 nssm 服务
if (Test-Path $NSSM) {
    foreach ($name in @('LiveRecorder-LiveTranscribe', 'LiveRecorder-Summarizer')) {
        $existing = & $NSSM get $name Application 2>$null
        if ($LASTEXITCODE -eq 0 -and $existing) {
            & $NSSM stop $name 2>$null | Out-Null
            & $NSSM remove $name confirm 2>$null | Out-Null
            Write-Host "已清理旧版 nssm 服务 $name" -ForegroundColor Green
        }
    }
}

Write-Host ""
Write-Host "完成。项目文件和配置未改动。" -ForegroundColor Green
