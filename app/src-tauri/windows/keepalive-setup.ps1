# Source of truth for the hidden VibeOps keep-alive watchdog the NSIS installer
# registers (hooks.nsh packs this file). Keeps VibeOps always-on:
# a hidden wscript check every minute relaunches it --minimized if it died.
# Logon start is the app's own autostart Run key; this only handles crash-heal.
# Quit in the tray and the end of the Windows session leave stopped-by-user (src/lib.rs): then nothing is started.
param([Parameter(Mandatory = $true)][string]$Exe)
$ErrorActionPreference = "Stop"
$dir = Join-Path $env:LOCALAPPDATA "VibeOps"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$vbs = @'
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
If fso.FileExists(sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\VibeOps\stopped-by-user") Then WScript.Quit
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
' A running installer (VibeOps-0.3.2-installer.exe) counts too: it starts the app itself.
If wmi.ExecQuery("SELECT * FROM Win32_Process WHERE Name LIKE 'VibeOps%.exe' AND Name <> 'vibeops-server.exe'").Count = 0 Then
  sh.Run """__EXE__"" --minimized", 0, False
End If
'@
Set-Content -LiteralPath (Join-Path $dir "keepalive.vbs") -Value $vbs.Replace("__EXE__", $Exe) -Encoding Unicode
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ("//B //Nologo `"" + (Join-Path $dir "keepalive.vbs") + "`"")
# Repetition-only (no logon trigger): the Run-key autostart owns logon. 1-minute poll heals a crash within ~60s.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
# Without a priority a task runs below normal, and so would the app, its server and every agent.
$settings = New-ScheduledTaskSettingsSet -Priority 5 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId ("$env:USERDOMAIN\$env:USERNAME") -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName "VibeOps" -Description "VibeOps crash-heal watchdog (hidden)." -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
