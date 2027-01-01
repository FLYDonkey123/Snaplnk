; The normal executable repeats this check before Tauri starts, including in portable mode.
!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ClearErrors
  ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --check-runtime' $0
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Cannot start SnapInk. Check Windows x64 and reinstall the complete package." /SD IDOK
  ${ElseIf} $0 == 10
    MessageBox MB_OK|MB_ICONEXCLAMATION "Install Microsoft Edge WebView2 Evergreen: https://developer.microsoft.com/microsoft-edge/webview2/" /SD IDOK
  ${ElseIf} $0 == 12
    MessageBox MB_OK|MB_ICONEXCLAMATION "OCR requires Microsoft Visual C++ v14 x64. Install or repair: https://aka.ms/vc14/vc_redist.x64.exe" /SD IDOK
  ${ElseIf} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "SnapInk runtime check failed. Reinstall the complete package including onnxruntime.dll." /SD IDOK
  ${EndIf}
  Pop $0
!macroend
