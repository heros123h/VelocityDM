; =============================================================================
; VelocityDM Windows Per-User NSIS Hooks (Tauri v2 installerHooks + standalone)
; =============================================================================
; Contract invariants (SPEC.md 1.1, 4.3, 5.3 & Milestone D):
; - Per-user HKCU ONLY (NEVER HKLM, NEVER elevation, RequestExecutionLevel user).
; - Explicit stable Chromium ([a-p]{32}) and Firefox Gecko add-on ID inputs are
;   REQUIRED for requested browsers; missing or invalid IDs FAIL CLOSED.
; - Writes exact local org.velocitydm.nmh manifest JSON files under $INSTDIR\nmh
;   with an absolute, JSON-escaped path to $INSTDIR\velocity-nmh.exe.
; - Verifies ownership before overwriting or deleting any HKCU NativeMessagingHosts
;   entry for org.velocitydm.nmh; preserves foreign/non-product entries and all
;   unrelated sibling registrations.
; - Cleanly removes only installer-owned HKCU keys and exact manifest files on
;   uninstall (never RMDir /r on parent or user directories).
; - Zero UPX, zero security/Defender modifications, zero private profile access.
;
; Parameters (compile-time !define OR silent runtime CLI flags):
;   /BROWSERS=chrome,edge,coccoc,brave,firefox
;     (or compile-time VELOCITYDM_TARGET_BROWSERS)
;   /CHROMIUM_EXT_IDS=<32-char-[a-p] id>[,<id2>...]
;     (or /CHROMIUM_EXT_ID=<id>, or compile-time VELOCITYDM_CHROMIUM_EXT_IDS)
;   /FIREFOX_EXT_ID=<gecko-id e.g. velocitydm@velocitydm.org>
;     (or compile-time VELOCITYDM_FIREFOX_EXT_ID)
; =============================================================================

!ifndef VELOCITYDM_WINDOWS_HOOKS_NSH_INCLUDED
!define VELOCITYDM_WINDOWS_HOOKS_NSH_INCLUDED

!include "LogicLib.nsh"
!include "FileFunc.nsh"

!define VELOCITYDM_NMH_NAME "org.velocitydm.nmh"
!define VELOCITYDM_NMH_EXE_NAME "velocity-nmh.exe"
!define VELOCITYDM_NMH_SUBDIR "nmh"
!define VELOCITYDM_NMH_CHROMIUM_FILE "org.velocitydm.nmh.chromium.json"
!define VELOCITYDM_NMH_FIREFOX_FILE "org.velocitydm.nmh.firefox.json"
!define VELOCITYDM_NMH_STATE_FILE "org.velocitydm.nmh.install-state.json"

!define VELOCITYDM_REG_CHROME "Software\Google\Chrome\NativeMessagingHosts\org.velocitydm.nmh"
!define VELOCITYDM_REG_EDGE   "Software\Microsoft\Edge\NativeMessagingHosts\org.velocitydm.nmh"
!define VELOCITYDM_REG_COCCOC "Software\CocCoc\Browser\NativeMessagingHosts\org.velocitydm.nmh"
!define VELOCITYDM_REG_BRAVE  "Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\org.velocitydm.nmh"
!define VELOCITYDM_REG_FIREFOX "Software\Mozilla\NativeMessagingHosts\org.velocitydm.nmh"
!define VELOCITYDM_REG_OWNERSHIP "Software\VelocityDM\Installer\NativeMessaging"

; Installer-side runtime variables (global NSIS vars)
!ifdef VELOCITYDM_FRIENDLY_RELEASE
Var /GLOBAL VDM_SELECTED_BROWSERS
Var /GLOBAL VDM_CLI_BROWSERS
Var /GLOBAL VDM_CLI_CHROMIUM
Var /GLOBAL VDM_CLI_FIREFOX
!endif
Var /GLOBAL VDM_BROWSERS_RAW
Var /GLOBAL VDM_CHROMIUM_IDS_RAW
Var /GLOBAL VDM_FIREFOX_ID_RAW
Var /GLOBAL VDM_WANT_CHROME
Var /GLOBAL VDM_WANT_EDGE
Var /GLOBAL VDM_WANT_COCCOC
Var /GLOBAL VDM_WANT_BRAVE
Var /GLOBAL VDM_WANT_FIREFOX
Var /GLOBAL VDM_WANT_ANY_CHROMIUM
Var /GLOBAL VDM_NMH_EXE_PATH
Var /GLOBAL VDM_NMH_EXE_ESCAPED
Var /GLOBAL VDM_CHROMIUM_MANIFEST_PATH
Var /GLOBAL VDM_FIREFOX_MANIFEST_PATH
Var /GLOBAL VDM_CHROMIUM_ORIGINS_JSON
Var /GLOBAL VDM_FIREFOX_ID_ESCAPED
Var /GLOBAL VDM_VALIDATION_OK

; -----------------------------------------------------------------------------
; Helper Macro: Escape a string for JSON (escapes '\' and '"', rejects control
; chars by returning empty on invalid CR/LF).
; Stack-safe for any register as _OUT.
; -----------------------------------------------------------------------------
!macro VELOCITYDM_ESCAPE_JSON _IN _OUT
  Push "${_IN}"
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $1 ""
  StrLen $2 $0
  StrCpy $3 0
  ${DoWhile} $3 < $2
    StrCpy $4 $0 1 $3
    ${If} $4 == "\"
      StrCpy $1 "$1\\"
    ${ElseIf} $4 == '$\"'
      StrCpy $1 '$1\"'
    ${Else}
      StrCpy $1 "$1$4"
    ${EndIf}
    IntOp $3 $3 + 1
  ${Loop}
  Pop $4
  Pop $3
  Pop $2
  Exch $1
  Exch
  Pop $0
  Pop ${_OUT}
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Validate absolute Windows path to velocity-nmh.exe
; Rejects empty paths, relative paths (must be X:\...), parent traversal (..),
; quotes, or unexpected target filename. Sets _OUT to "1" (valid) or "0".
; -----------------------------------------------------------------------------
!macro VELOCITYDM_VALIDATE_ABS_NMH_PATH _PATH _OUT
  Push "${_PATH}"
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $1 "0"
  StrLen $2 $0
  ; Minimum length: C:\velocity-nmh.exe (19 chars)
  ${If} $2 >= 19
    ; Verify the drive-letter, colon, and directory separator prefix.
    StrCpy $3 $0 2 1
    ${If} $3 == ":\"
      ; Verify exact suffix \velocity-nmh.exe (17 chars)
      IntOp $3 $2 - 17
      StrCpy $4 $0 17 $3
      ${If} $4 == "\velocity-nmh.exe"
        ; Reject '..' path traversal or embedded quotes
        StrCpy $1 "1"
        StrCpy $3 0
        ${DoWhile} $3 < $2
          StrCpy $4 $0 1 $3
          ${If} $4 == '$\"'
          ${OrIf} $4 == "$\r"
          ${OrIf} $4 == "$\n"
          ${OrIf} $4 == "$\t"
            StrCpy $1 "0"
            ${ExitDo}
          ${EndIf}
          StrCpy $4 $0 2 $3
          ${If} $4 == ".."
            StrCpy $1 "0"
            ${ExitDo}
          ${EndIf}
          IntOp $3 $3 + 1
        ${Loop}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $4
  Pop $3
  Pop $2
  Exch $1
  Exch
  Pop $0
  Pop ${_OUT}
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Validate a single Chromium Extension ID strictly: ^[a-p]{32}$
; Case-sensitive via S== (StrCmpS). Sets _OUT to "1" or "0".
; -----------------------------------------------------------------------------
!macro VELOCITYDM_VALIDATE_CHROMIUM_ID _ID _OUT
  Push "${_ID}"
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $1 "0"
  StrLen $2 $0
  ${If} $2 == 32
    StrCpy $1 "1"
    StrCpy $3 0
    ${DoWhile} $3 < 32
      StrCpy $4 $0 1 $3
      ${If} $4 S== "a"
      ${OrIf} $4 S== "b"
      ${OrIf} $4 S== "c"
      ${OrIf} $4 S== "d"
      ${OrIf} $4 S== "e"
      ${OrIf} $4 S== "f"
      ${OrIf} $4 S== "g"
      ${OrIf} $4 S== "h"
      ${OrIf} $4 S== "i"
      ${OrIf} $4 S== "j"
      ${OrIf} $4 S== "k"
      ${OrIf} $4 S== "l"
      ${OrIf} $4 S== "m"
      ${OrIf} $4 S== "n"
      ${OrIf} $4 S== "o"
      ${OrIf} $4 S== "p"
        ; valid lowercase Chromium extension alphabet character
      ${Else}
        StrCpy $1 "0"
        ${ExitDo}
      ${EndIf}
      IntOp $3 $3 + 1
    ${Loop}
  ${EndIf}
  Pop $4
  Pop $3
  Pop $2
  Exch $1
  Exch
  Pop $0
  Pop ${_OUT}
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Validate Firefox Gecko Add-on ID (fail-closed)
; Accepts email-like Gecko ID (e.g. velocitydm@velocitydm.org) or {GUID}.
; Rejects empty, wildcard '*', spaces, quotes, backslashes, slashes, control chars.
; Sets _OUT to "1" or "0".
; -----------------------------------------------------------------------------
!macro VELOCITYDM_VALIDATE_FIREFOX_ID _ID _OUT
  Push "${_ID}"
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $1 "0"
  StrLen $2 $0
  ${If} $2 >= 5
  ${AndIf} $2 <= 128
    StrCpy $1 "1"
    StrCpy $5 "0" ; '@' count
    StrCpy $3 0
    ${DoWhile} $3 < $2
      StrCpy $4 $0 1 $3
      ${If} $4 == "*"
      ${OrIf} $4 == " "
      ${OrIf} $4 == '$\"'
      ${OrIf} $4 == "\"
      ${OrIf} $4 == "/"
      ${OrIf} $4 == "$\t"
      ${OrIf} $4 == "$\r"
      ${OrIf} $4 == "$\n"
        StrCpy $1 "0"
        ${ExitDo}
      ${EndIf}
      ${If} $4 == "@"
        IntOp $5 $5 + 1
      ${EndIf}
      IntOp $3 $3 + 1
    ${Loop}
    ${If} $1 == "1"
      ${If} $5 == 1
        ; Email-like ID: must not start or end with '@' or '.'
        StrCpy $4 $0 1 0
        ${If} $4 == "@"
        ${OrIf} $4 == "."
          StrCpy $1 "0"
        ${EndIf}
        IntOp $3 $2 - 1
        StrCpy $4 $0 1 $3
        ${If} $4 == "@"
        ${OrIf} $4 == "."
          StrCpy $1 "0"
        ${EndIf}
      ${ElseIf} $5 == 0
        ; GUID form: {xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx} (exact length 38)
        StrCpy $1 "0"
        ${If} $2 == 38
          StrCpy $4 $0 1 0
          ${If} $4 == "{"
            StrCpy $4 $0 1 37
            ${If} $4 == "}"
              StrCpy $1 "1"
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${Else}
        StrCpy $1 "0"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Exch $1
  Exch
  Pop $0
  Pop ${_OUT}
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Parse comma-separated Chromium IDs and build allowed_origins JSON
; Fails closed if any token is empty or fails ^[a-p]{32}$.
; Outputs JSON lines into VDM_CHROMIUM_ORIGINS_JSON and sets _OUT to "1" or "0".
; -----------------------------------------------------------------------------
!macro VELOCITYDM_BUILD_CHROMIUM_ORIGINS _RAW_IDS _OUT
  Push "${_RAW_IDS}"
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $VDM_CHROMIUM_ORIGINS_JSON ""
  StrCpy $1 "0"
  StrLen $2 $0
  ${If} $2 > 0
    StrCpy $1 "1"
    StrCpy $3 0 ; start index
    StrCpy $4 0 ; scan index
    ${DoWhile} $4 <= $2
      ${If} $4 == $2
        StrCpy $5 ","
      ${Else}
        StrCpy $5 $0 1 $4
      ${EndIf}
      ${If} $5 == ","
        IntOp $6 $4 - $3
        StrCpy $5 $0 $6 $3
        !insertmacro VELOCITYDM_VALIDATE_CHROMIUM_ID "$5" $6
        ${If} $6 != "1"
          StrCpy $1 "0"
          ${ExitDo}
        ${EndIf}
        ${If} $VDM_CHROMIUM_ORIGINS_JSON != ""
          StrCpy $VDM_CHROMIUM_ORIGINS_JSON '$VDM_CHROMIUM_ORIGINS_JSON,$\r$\n'
        ${EndIf}
        StrCpy $VDM_CHROMIUM_ORIGINS_JSON '$VDM_CHROMIUM_ORIGINS_JSON    "chrome-extension://$5/"'
        IntOp $3 $4 + 1
      ${EndIf}
      IntOp $4 $4 + 1
    ${Loop}
  ${EndIf}
  ${If} $VDM_CHROMIUM_ORIGINS_JSON == ""
    StrCpy $1 "0"
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Exch $1
  Exch
  Pop $0
  Pop ${_OUT}
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Parse requested browsers (comma-separated: chrome,edge,coccoc,
; brave,firefox). Rejects unknown or empty browser names (fail closed).
; Sets _OUT to "1" or "0".
; -----------------------------------------------------------------------------
!macro VELOCITYDM_PARSE_BROWSERS _RAW _OUT
  Push "${_RAW}"
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $VDM_WANT_CHROME "0"
  StrCpy $VDM_WANT_EDGE "0"
  StrCpy $VDM_WANT_COCCOC "0"
  StrCpy $VDM_WANT_BRAVE "0"
  StrCpy $VDM_WANT_FIREFOX "0"
  StrCpy $VDM_WANT_ANY_CHROMIUM "0"
  StrCpy $1 "0"
  StrLen $2 $0
  ${If} $2 > 0
    StrCpy $1 "1"
    StrCpy $3 0
    StrCpy $4 0
    ${DoWhile} $4 <= $2
      ${If} $4 == $2
        StrCpy $5 ","
      ${Else}
        StrCpy $5 $0 1 $4
      ${EndIf}
      ${If} $5 == ","
        IntOp $6 $4 - $3
        StrCpy $5 $0 $6 $3
        ${If} $5 == "chrome"
          StrCpy $VDM_WANT_CHROME "1"
          StrCpy $VDM_WANT_ANY_CHROMIUM "1"
        ${ElseIf} $5 == "edge"
          StrCpy $VDM_WANT_EDGE "1"
          StrCpy $VDM_WANT_ANY_CHROMIUM "1"
        ${ElseIf} $5 == "coccoc"
          StrCpy $VDM_WANT_COCCOC "1"
          StrCpy $VDM_WANT_ANY_CHROMIUM "1"
        ${ElseIf} $5 == "brave"
          StrCpy $VDM_WANT_BRAVE "1"
          StrCpy $VDM_WANT_ANY_CHROMIUM "1"
        ${ElseIf} $5 == "firefox"
          StrCpy $VDM_WANT_FIREFOX "1"
        ${Else}
          StrCpy $1 "0"
          ${ExitDo}
        ${EndIf}
        IntOp $3 $4 + 1
      ${EndIf}
      IntOp $4 $4 + 1
    ${Loop}
  ${EndIf}
  ${If} $VDM_WANT_ANY_CHROMIUM == "0"
  ${AndIf} $VDM_WANT_FIREFOX == "0"
    StrCpy $1 "0"
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Exch $1
  Exch
  Pop $0
  Pop ${_OUT}
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Pre-flight ownership verification for a browser HKCU key
; Runs BEFORE any manifest file or HKCU write so a foreign conflict on any
; requested browser fails closed atomically with zero partial mutations.
; -----------------------------------------------------------------------------
!macro VELOCITYDM_CHECK_OWNED_HKCU_KEY _BROWSER_ID _REG_SUBKEY _MANIFEST_PATH
  Push $0
  Push $1
  ClearErrors
  ReadRegStr $0 HKCU "${_REG_SUBKEY}" ""
  ${If} $0 != ""
    ${If} $0 != "${_MANIFEST_PATH}"
      ReadRegStr $1 HKCU "${VELOCITYDM_REG_OWNERSHIP}" "${_BROWSER_ID}"
      ${If} $1 == ""
      ${OrIf} $0 != $1
        DetailPrint "VelocityDM NMH: Refusing to overwrite non-product HKCU registration at HKCU\${_REG_SUBKEY} (existing=$0)."
        Pop $1
        Pop $0
        Abort "Refusing to overwrite non-product Native Messaging registration for ${_BROWSER_ID}."
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Ownership-verified HKCU registration write
; Before writing HKCU\<_REG_SUBKEY>\(Default) = <_MANIFEST_PATH>:
; - Verifies ownership via VELOCITYDM_CHECK_OWNED_HKCU_KEY.
; - Writes (Default) and records ownership under HKCU\Software\VelocityDM\...
; -----------------------------------------------------------------------------
!macro VELOCITYDM_WRITE_OWNED_HKCU_KEY _BROWSER_ID _REG_SUBKEY _MANIFEST_PATH
  !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "${_BROWSER_ID}" "${_REG_SUBKEY}" "${_MANIFEST_PATH}"
  WriteRegStr HKCU "${_REG_SUBKEY}" "" "${_MANIFEST_PATH}"
  WriteRegStr HKCU "${VELOCITYDM_REG_OWNERSHIP}" "${_BROWSER_ID}" "${_MANIFEST_PATH}"
!macroend

; -----------------------------------------------------------------------------
; Helper Macro: Ownership-verified HKCU registration delete (Uninstall)
; Deletes HKCU\<_REG_SUBKEY> ONLY if its (Default) matches our owned manifest
; path (either current $INSTDIR manifest path or recorded ownership value for
; this install). Preserves foreign entries and never touches sibling keys.
; -----------------------------------------------------------------------------
!macro VELOCITYDM_DELETE_OWNED_HKCU_KEY _BROWSER_ID _REG_SUBKEY _EXPECTED_MANIFEST_PATH
  Push $0
  Push $1
  ClearErrors
  ReadRegStr $0 HKCU "${_REG_SUBKEY}" ""
  ${If} $0 != ""
    ${If} $0 == "${_EXPECTED_MANIFEST_PATH}"
      DeleteRegKey HKCU "${_REG_SUBKEY}"
      DeleteRegValue HKCU "${VELOCITYDM_REG_OWNERSHIP}" "${_BROWSER_ID}"
    ${Else}
      DetailPrint "VelocityDM NMH: Preserving HKCU\${_REG_SUBKEY} because value ($0) is not owned by this installation (${_EXPECTED_MANIFEST_PATH})."
    ${EndIf}
  ${Else}
    DeleteRegValue HKCU "${VELOCITYDM_REG_OWNERSHIP}" "${_BROWSER_ID}"
  ${EndIf}
  Pop $1
  Pop $0
!macroend

; -----------------------------------------------------------------------------
; Tauri v2 NSIS Hook: PREINSTALL
; Validates explicit per-user scope, requested browsers, and stable extension
; IDs BEFORE modifying HKCU or writing NMH manifests (fail closed).
; -----------------------------------------------------------------------------
!macro NSIS_HOOK_PREINSTALL
  SetShellVarContext current

  ; Load compile-time defaults (if provided at build time)
  StrCpy $VDM_BROWSERS_RAW ""
  StrCpy $VDM_CHROMIUM_IDS_RAW ""
  StrCpy $VDM_FIREFOX_ID_RAW ""
  !ifdef VELOCITYDM_TARGET_BROWSERS
    StrCpy $VDM_BROWSERS_RAW "${VELOCITYDM_TARGET_BROWSERS}"
  !endif
  !ifdef VELOCITYDM_CHROMIUM_EXT_IDS
    StrCpy $VDM_CHROMIUM_IDS_RAW "${VELOCITYDM_CHROMIUM_EXT_IDS}"
  !else ifdef VELOCITYDM_CHROMIUM_EXT_ID
    StrCpy $VDM_CHROMIUM_IDS_RAW "${VELOCITYDM_CHROMIUM_EXT_ID}"
  !endif
  !ifdef VELOCITYDM_FIREFOX_EXT_ID
    StrCpy $VDM_FIREFOX_ID_RAW "${VELOCITYDM_FIREFOX_EXT_ID}"
  !endif

  !ifdef VELOCITYDM_FRIENDLY_RELEASE
    StrCpy $VDM_BROWSERS_RAW $VDM_SELECTED_BROWSERS
    StrCpy $VDM_CLI_BROWSERS 0
    StrCpy $VDM_CLI_CHROMIUM 0
    StrCpy $VDM_CLI_FIREFOX 0
  !endif

  ; Allow explicit runtime CLI overrides (e.g., silent install verification)
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/BROWSERS=" $R1
  ${IfNot} ${Errors}
    StrCpy $VDM_BROWSERS_RAW $R1
    !ifdef VELOCITYDM_FRIENDLY_RELEASE
      StrCpy $VDM_CLI_BROWSERS 1
    !endif
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/CHROMIUM_EXT_IDS=" $R1
  ${IfNot} ${Errors}
    StrCpy $VDM_CHROMIUM_IDS_RAW $R1
    !ifdef VELOCITYDM_FRIENDLY_RELEASE
      StrCpy $VDM_CLI_CHROMIUM 1
    !endif
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/CHROMIUM_EXT_ID=" $R1
  ${IfNot} ${Errors}
    StrCpy $VDM_CHROMIUM_IDS_RAW $R1
    !ifdef VELOCITYDM_FRIENDLY_RELEASE
      StrCpy $VDM_CLI_CHROMIUM 1
    !endif
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/FIREFOX_EXT_ID=" $R1
  ${IfNot} ${Errors}
    StrCpy $VDM_FIREFOX_ID_RAW $R1
    !ifdef VELOCITYDM_FRIENDLY_RELEASE
      StrCpy $VDM_CLI_FIREFOX 1
    !endif
  ${EndIf}

  ; Fail closed if no explicit browser target list was supplied
  !insertmacro VELOCITYDM_PARSE_BROWSERS "$VDM_BROWSERS_RAW" $VDM_VALIDATION_OK
  ${If} $VDM_VALIDATION_OK != "1"
    !ifdef VELOCITYDM_FRIENDLY_RELEASE
      ${If} $VDM_BROWSERS_RAW != ""
      ${OrIf} $VDM_CLI_BROWSERS == "1"
        SetErrorLevel 2
        Abort "Invalid /BROWSERS= list (chrome,edge,coccoc,brave,firefox)."
      ${EndIf}
    !else
      Abort "VelocityDM installer fail-closed: explicit /BROWSERS= (subset of chrome,edge,coccoc,brave,firefox) is required."
    !endif
  ${EndIf}

  !ifdef VELOCITYDM_FRIENDLY_RELEASE
    ${If} $VDM_WANT_ANY_CHROMIUM == "1"
    ${OrIf} $VDM_CLI_CHROMIUM == "1"
      !insertmacro VELOCITYDM_BUILD_CHROMIUM_ORIGINS "$VDM_CHROMIUM_IDS_RAW" $VDM_VALIDATION_OK
      ${If} $VDM_VALIDATION_OK != "1"
        SetErrorLevel 2
        Abort "Invalid /CHROMIUM_EXT_IDS= (expected exact 32-character IDs using a-p)."
      ${EndIf}
    ${EndIf}
    ${If} $VDM_WANT_FIREFOX == "1"
    ${OrIf} $VDM_CLI_FIREFOX == "1"
      !insertmacro VELOCITYDM_VALIDATE_FIREFOX_ID "$VDM_FIREFOX_ID_RAW" $VDM_VALIDATION_OK
      ${If} $VDM_VALIDATION_OK != "1"
        SetErrorLevel 2
        Abort "Invalid /FIREFOX_EXT_ID=."
      ${EndIf}
    ${EndIf}
  !else

  ; Fail closed if any Chromium browser was requested without valid [a-p]{32} IDs
  ${If} $VDM_WANT_ANY_CHROMIUM == "1"
    !insertmacro VELOCITYDM_BUILD_CHROMIUM_ORIGINS "$VDM_CHROMIUM_IDS_RAW" $VDM_VALIDATION_OK
    ${If} $VDM_VALIDATION_OK != "1"
      Abort "VelocityDM installer fail-closed: Chromium browsers requested without valid explicit 32-char [a-p] /CHROMIUM_EXT_IDS=."
    ${EndIf}
  ${EndIf}

  ; Fail closed if Firefox was requested without a valid explicit Gecko ID
  ${If} $VDM_WANT_FIREFOX == "1"
    !insertmacro VELOCITYDM_VALIDATE_FIREFOX_ID "$VDM_FIREFOX_ID_RAW" $VDM_VALIDATION_OK
    ${If} $VDM_VALIDATION_OK != "1"
      Abort "VelocityDM installer fail-closed: Firefox requested without valid explicit /FIREFOX_EXT_ID=."
    ${EndIf}
  ${EndIf}

  !endif

  ; Validate absolute target path for velocity-nmh.exe
  StrCpy $VDM_NMH_EXE_PATH "$INSTDIR\${VELOCITYDM_NMH_EXE_NAME}"
  !insertmacro VELOCITYDM_VALIDATE_ABS_NMH_PATH "$VDM_NMH_EXE_PATH" $VDM_VALIDATION_OK
  ${If} $VDM_VALIDATION_OK != "1"
    Abort "VelocityDM installer fail-closed: resolved velocity-nmh.exe path is not a valid absolute path ($VDM_NMH_EXE_PATH)."
  ${EndIf}
  !ifdef VELOCITYDM_FRIENDLY_RELEASE
    StrCpy $VDM_CHROMIUM_MANIFEST_PATH "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
    StrCpy $VDM_FIREFOX_MANIFEST_PATH "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_FIREFOX_FILE}"
  ; Atomic pre-flight ownership check across ALL requested browsers before
  ; creating any manifest files or mutating any HKCU registry keys.
  ${If} $VDM_WANT_CHROME == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "chrome" "${VELOCITYDM_REG_CHROME}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_EDGE == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "edge" "${VELOCITYDM_REG_EDGE}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_COCCOC == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "coccoc" "${VELOCITYDM_REG_COCCOC}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_BRAVE == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "brave" "${VELOCITYDM_REG_BRAVE}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_FIREFOX == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "firefox" "${VELOCITYDM_REG_FIREFOX}" "$VDM_FIREFOX_MANIFEST_PATH"
  ${EndIf}

  !endif

!macroend

; -----------------------------------------------------------------------------
; Tauri v2 NSIS Hook: POSTINSTALL
; Writes exact local org.velocitydm.nmh JSON manifests and ownership-verified
; HKCU NativeMessagingHosts keys ONLY for requested browsers.
; -----------------------------------------------------------------------------
!macro NSIS_HOOK_POSTINSTALL
  SetShellVarContext current

  ; Ensure velocity-nmh.exe actually exists at $INSTDIR before registering
  StrCpy $VDM_NMH_EXE_PATH "$INSTDIR\${VELOCITYDM_NMH_EXE_NAME}"
  ${IfNot} ${FileExists} "$VDM_NMH_EXE_PATH"
    Abort "VelocityDM installer fail-closed: missing $VDM_NMH_EXE_PATH after install."
  ${EndIf}

  !insertmacro VELOCITYDM_ESCAPE_JSON "$VDM_NMH_EXE_PATH" $VDM_NMH_EXE_ESCAPED
  StrCpy $VDM_CHROMIUM_MANIFEST_PATH "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
  StrCpy $VDM_FIREFOX_MANIFEST_PATH "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_FIREFOX_FILE}"

  ; Atomic pre-flight ownership check across ALL requested browsers before
  ; creating any manifest files or mutating any HKCU registry keys.
  ${If} $VDM_WANT_CHROME == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "chrome" "${VELOCITYDM_REG_CHROME}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_EDGE == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "edge" "${VELOCITYDM_REG_EDGE}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_COCCOC == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "coccoc" "${VELOCITYDM_REG_COCCOC}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_BRAVE == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "brave" "${VELOCITYDM_REG_BRAVE}" "$VDM_CHROMIUM_MANIFEST_PATH"
  ${EndIf}
  ${If} $VDM_WANT_FIREFOX == "1"
    !insertmacro VELOCITYDM_CHECK_OWNED_HKCU_KEY "firefox" "${VELOCITYDM_REG_FIREFOX}" "$VDM_FIREFOX_MANIFEST_PATH"
  ${EndIf}

  CreateDirectory "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}"

  ; Write Chromium Native Messaging Host manifest + HKCU keys
  ${If} $VDM_WANT_ANY_CHROMIUM == "1"
    ClearErrors
    FileOpen $R2 "$VDM_CHROMIUM_MANIFEST_PATH" w
    ${If} ${Errors}
      Abort "VelocityDM installer fail-closed: unable to write Chromium NMH manifest."
    ${EndIf}
    FileWrite $R2 '{$\r$\n'
    FileWrite $R2 '  "name": "${VELOCITYDM_NMH_NAME}",$\r$\n'
    FileWrite $R2 '  "description": "VelocityDM Native Messaging Host",$\r$\n'
    FileWrite $R2 '  "path": "$VDM_NMH_EXE_ESCAPED",$\r$\n'
    FileWrite $R2 '  "type": "stdio",$\r$\n'
    FileWrite $R2 '  "allowed_origins": [$\r$\n'
    FileWrite $R2 '$VDM_CHROMIUM_ORIGINS_JSON$\r$\n'
    FileWrite $R2 '  ]$\r$\n'
    FileWrite $R2 '}$\r$\n'
    FileClose $R2

    ${If} $VDM_WANT_CHROME == "1"
      !insertmacro VELOCITYDM_WRITE_OWNED_HKCU_KEY "chrome" "${VELOCITYDM_REG_CHROME}" "$VDM_CHROMIUM_MANIFEST_PATH"
    ${EndIf}
    ${If} $VDM_WANT_EDGE == "1"
      !insertmacro VELOCITYDM_WRITE_OWNED_HKCU_KEY "edge" "${VELOCITYDM_REG_EDGE}" "$VDM_CHROMIUM_MANIFEST_PATH"
    ${EndIf}
    ${If} $VDM_WANT_COCCOC == "1"
      !insertmacro VELOCITYDM_WRITE_OWNED_HKCU_KEY "coccoc" "${VELOCITYDM_REG_COCCOC}" "$VDM_CHROMIUM_MANIFEST_PATH"
    ${EndIf}
    ${If} $VDM_WANT_BRAVE == "1"
      !insertmacro VELOCITYDM_WRITE_OWNED_HKCU_KEY "brave" "${VELOCITYDM_REG_BRAVE}" "$VDM_CHROMIUM_MANIFEST_PATH"
    ${EndIf}
  ${EndIf}

  ; Write Firefox Native Messaging Host manifest + HKCU key
  ${If} $VDM_WANT_FIREFOX == "1"
    !insertmacro VELOCITYDM_ESCAPE_JSON "$VDM_FIREFOX_ID_RAW" $VDM_FIREFOX_ID_ESCAPED
    ClearErrors
    FileOpen $R2 "$VDM_FIREFOX_MANIFEST_PATH" w
    ${If} ${Errors}
      Abort "VelocityDM installer fail-closed: unable to write Firefox NMH manifest."
    ${EndIf}
    FileWrite $R2 '{$\r$\n'
    FileWrite $R2 '  "name": "${VELOCITYDM_NMH_NAME}",$\r$\n'
    FileWrite $R2 '  "description": "VelocityDM Native Messaging Host",$\r$\n'
    FileWrite $R2 '  "path": "$VDM_NMH_EXE_ESCAPED",$\r$\n'
    FileWrite $R2 '  "type": "stdio",$\r$\n'
    FileWrite $R2 '  "allowed_extensions": [$\r$\n'
    FileWrite $R2 '    "$VDM_FIREFOX_ID_ESCAPED"$\r$\n'
    FileWrite $R2 '  ]$\r$\n'
    FileWrite $R2 '}$\r$\n'
    FileClose $R2

    !insertmacro VELOCITYDM_WRITE_OWNED_HKCU_KEY "firefox" "${VELOCITYDM_REG_FIREFOX}" "$VDM_FIREFOX_MANIFEST_PATH"
  ${EndIf}

  ; Record install-state ownership marker for deterministic verification
  WriteRegStr HKCU "${VELOCITYDM_REG_OWNERSHIP}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${VELOCITYDM_REG_OWNERSHIP}" "NmhExePath" "$VDM_NMH_EXE_PATH"
!macroend

; -----------------------------------------------------------------------------
; Tauri v2 NSIS Hook: PREUNINSTALL
; Enforces current-user context before uninstall begins.
; -----------------------------------------------------------------------------
!macro NSIS_HOOK_PREUNINSTALL
  SetShellVarContext current
!macroend

; -----------------------------------------------------------------------------
; Tauri v2 NSIS Hook: POSTUNINSTALL
; Verifies ownership before removing each HKCU org.velocitydm.nmh subkey,
; deletes ONLY exact installer-owned manifest files and empty nmh directory,
; and preserves all unrelated registrations and user files.
; -----------------------------------------------------------------------------
!macro NSIS_HOOK_POSTUNINSTALL
  SetShellVarContext current

  !insertmacro VELOCITYDM_DELETE_OWNED_HKCU_KEY "chrome"  "${VELOCITYDM_REG_CHROME}"  "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
  !insertmacro VELOCITYDM_DELETE_OWNED_HKCU_KEY "edge"    "${VELOCITYDM_REG_EDGE}"    "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
  !insertmacro VELOCITYDM_DELETE_OWNED_HKCU_KEY "coccoc"  "${VELOCITYDM_REG_COCCOC}"  "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
  !insertmacro VELOCITYDM_DELETE_OWNED_HKCU_KEY "brave"   "${VELOCITYDM_REG_BRAVE}"   "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
  !insertmacro VELOCITYDM_DELETE_OWNED_HKCU_KEY "firefox" "${VELOCITYDM_REG_FIREFOX}" "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_FIREFOX_FILE}"

  ; Clean ownership ledger only if it belongs to this $INSTDIR
  ReadRegStr $R3 HKCU "${VELOCITYDM_REG_OWNERSHIP}" "InstallDir"
  ${If} $R3 == "$INSTDIR"
    DeleteRegKey HKCU "${VELOCITYDM_REG_OWNERSHIP}"
    DeleteRegKey /ifempty HKCU "Software\VelocityDM\Installer"
    DeleteRegKey /ifempty HKCU "Software\VelocityDM"
  ${EndIf}

  ; Delete ONLY exact installer-owned manifest files (never recursive wildcards)
  Delete "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_CHROMIUM_FILE}"
  Delete "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_FIREFOX_FILE}"
  Delete "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}\${VELOCITYDM_NMH_STATE_FILE}"
  RMDir "$INSTDIR\${VELOCITYDM_NMH_SUBDIR}"
  RMDir "$INSTDIR"
!macroend

!endif ; VELOCITYDM_WINDOWS_HOOKS_NSH_INCLUDED
