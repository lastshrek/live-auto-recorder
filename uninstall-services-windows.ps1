# 直播自动录制 · Windows 后台服务卸载
#
# 停止并删除 install-services-windows.ps1 注册的两个 nssm 服务和一个定时任务。
# 不删除项目文件、不删除 config、不删除日志。
#
# 用法（管理员 PowerShell）：
#   .\uninstall-services-windows.ps1

$ErrorActionPreference = 'Continue'

if (-not $env:USERPROFILE) {
    Write-Host "本脚本仅用于 Windows。" -ForegroundColor Yellow
    exit 1
}
$APP     = if ($env:LR_INSTALL_DIR) { $env:LR_INSTALL_DIR } else { Join-Path $env:USERPROFILE 'live-auto-recorder' }
$NSSM    = Join-Path $APP 'tools\nssm.exe'
$TASK_BAK = 'LiveRecorder-Backup115'

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$p  = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "请以管理员身份运行 PowerShell。" -ForegroundColor Red
    exit 1
}

foreach ($name in @('LiveRecorder-LiveTranscribe', 'LiveRecorder-Summarizer')) {
    if (Test-Path $NSSM) {
        $existing = & $NSSM get $name Application 2>$null
        if ($LASTEXITCODE -eq 0 -and $existing) {
            & $NSSM stop $name 2>$null | Out-Null
            & $NSSM remove $name confirm 2>$null | Out-Null
            Write-Host "已删除服务 $name" -ForegroundColor Green
        } else {
            Write-Host "服务 $name 不存在，跳过" -ForegroundColor Gray
        }
    } else {
        Write-Host "找不到 nssm，跳过服务删除（$name）" -ForegroundColor Yellow
    }
}

if (Get-ScheduledTask -TaskName $TASK_BAK -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TASK_BAK -Confirm:$false
    Write-Host "已删除定时任务 $TASK_BAK" -ForegroundColor Green
} else {
    Write-Host "定时任务 $TASK_BAK 不存在，跳过" -ForegroundColor Gray
}

Write-Host ""
Write-Host "完成。项目文件和配置未改动。" -ForegroundColor Green
