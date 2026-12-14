# Control script for a project's isolated Discord ACP bot (PowerShell 7).
# Run from the project root (or anywhere below it):
#   .\.bot\runtime\ctl.ps1 start             # ensure tasks, start bot hidden (resumes last session)
#   .\.bot\runtime\ctl.ps1 stop              # stop the running bot cleanly
#   .\.bot\runtime\ctl.ps1 restart           # stop then start (resumes session)
#   .\.bot\runtime\ctl.ps1 fresh             # start a fresh conversation (restarts if running)
#   .\.bot\runtime\ctl.ps1 status            # query local /ctl/health
#   .\.bot\runtime\ctl.ps1 logs [-Tail 60] [-Follow]
#   .\.bot\runtime\ctl.ps1 prompt "text..."  # send an internal prompt to the running bot
#   .\.bot\runtime\ctl.ps1 install-tasks     # register/update the logon & hourly Windows Scheduled Tasks
param(
    [Parameter(Position = 0)]
    [ValidateSet('start', 'stop', 'restart', 'fresh', 'status', 'logs', 'prompt', 'install-tasks')]
    [string]$Action = 'status',

    [Parameter(Position = 1)]
    [string]$Message = '',

    [int]$Tail = 60,
    [switch]$Follow,
    [switch]$NoWait
)

$ErrorActionPreference = 'Stop'

# Refresh PATH so bun/agy/python installed after this shell opened are visible
$env:Path = $env:Path + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

$root = $PSScriptRoot
while ($root -and -not (Test-Path (Join-Path $root '.bot\discord\project.json'))) { $root = Split-Path $root -Parent }
if (-not $root) { throw "no .bot\discord\project.json above $PSScriptRoot" }
$leaf = Split-Path $root -Leaf
$project = Get-Content (Join-Path $root '.bot\discord\project.json') -Raw | ConvertFrom-Json
$botHome = Join-Path $HOME ".agy-bots\$leaf"
$state = Join-Path $botHome 'state'
$ctlFile = Join-Path $state 'control.json'
$logFile = Join-Path $state 'bot.log'
$sessionFile = Join-Path $state 'session-id.txt'
New-Item -ItemType Directory -Force $state | Out-Null

function Get-BunPath {
    $cmd = Get-Command bun -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $cand = Join-Path $HOME '.bun\bin\bun.exe'
    if (Test-Path $cand) { return $cand }
    throw 'bun.exe not found on PATH'
}

function Get-PythonwPath {
    $pyw = & python -I -c "import os, sys; print(os.path.join(sys.base_prefix, 'pythonw.exe'))"
    if (-not (Test-Path $pyw)) { throw "pythonw.exe not found at $pyw" }
    return $pyw
}

function Install-BunDir([string]$Dir, [string]$Label) {
    if (Test-Path (Join-Path $Dir 'node_modules')) { return }
    $bun = Get-BunPath
    Write-Host "Installing $Label dependencies..."
    Push-Location $Dir
    try {
        if (Test-Path (Join-Path $Dir 'bun.lock')) {
            & $bun install --frozen-lockfile | Out-Null
        } else {
            & $bun install | Out-Null
        }
    } finally {
        Pop-Location
    }
}

function Ensure-Dependencies {
    Install-BunDir (Join-Path $PSScriptRoot 'bridge') 'bridge'
    if ($project.lab -and $project.lab.enabled) {
        Install-BunDir (Join-Path $PSScriptRoot 'lab') 'lab MCP'
    }
}

function Install-BotTasks {
    $bun = Get-BunPath
    $pyw = Get-PythonwPath
    $vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
    $bridge = Join-Path $PSScriptRoot 'bridge\server.ts'
    $hourly = Join-Path $PSScriptRoot 'hourly.py'
    $user = "$env:COMPUTERNAME\$env:USERNAME"
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

    # 1. Bot daemon task: AtLogOn (1 min delay for network/Tailscale), zero console window via wscript + VBS.
    # Also triggered by `ctl.ps1 start` so the bot runs in the Interactive desktop session (Credential Manager / DPAPI)
    # and survives SSH disconnects.
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
    $logon.Delay = 'PT1M'
    $botArgs = "//B //NoLogo `"$vbs`" `"$root`" `"$state`" `"$bun`" `"$bridge`""
    Register-ScheduledTask -TaskName "discord-bot-$leaf" -Force `
        -Principal $principal `
        -Action (New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $botArgs -WorkingDirectory $root) `
        -Trigger $logon `
        -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) | Out-Null

    # 2. Hourly health check + optional project hourly script (pythonw: zero console window).
    Register-ScheduledTask -TaskName "discord-hourly-$leaf" -Force `
        -Principal $principal `
        -Action (New-ScheduledTaskAction -Execute $pyw -Argument "-I `"$hourly`"" -WorkingDirectory $root) `
        -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(10) -RepetitionInterval (New-TimeSpan -Hours 1)) `
        -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) | Out-Null
}

function Read-Control {
    if (-not (Test-Path $ctlFile)) { return $null }
    try { return Get-Content $ctlFile -Raw | ConvertFrom-Json } catch { return $null }
}

function Invoke-CtlApi([string]$Path, [string]$Method = 'GET', $Body = $null, [int]$TimeoutSec = 10) {
    $ctl = Read-Control
    if (-not $ctl -or -not $ctl.port -or -not $ctl.token) { return $null }
    $headers = @{ Authorization = "Bearer $($ctl.token)" }
    $uri = "http://127.0.0.1:$($ctl.port)$Path"
    $params = @{ Uri = $uri; Method = $Method; Headers = $headers; TimeoutSec = $TimeoutSec }
    if ($null -ne $Body) {
        $params.ContentType = 'application/json; charset=utf-8'
        $params.Body = [System.Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Depth 5 -Compress))
    }
    try {
        return Invoke-RestMethod @params
    } catch {
        return $null
    }
}

function Stop-Bot {
    $ctl = Read-Control
    if ($ctl) {
        $null = Invoke-CtlApi '/ctl/stop' 'POST' $null 5
        foreach ($i in 1..15) {
            if (-not (Get-Process -Id $ctl.pid -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 400
        }
        if (Get-Process -Id $ctl.pid -ErrorAction SilentlyContinue) {
            Stop-Process -Id $ctl.pid -Force -ErrorAction SilentlyContinue
        }
    }
    # Clean up any orphaned bridge for this project
    $needle = (Join-Path $PSScriptRoot 'bridge\server.ts')
    $procs = Get-CimInstance Win32_Process -Filter "Name='bun.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($needle) }
    foreach ($p in $procs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $ctlFile -Force -ErrorAction SilentlyContinue
}

function Wait-Healthy([int]$MaxSeconds = 45) {
    foreach ($i in 1..$MaxSeconds) {
        $h = Invoke-CtlApi '/ctl/health' 'GET' $null 3
        if ($h -and $h.ok) { return $h }
        Start-Sleep 1
    }
    return Invoke-CtlApi '/ctl/health' 'GET' $null 3
}

function Start-Bot {
    $existing = Invoke-CtlApi '/ctl/health' 'GET' $null 3
    if ($existing -and $existing.ok) {
        Write-Host "$leaf bot is already running (pid=$($existing.pid), session=$($existing.acp.sessionId), discord=$($existing.discord.tag))"
        return
    }
    Ensure-Dependencies
    Install-BotTasks
    Start-ScheduledTask -TaskName "discord-bot-$leaf"
    $h = Wait-Healthy 45
    if ($h -and $h.ok) {
        Write-Host "Started $leaf bot (pid=$($h.pid), model=$($h.acp.model)/$($h.acp.effort), session=$($h.acp.sessionId), discord=$($h.discord.tag))"
    } else {
        Write-Warning "$leaf bot did not report healthy within 45s. Recent bot.log:"
        if (Test-Path $logFile) { Get-Content $logFile -Tail 25 }
        exit 1
    }
}

switch ($Action) {
    'install-tasks' {
        Ensure-Dependencies
        Install-BotTasks
        Write-Host "Registered scheduled tasks: discord-bot-$leaf, discord-hourly-$leaf"
    }
    'start' {
        Start-Bot
    }
    'stop' {
        Stop-Bot
        Write-Host "Stopped $leaf bot."
    }
    'restart' {
        Stop-Bot
        Start-Bot
    }
    'fresh' {
        Stop-Bot
        Remove-Item -LiteralPath $sessionFile -Force -ErrorAction SilentlyContinue
        Start-Bot
    }
    'status' {
        $h = Invoke-CtlApi '/ctl/health' 'GET' $null 5
        if (-not $h) {
            Write-Host "$leaf bot: DOWN (not reachable)"
            exit 1
        }
        $h | ConvertTo-Json -Depth 6
    }
    'logs' {
        if (-not (Test-Path $logFile)) { Write-Host "No log file yet at $logFile"; exit 0 }
        if ($Follow) {
            Get-Content -LiteralPath $logFile -Tail $Tail -Wait -Encoding utf8
        } else {
            Get-Content -LiteralPath $logFile -Tail $Tail -Encoding utf8
        }
    }
    'prompt' {
        if (-not $Message) { throw 'Usage: ctl.ps1 prompt "your message"' }
        $res = Invoke-CtlApi '/ctl/prompt' 'POST' @{ text = $Message; wait = (-not $NoWait) } 240
        if (-not $res) { throw "$leaf bot is not reachable or request timed out" }
        if ($res.text) { Write-Host $res.text } else { $res | ConvertTo-Json -Depth 5 }
    }
}
