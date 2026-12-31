; Refuse the stable profile even when a custom install directory is supplied.
!macro NSIS_HOOK_PREINSTALL
  StrCmp "$INSTDIR" "$LOCALAPPDATA\Stelaxis" candidate_conflict
  StrCmp "$INSTDIR" "$LOCALAPPDATA\NovaStudio" candidate_conflict
  StrCmp "$INSTDIR" "$LOCALAPPDATA\app.stelaxis.desktop" candidate_conflict
  IfFileExists "$INSTDIR\stelaxis.exe" candidate_conflict
  IfFileExists "$INSTDIR\nova-studio.exe" candidate_conflict
  IfFileExists "$INSTDIR\data\stelaxis.db" candidate_conflict
  IfFileExists "$INSTDIR\data\nova.db" candidate_conflict
  IfFileExists "$INSTDIR\stelaxis31-candidate.exe" candidate_allowed
  IfFileExists "$INSTDIR\runtime\package.json" candidate_conflict
  IfFileExists "$INSTDIR\uninstall.exe" candidate_conflict candidate_allowed
  candidate_conflict:
    MessageBox MB_OK|MB_ICONSTOP "Stelaxis 3.1 Candidate needs a separate folder. Existing files were left in place." /SD IDOK
    Abort
  candidate_allowed:
!macroend
