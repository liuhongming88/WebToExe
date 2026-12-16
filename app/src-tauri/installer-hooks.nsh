; NSIS 安装钩子：安装完成后无条件创建桌面快捷方式（不依赖完成页勾选），卸载时清理。
; 卸载必须连带删掉「开机自启」登记的 HKCU Run 值，否则用户卸载后系统启动项里会留一条
; 指向已删除 exe 的死项（应用内已无入口可撤销）。
!macro NSIS_HOOK_POSTINSTALL
  CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$DESKTOP\${PRODUCTNAME}.lnk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WebToExeLhmAutostart"
!macroend
