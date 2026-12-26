; 把 Latent 登记到资源管理器的“打开方式”和系统的“默认应用”列表里，但不改动任何格式现在的默认程序：
; 只往 .ext\OpenWithProgids 里加一项，绝不写 .ext 自己的默认值。卸载时只删自己加的，别的程序登记的一概不动。
; SHELL_CONTEXT 随安装方式指向当前用户或整台电脑。

!macro latentEachType MACRO
  !insertmacro ${MACRO} "jpg"
  !insertmacro ${MACRO} "jpeg"
  !insertmacro ${MACRO} "jpe"
  !insertmacro ${MACRO} "jfif"
  !insertmacro ${MACRO} "png"
  !insertmacro ${MACRO} "tif"
  !insertmacro ${MACRO} "tiff"
  !insertmacro ${MACRO} "webp"
  !insertmacro ${MACRO} "bmp"
  !insertmacro ${MACRO} "gif"
  !insertmacro ${MACRO} "heic"
  !insertmacro ${MACRO} "heif"
  !insertmacro ${MACRO} "hif"
  !insertmacro ${MACRO} "avif"
  !insertmacro ${MACRO} "dng"
  !insertmacro ${MACRO} "cr2"
  !insertmacro ${MACRO} "cr3"
  !insertmacro ${MACRO} "crw"
  !insertmacro ${MACRO} "nef"
  !insertmacro ${MACRO} "nrw"
  !insertmacro ${MACRO} "arw"
  !insertmacro ${MACRO} "srf"
  !insertmacro ${MACRO} "sr2"
  !insertmacro ${MACRO} "raf"
  !insertmacro ${MACRO} "rw2"
  !insertmacro ${MACRO} "orf"
  !insertmacro ${MACRO} "pef"
  !insertmacro ${MACRO} "srw"
  !insertmacro ${MACRO} "raw"
  !insertmacro ${MACRO} "rwl"
  !insertmacro ${MACRO} "iiq"
  !insertmacro ${MACRO} "3fr"
  !insertmacro ${MACRO} "fff"
  !insertmacro ${MACRO} "mrw"
  !insertmacro ${MACRO} "x3f"
  !insertmacro ${MACRO} "erf"
  !insertmacro ${MACRO} "kdc"
  !insertmacro ${MACRO} "dcr"
  !insertmacro ${MACRO} "mos"
  !insertmacro ${MACRO} "mef"
  !insertmacro ${MACRO} "gpr"
!macroend

!macro latentAddType EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".${EXT}" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "Latent.Photo" ""
  WriteRegStr SHELL_CONTEXT "Software\Latent\Capabilities\FileAssociations" ".${EXT}" "Latent.Photo"
!macroend

!macro latentRemoveType EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "Latent.Photo"
!macroend

!macro latentOpenCommand KEY
  WriteRegStr SHELL_CONTEXT "${KEY}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr SHELL_CONTEXT "${KEY}\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
!macroend

!macro customInstall
  !insertmacro latentOpenCommand "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}" "FriendlyAppName" "Latent"
  !insertmacro latentOpenCommand "Software\Classes\Latent.Photo"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Latent.Photo" "" "Latent Photo"
  WriteRegStr SHELL_CONTEXT "Software\Latent\Capabilities" "ApplicationName" "Latent"
  WriteRegStr SHELL_CONTEXT "Software\Latent\Capabilities" "ApplicationDescription" "Latent"
  !insertmacro latentEachType latentAddType
  WriteRegStr SHELL_CONTEXT "Software\RegisteredApplications" "Latent" "Software\Latent\Capabilities"
  ; SHCNE_ASSOCCHANGED：让资源管理器马上刷新
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  !insertmacro latentEachType latentRemoveType
  DeleteRegValue SHELL_CONTEXT "Software\RegisteredApplications" "Latent"
  DeleteRegKey SHELL_CONTEXT "Software\Latent"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Latent.Photo"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
