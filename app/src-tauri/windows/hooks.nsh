; Inside a macro it would be the folder of the file that uses the macro.
!define VIBEOPS_HOOKS "${__FILEDIR__}"

; Runs one of our scripts with the install folder as its argument. The script is packed as a file, because NSIS cuts a text
; after 1023 signs without an error. It runs as a text, because the rules of a company computer can forbid script files. The
; folder goes along as a variable, because a quoted text would end at a name like O'Brien.
!macro VIBEOPS_RUN SCRIPT
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File "${VIBEOPS_HOOKS}\${SCRIPT}"
  System::Call 'kernel32::SetEnvironmentVariable(t "VIBEOPS_DIR", t "$INSTDIR")'
  nsExec::ExecToStack `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((Get-Content -Raw ${SCRIPT}))) $$env:VIBEOPS_DIR"`
  Pop $0
  Pop $1
  SetOutPath $TEMP
!macroend

!macro VIBEOPS_STOP
  ; The watchdog must not start the app while its files are replaced or removed. The next start of the app deletes this file.
  CreateDirectory "$LOCALAPPDATA\VibeOps"
  FileOpen $0 "$LOCALAPPDATA\VibeOps\stopped-by-user" w
  FileClose $0
  !insertmacro VIBEOPS_RUN stop-server.ps1
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro VIBEOPS_STOP
  SetOutPath $INSTDIR
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Delete "$INSTDIR\resources\node\win-x64\node.exe"
  ; The hidden watchdog that starts a crashed app again.
  !insertmacro VIBEOPS_RUN keepalive-setup.ps1
  SetOutPath $INSTDIR
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro VIBEOPS_STOP
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$LOCALAPPDATA\VibeOps\stopped-by-user"
  ; Tauri's uninstaller removes the startup entry, but not during an update. A later install starts with it again.
  ${If} $UpdateMode <> 1
    Delete "$APPDATA\${BUNDLEID}\autostart-set"
    ; When the app ran as administrator, its entry is one for the whole computer.
    DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}
  !insertmacro VIBEOPS_RUN keepalive-remove.ps1
!macroend
