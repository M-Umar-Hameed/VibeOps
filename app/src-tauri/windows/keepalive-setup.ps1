# Source of truth for the hidden VibeOps keep-alive watchdog the NSIS installer
# registers (hooks.nsh packs this file). Keeps VibeOps always-on:
# a hidden wscript check every minute relaunches it --minimized if it died.
# Logon start is the app's own autostart Run key; this only handles crash-heal.
# Quit in the tray and the end of the Windows session leave stopped-by-user (src/lib.rs): then nothing is started.
param([Parameter(Mandatory = $true)][string]$Dir)
$ErrorActionPreference = "Stop"
# PowerShell names are not case-sensitive: this must not be $dir, the install folder is $Dir.
$folder = Join-Path $env:LOCALAPPDATA "VibeOps"
New-Item -ItemType Directory -Force -Path $folder | Out-Null
$js = @'
var shell = new ActiveXObject("WScript.Shell"), files = new ActiveXObject("Scripting.FileSystemObject");
if (!files.FileExists(shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") + "\\VibeOps\\stopped-by-user")) {
  // A running installer (VibeOps-0.3.2-installer.exe) counts too: it starts the app itself.
  var apps = "SELECT * FROM Win32_Process WHERE Name LIKE 'VibeOps%.exe' AND Name <> 'vibeops-server.exe'";
  if (GetObject("winmgmts:\\\\.\\root\\cimv2").ExecQuery(apps).Count === 0) shell.Run('"' + WScript.Arguments(0) + '" --minimized', 0, false);
}
'@
$script = Join-Path $folder "keepalive.js"
Set-Content -LiteralPath $script -Value $js -Encoding Ascii
# The engine is named, because an editor can have taken over .js files.
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo //E:JScript `"$script`" `"$(Join-Path $Dir 'VibeOps.exe')`""
# Repetition-only (no logon trigger): the Run-key autostart owns logon. 1-minute poll heals a crash within ~60s.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
# Without a priority a task runs below normal, and so would the app, its server and every agent.
$settings = New-ScheduledTaskSettingsSet -Priority 5 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId ("$env:USERDOMAIN\$env:USERNAME") -LogonType Interactive -RunLevel Limited
# All accounts of a computer share one list of tasks.
Register-ScheduledTask -TaskName "VibeOps $env:USERNAME" -Description "VibeOps crash-heal watchdog (hidden)." -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
# Up to 0.3.1 the script was VBScript, which a new Windows can lack. The old task needed it until here.
Remove-Item -LiteralPath (Join-Path $folder "keepalive.vbs") -Force -ErrorAction SilentlyContinue
