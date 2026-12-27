# Removes the keep-alive watchdog on uninstall (hooks.nsh packs this file).
Unregister-ScheduledTask -TaskName "VibeOps $env:USERNAME" -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA "VibeOps\keepalive.vbs") -Force -ErrorAction SilentlyContinue
