; =============================================================================
; VelocityDM v1.0 Full Per-User Windows NSIS Installer Plan (Source)
; =============================================================================
; Requirements enforced:
; - Strict per-user install ONLY: RequestExecutionLevel user (asInvoker),
;   InstallDir "$LOCALAPPDATA\Programs\VelocityDM", HKCU registry ONLY.
; - Zero elevation, zero HKLM writes, zero UPX packing, zero security changes.
; - Full PE VersionInfo embedded in Setup binary (ProductName, FileDescription,
;   LegalCopyright, FileVersion, ProductVersion, OriginalFilename).
; - Parameterized real product artifact staging (fails at compile time if
;   VELOCITYDM_APP_EXE or VELOCITYDM_NMH_EXE are not supplied by release build).
; - Optional official sidecar binaries (VELOCITYDM_YTDLP_EXE, VELOCITYDM_FFMPEG_EXE)
;   staged cleanly under $INSTDIR\bin\ when supplied by Core v1.0 build.
; - Reuses installer/windows-hooks.nsh for fail-closed browser ID validation,
;   escaped org.velocitydm.nmh manifest generation, ownership-verified HKCU
;   registration, and clean uninstall preserving unrelated registrations.
; =============================================================================

Unicode true
RequestExecutionLevel user
SetCompressor zlib
ManifestDPIAware true

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "Sections.nsh"
!ifdef VELOCITYDM_FRIENDLY_RELEASE
  !include "release-extension-payload.nsh"
!endif
!include "windows-hooks.nsh"

; Fail closed at compile time if actual product artifacts are not passed
!ifndef VELOCITYDM_VERSION
  !error "VELOCITYDM_VERSION must be defined (e.g. -DVELOCITYDM_VERSION=1.0.0)"
!endif
!ifndef VELOCITYDM_VI_VERSION
  !define VELOCITYDM_VI_VERSION "${VELOCITYDM_VERSION}.0"
!endif
!ifndef VELOCITYDM_APP_EXE
  !error "VELOCITYDM_APP_EXE must point to the actual built VelocityDM.exe artifact"
!endif
!ifndef VELOCITYDM_NMH_EXE
  !error "VELOCITYDM_NMH_EXE must point to the actual built velocity-nmh.exe artifact"
!endif
!ifndef VELOCITYDM_OUT_FILE
  !define VELOCITYDM_OUT_FILE "VelocityDM-${VELOCITYDM_VERSION}-x64-per-user-setup.exe"
!endif

!define VELOCITYDM_APP_NAME "VelocityDM"
!define VELOCITYDM_PUBLISHER "VelocityDM Contributors"
!define VELOCITYDM_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\VelocityDM"

Name "${VELOCITYDM_APP_NAME} ${VELOCITYDM_VERSION}"
OutFile "${VELOCITYDM_OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${VELOCITYDM_APP_NAME}"
InstallDirRegKey HKCU "${VELOCITYDM_UNINSTALL_KEY}" "InstallLocation"
BrandingText "VelocityDM Open-Source Download Manager (MIT)"

; Clean PE VersionInfo for the installer executable itself
VIProductVersion "${VELOCITYDM_VI_VERSION}"
VIFileVersion "${VELOCITYDM_VI_VERSION}"
VIAddVersionKey /LANG=1033 "ProductName" "VelocityDM"
VIAddVersionKey /LANG=1033 "FileDescription" "VelocityDM Per-User Windows Installer"
VIAddVersionKey /LANG=1033 "CompanyName" "${VELOCITYDM_PUBLISHER}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "Copyright (c) 2026 VelocityDM Contributors (MIT License)"
VIAddVersionKey /LANG=1033 "FileVersion" "${VELOCITYDM_VI_VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VELOCITYDM_VI_VERSION}"
VIAddVersionKey /LANG=1033 "OriginalFilename" "${VELOCITYDM_OUT_FILE}"

; Modern UI pages (English + Vietnamese per SPEC 5.2 / PRD UI-08)
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\LICENSE"
!ifdef VELOCITYDM_FRIENDLY_RELEASE
  !insertmacro MUI_PAGE_COMPONENTS
!endif
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Vietnamese"

Function .onInit
  SetShellVarContext current
FunctionEnd

Function un.onInit
  SetShellVarContext current
FunctionEnd

Section "VelocityDM (Per-User)" SecMain
  SectionIn RO
  SetShellVarContext current

  ; Validate explicit browser targets, extension IDs, and $INSTDIR before writes
  !ifdef VELOCITYDM_FRIENDLY_RELEASE
    Call VdmReadComponentSelection
  !endif
  !insertmacro NSIS_HOOK_PREINSTALL

  SetOutPath "$INSTDIR"
  File "/oname=VelocityDM.exe" "${VELOCITYDM_APP_EXE}"
  File "/oname=velocity-nmh.exe" "${VELOCITYDM_NMH_EXE}"
  File "/oname=LICENSE" "..\LICENSE"

  !ifdef VELOCITYDM_FRIENDLY_RELEASE
    !insertmacro VDM_INSTALL_EXTENSIONS
  !endif

  ; Stage Core-supplied sidecars when provided by the release build
  !ifdef VELOCITYDM_YTDLP_EXE
    CreateDirectory "$INSTDIR\bin"
    SetOutPath "$INSTDIR\bin"
    File "/oname=yt-dlp.exe" "${VELOCITYDM_YTDLP_EXE}"
  !endif
  !ifdef VELOCITYDM_FFMPEG_EXE
    CreateDirectory "$INSTDIR\bin"
    SetOutPath "$INSTDIR\bin"
    File "/oname=ffmpeg.exe" "${VELOCITYDM_FFMPEG_EXE}"
  !endif

  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Per-user Start Menu shortcut
  CreateDirectory "$SMPROGRAMS\${VELOCITYDM_APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${VELOCITYDM_APP_NAME}\${VELOCITYDM_APP_NAME}.lnk" "$INSTDIR\VelocityDM.exe"
  CreateShortCut "$SMPROGRAMS\${VELOCITYDM_APP_NAME}\Uninstall ${VELOCITYDM_APP_NAME}.lnk" "$INSTDIR\uninstall.exe"

  ; Per-user Installed Apps registration (HKCU ONLY)
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "DisplayName" "${VELOCITYDM_APP_NAME}"
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "DisplayVersion" "${VELOCITYDM_VERSION}"
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "Publisher" "${VELOCITYDM_PUBLISHER}"
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegStr HKCU "${VELOCITYDM_UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\VelocityDM.exe"
  WriteRegDWORD HKCU "${VELOCITYDM_UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${VELOCITYDM_UNINSTALL_KEY}" "NoRepair" 1

  ; Write local org.velocitydm.nmh manifests and ownership-verified HKCU keys
  !insertmacro NSIS_HOOK_POSTINSTALL
SectionEnd

!ifdef VELOCITYDM_FRIENDLY_RELEASE
Section "Integrate with Chrome" SecBrowser_chrome
SectionEnd
Section "Integrate with Edge" SecBrowser_edge
SectionEnd
Section "Integrate with Coc Coc" SecBrowser_coccoc
SectionEnd
Section "Integrate with Brave" SecBrowser_brave
SectionEnd
Section "Integrate with Firefox" SecBrowser_firefox
SectionEnd

Function VdmReadComponentSelection
  StrCpy $VDM_SELECTED_BROWSERS ""
  SectionGetFlags ${SecBrowser_chrome} $R0
  IntOp $R0 $R0 & ${SF_SELECTED}
  ${If} $R0 != 0
    ${If} $VDM_SELECTED_BROWSERS != ""
      StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERS,"
    ${EndIf}
    StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERSchrome"
  ${EndIf}
  SectionGetFlags ${SecBrowser_edge} $R0
  IntOp $R0 $R0 & ${SF_SELECTED}
  ${If} $R0 != 0
    ${If} $VDM_SELECTED_BROWSERS != ""
      StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERS,"
    ${EndIf}
    StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERSedge"
  ${EndIf}
  SectionGetFlags ${SecBrowser_coccoc} $R0
  IntOp $R0 $R0 & ${SF_SELECTED}
  ${If} $R0 != 0
    ${If} $VDM_SELECTED_BROWSERS != ""
      StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERS,"
    ${EndIf}
    StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERScoccoc"
  ${EndIf}
  SectionGetFlags ${SecBrowser_brave} $R0
  IntOp $R0 $R0 & ${SF_SELECTED}
  ${If} $R0 != 0
    ${If} $VDM_SELECTED_BROWSERS != ""
      StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERS,"
    ${EndIf}
    StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERSbrave"
  ${EndIf}
  SectionGetFlags ${SecBrowser_firefox} $R0
  IntOp $R0 $R0 & ${SF_SELECTED}
  ${If} $R0 != 0
    ${If} $VDM_SELECTED_BROWSERS != ""
      StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERS,"
    ${EndIf}
    StrCpy $VDM_SELECTED_BROWSERS "$VDM_SELECTED_BROWSERSfirefox"
  ${EndIf}
FunctionEnd
!endif

Section "Uninstall"
  SetShellVarContext current
  !insertmacro NSIS_HOOK_PREUNINSTALL

  ; Remove exact Start Menu shortcuts owned by VelocityDM
  Delete "$SMPROGRAMS\${VELOCITYDM_APP_NAME}\${VELOCITYDM_APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${VELOCITYDM_APP_NAME}\Uninstall ${VELOCITYDM_APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${VELOCITYDM_APP_NAME}"

  ; Remove per-user Installed Apps entry ONLY if InstallLocation matches $INSTDIR
  ReadRegStr $R0 HKCU "${VELOCITYDM_UNINSTALL_KEY}" "InstallLocation"
  ${If} $R0 == "$INSTDIR"
    DeleteRegKey HKCU "${VELOCITYDM_UNINSTALL_KEY}"
  ${EndIf}

  ; Delete ONLY exact files installed by VelocityDM (never RMDir /r)
  Delete "$INSTDIR\VelocityDM.exe"
  Delete "$INSTDIR\velocity-nmh.exe"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$INSTDIR\bin\yt-dlp.exe"
  Delete "$INSTDIR\bin\ffmpeg.exe"
  RMDir "$INSTDIR\bin"

  !ifdef VELOCITYDM_FRIENDLY_RELEASE
    !insertmacro VDM_UNINSTALL_EXTENSIONS
  !endif

  ; Ownership-verified HKCU NativeMessagingHosts cleanup and exact manifest delete
  !insertmacro NSIS_HOOK_POSTUNINSTALL
SectionEnd
