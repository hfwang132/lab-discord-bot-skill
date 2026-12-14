# Run a program once in the logged-in desktop session (Session 1) of a Windows lab PC, from an SSH session (Session 0).
# SSH sessions cannot show windows, capture the screen or drive GUI apps; an Interactive scheduled task can.
# Usage:
#   powershell -ExecutionPolicy Bypass -File run_in_session.ps1 -Exe <python.exe or pythonw.exe> -Script <script.py> [-ArgLine "..."] [-TaskName bot_desktop_task] [-WaitSeconds 30]
param(
    [Parameter(Mandatory = $true)]
    [string]$Exe,

    [Parameter(Mandatory = $true)]
    [string]$Script,

    [string]$ArgLine = "",
    [string]$TaskName = "bot_desktop_task",
    [int]$WaitSeconds = 30
)

$argText = if ($ArgLine) { "`"$Script`" $ArgLine" } else { "`"$Script`"" }
$action = New-ScheduledTaskAction -Execute $Exe -Argument $argText -WorkingDirectory (Split-Path -Parent $Script)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
for ($i = 0; $i -lt 2 * $WaitSeconds; $i++) {
    Start-Sleep -Milliseconds 500
    if ((Get-ScheduledTask -TaskName $TaskName).State -eq "Ready") { break }
}
"task $TaskName state: " + (Get-ScheduledTask -TaskName $TaskName).State + "  last result: " + (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
