!macro customInit
  ; Terminate any running ShapCut processes or background workers before installing/updating
  nsExec::Exec 'taskkill /F /IM "ShapCut.exe" /T'
  nsExec::Exec 'taskkill /F /IM "shapcut_api.exe" /T'
  nsExec::Exec 'taskkill /F /IM "ffmpeg.exe" /T'
  nsExec::Exec 'taskkill /F /IM "ffprobe.exe" /T'
  nsExec::Exec 'taskkill /F /IM "Uninstall ShapCut.exe" /T'
  nsExec::Exec 'taskkill /F /IM "uninstaller.exe" /T'

  ; Give Electron and worker processes time to fully terminate after taskkill.
  ; Without this delay, electron-builder's close-app check can see ShapCut as
  ; still running and show the "cannot be closed" dialog.
  Sleep 3000

  ; Force kill any stragglers that survived the first pass.
  nsExec::Exec 'taskkill /F /IM "ShapCut.exe" /T'
  nsExec::Exec 'taskkill /F /IM "shapcut_api.exe" /T'
!macroend

!macro customUnInstall
  ; Terminate any running ShapCut processes before uninstalling
  nsExec::Exec 'taskkill /F /IM "ShapCut.exe" /T'
  nsExec::Exec 'taskkill /F /IM "shapcut_api.exe" /T'
  nsExec::Exec 'taskkill /F /IM "ffmpeg.exe" /T'
  nsExec::Exec 'taskkill /F /IM "ffprobe.exe" /T'
  nsExec::Exec 'taskkill /F /IM "Uninstall ShapCut.exe" /T'
  nsExec::Exec 'taskkill /F /IM "uninstaller.exe" /T'

  Sleep 3000

  nsExec::Exec 'taskkill /F /IM "ShapCut.exe" /T'
  nsExec::Exec 'taskkill /F /IM "shapcut_api.exe" /T'
!macroend
