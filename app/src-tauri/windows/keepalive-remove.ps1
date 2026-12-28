# Removes the keep-alive watchdog on uninstall (hooks.nsh packs this file).
Unregister-ScheduledTask -TaskName "VibeOps $env:USERNAME" -Confirm:$false -ErrorAction SilentlyContinue
"keepalive.js", "keepalive.vbs" | ForEach-Object { Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA "VibeOps\$_") -Force -ErrorAction SilentlyContinue }
