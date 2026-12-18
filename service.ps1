# AI Workbench service manager (ASCII-only for PowerShell 5.1 compatibility)
# Usage: service.cmd [status|start|stop|restart]
param([ValidateSet("status", "start", "stop", "restart")][string]$Action = "status")

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $dir "data\watchdog.pid"

function Show-Status {
  "=== Scheduled tasks ==="
  Get-ScheduledTask | Where-Object { $_.TaskName -like "AIWorkbench*" } | ForEach-Object {
    $i = Get-ScheduledTaskInfo -TaskName $_.TaskName
    "  {0,-24} {1,-8} LastRun {2}" -f $_.TaskName, $_.State, $i.LastRunTime
  }
  "=== Port ==="
  $c = Get-NetTCPConnection -LocalPort 8003 -State Listen -ErrorAction SilentlyContinue
  if ($c) { "  8003 LISTENING PID=$($c[0].OwningProcess)" } else { "  8003 NOT LISTENING" }
  "=== Watchdog ==="
  if (Test-Path $pidFile) {
    $p = (Get-Content $pidFile -Raw).Trim()
    $alive = Get-Process -Id ([int]$p) -ErrorAction SilentlyContinue
    if ($alive) { "  RUNNING PID=$p" } else { "  STOPPED (stale pid=$p)" }
  } else { "  NOT RUNNING" }
  "=== Worker ==="
  $wp = Join-Path $dir "data\worker.pid"
  if (Test-Path $wp) {
    $w = (Get-Content $wp -Raw).Trim()
    if (Get-Process -Id ([int]$w) -ErrorAction SilentlyContinue) { "  RUNNING PID=$w" } else { "  STOPPED (stale pid=$w)" }
  } else { "  NOT RUNNING" }
  "=== HTTP ==="
  try { "  " + (Invoke-WebRequest -Uri "http://localhost:8003/login.html" -UseBasicParsing -TimeoutSec 5).StatusCode }
  catch { "  UNREACHABLE: " + $_.Exception.Message }
}

switch ($Action) {
  "status" { Show-Status }
  "start" {
    Start-ScheduledTask -TaskName "AIWorkbench_AutoStart"
    Start-Sleep -Seconds 3
    Show-Status
  }
  "stop" {
    Stop-ScheduledTask -TaskName "AIWorkbench_AutoStart" -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskName "AIWorkbench_KeepAlive" -ErrorAction SilentlyContinue
    if (Test-Path $pidFile) {
      Stop-Process -Id ([int](Get-Content $pidFile -Raw).Trim()) -Force -ErrorAction SilentlyContinue
    }
    $wp = Join-Path $dir "data\worker.pid"
    if (Test-Path $wp) {
      Stop-Process -Id ([int](Get-Content $wp -Raw).Trim()) -Force -ErrorAction SilentlyContinue
    }
    Get-NetTCPConnection -LocalPort 8003 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
      Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
    }
    "STOPPED"
  }
  "restart" {
    & $MyInvocation.MyCommand.Path -Action stop
    Start-Sleep -Seconds 2
    & $MyInvocation.MyCommand.Path -Action start
  }
}
