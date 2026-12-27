; Inside a macro it would be the folder of the file that uses the macro.
!define VIBEOPS_HOOKS "${__FILEDIR__}"

!macro NSIS_HOOK_PREINSTALL
  ; The watchdog must not start the app while its files are replaced or removed. The next start of the app deletes this file.
  CreateDirectory "$LOCALAPPDATA\VibeOps"
  FileOpen $0 "$LOCALAPPDATA\VibeOps\stopped-by-user" w
  FileClose $0
  nsExec::ExecToStack `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process -Name node,vibeops-server,VibeOps -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '$LOCALAPPDATA\VibeOps\*' } | Stop-Process -Force -ErrorAction SilentlyContinue"`
  Pop $0
  Pop $1
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Delete "$INSTDIR\resources\node\win-x64\node.exe"
  ; Register the hidden crash-heal watchdog. The script is a file: NSIS cuts a text after 1023 signs without an error, so
  ; as part of the command (v0.2.0 to v0.3.0) it never ran.
  InitPluginsDir
  File "/oname=$PLUGINSDIR\keepalive-setup.ps1" "${VIBEOPS_HOOKS}\keepalive-setup.ps1"
  nsExec::ExecToStack `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\keepalive-setup.ps1" "$INSTDIR\VibeOps.exe"`
  Pop $0
  Pop $1
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; The watchdog must not start the app while its files are replaced or removed. The next start of the app deletes this file.
  CreateDirectory "$LOCALAPPDATA\VibeOps"
  FileOpen $0 "$LOCALAPPDATA\VibeOps\stopped-by-user" w
  FileClose $0
  nsExec::ExecToStack `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process -Name node,vibeops-server,VibeOps -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '$LOCALAPPDATA\VibeOps\*' } | Stop-Process -Force -ErrorAction SilentlyContinue"`
  Pop $0
  Pop $1
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$LOCALAPPDATA\VibeOps\stopped-by-user"
  ; Tauri's uninstaller removes the startup entry, but not during an update. A later install starts with it again.
  ${If} $UpdateMode <> 1
    Delete "$APPDATA\${BUNDLEID}\autostart-set"
  ${EndIf}
  ; Remove the watchdog (source: windows/keepalive-remove.ps1).
  nsExec::ExecToStack `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand IwAgAFIAZQBtAG8AdgBlAHMAIAB0AGgAZQAgAGsAZQBlAHAALQBhAGwAaQB2AGUAIAB3AGEAdABjAGgAZABvAGcAIABvAG4AIAB1AG4AaQBuAHMAdABhAGwAbAAgACgAUABPAFMAVABVAE4ASQBOAFMAVABBAEwATAAgAGUAbQBiAGUAZABzACAAdABoAGkAcwAgAGIAYQBzAGUANgA0ACkALgAKAFUAbgByAGUAZwBpAHMAdABlAHIALQBTAGMAaABlAGQAdQBsAGUAZABUAGEAcwBrACAALQBUAGEAcwBrAE4AYQBtAGUAIAAiAFYAaQBiAGUATwBwAHMAIgAgAC0AQwBvAG4AZgBpAHIAbQA6ACQAZgBhAGwAcwBlACAALQBFAHIAcgBvAHIAQQBjAHQAaQBvAG4AIABTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlAAoAUgBlAG0AbwB2AGUALQBJAHQAZQBtACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAoAEoAbwBpAG4ALQBQAGEAdABoACAAJABlAG4AdgA6AEwATwBDAEEATABBAFAAUABEAEEAVABBACAAIgBWAGkAYgBlAE8AcABzAFwAawBlAGUAcABhAGwAaQB2AGUALgB2AGIAcwAiACkAIAAtAEYAbwByAGMAZQAgAC0ARQByAHIAbwByAEEAYwB0AGkAbwBuACAAUwBpAGwAZQBuAHQAbAB5AEMAbwBuAHQAaQBuAHUAZQAKAA==`
  Pop $0
  Pop $1
!macroend
