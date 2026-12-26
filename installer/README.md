# VelocityDM v1.0 Windows Per-User Installer Plan & Verification

This directory contains the production per-user Windows NSIS installer plan,
Tauri v2 Windows NSIS hooks, Native Messaging Host (`org.velocitydm.nmh`)
manifest templates/logic, and parameterized PE metadata & hygiene verification
for **VelocityDM v1.0** (`SPEC.md` Sections 1.1, 4.3, 5.3; `prd_download_manager.md` Section 4).

## Files

- [`../src-tauri/tauri.windows.conf.json`](../src-tauri/tauri.windows.conf.json): Tauri v2 Windows overlay enabling per-user NSIS bundling (`installMode: "currentUser"`, `compression: "zlib"`, `installerHooks: "../installer/windows-hooks.nsh"`, English + Vietnamese, no hardcoded signing data).
- [`windows-hooks.nsh`](windows-hooks.nsh): Tauri v2 NSIS hooks (`NSIS_HOOK_PREINSTALL`, `NSIS_HOOK_POSTINSTALL`, `NSIS_HOOK_PREUNINSTALL`, `NSIS_HOOK_POSTUNINSTALL`) implementing fail-closed explicit ID validation, JSON path escaping, atomic pre-flight HKCU ownership checks, and clean uninstall preserving unrelated sibling registrations.
- [`windows-hooks.nsi`](windows-hooks.nsi): SPEC Section 2.1 canonical entrypoint including `windows-hooks.nsh`.
- [`per-user-plan.nsi`](per-user-plan.nsi): Full standalone per-user NSIS installer script as source (`RequestExecutionLevel user`, `InstallDir "$LOCALAPPDATA\Programs\VelocityDM"`, `SetShellVarContext current`, `VIProductVersion`/`VIAddVersionKey` metadata, exact file uninstall without `RMDir /r`).
- [`nmh-chrome.json.hbs`](nmh-chrome.json.hbs) & [`nmh-firefox.json.hbs`](nmh-firefox.json.hbs): Canonical `org.velocitydm.nmh` Native Messaging Host JSON manifest templates.
- [`nmh-manifest.mjs`](nmh-manifest.mjs): Zero-dependency Node ESM manifest generator, WXT artifact inspector, and ownership-verified HKCU install/uninstall planner.
- [`pe-metadata-audit.mjs`](pe-metadata-audit.mjs): Zero-dependency Node ESM PE32/PE32+ metadata, `asInvoker` manifest, packer/entropy, and SHA-256 auditor.
- [`verify-artifacts.ps1`](verify-artifacts.ps1): Windows PowerShell 5.1+ parameterized artifact verifier with `FileVersionInfo`, raw PE/manifest/packer audit, `SHA256SUMS.txt` output, factual `Get-AuthenticodeSignature` status, and read-only Windows Defender status (no elevation, no security changes, no uploads).

## Strict Per-User & Fail-Closed Contract

1. **No Elevation / No HKLM**: `RequestExecutionLevel user` (`asInvoker`), `SetShellVarContext current`, installs into `$LOCALAPPDATA\Programs\VelocityDM`, writes ONLY under `HKCU`.
2. **Explicit Stable Extension IDs (Fail Closed)**:
   - Requested browsers (`/BROWSERS=chrome,edge,coccoc,brave,firefox` or compile-time `-DVELOCITYDM_TARGET_BROWSERS=...`) are required.
   - Any requested Chromium browser (`chrome`, `edge`, `coccoc`, `brave`) requires explicit 32-character `[a-p]{32}` ID(s) via `/CHROMIUM_EXT_IDS=...` (or `-DVELOCITYDM_CHROMIUM_EXT_IDS=...`).
   - Requesting `firefox` requires an explicit valid Gecko add-on ID via `/FIREFOX_EXT_ID=...` (or `-DVELOCITYDM_FIREFOX_EXT_ID=...`, matching `velocitydm@velocitydm.org` in `browser-extension/.output/firefox-mv3/manifest.json`).
   - Missing, empty, placeholder, or wildcard inputs abort installation before writing any manifest or HKCU key.
3. **Exact `org.velocitydm.nmh` Manifests & HKCU Keys**:
   - Local manifests are written under `$INSTDIR\nmh\org.velocitydm.nmh.chromium.json` and `$INSTDIR\nmh\org.velocitydm.nmh.firefox.json` with an absolute, JSON-escaped path to `$INSTDIR\velocity-nmh.exe`.
   - HKCU keys written ONLY for requested browsers:
     - `chrome`: `HKCU\Software\Google\Chrome\NativeMessagingHosts\org.velocitydm.nmh`
     - `edge`: `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\org.velocitydm.nmh`
     - `coccoc`: `HKCU\Software\CocCoc\Browser\NativeMessagingHosts\org.velocitydm.nmh`
     - `brave`: `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\org.velocitydm.nmh`
     - `firefox`: `HKCU\Software\Mozilla\NativeMessagingHosts\org.velocitydm.nmh`
4. **Ownership Verification & Clean Uninstall**:
   - Before writing any manifest or HKCU key, the installer verifies all requested browser keys atomically; if an existing `org.velocitydm.nmh` `(Default)` value points to a foreign/non-product path, installation fails closed without mutating it.
   - Uninstall deletes an `org.velocitydm.nmh` HKCU subkey ONLY if its `(Default)` matches this installation's exact manifest path, deletes ONLY exact installer-owned files, and preserves all unrelated sibling registrations.
5. **No UPX / No Unverified Claims**:
   - Zero UPX packing, zero security/Defender policy edits, zero external uploads, and zero "signed" or "AV clean" claims without recorded local evidence.
   - Note on non-ASCII Windows install paths: `nmh-manifest.mjs` and PowerShell verification write/read full UTF-8 without BOM; NSIS `FileWrite` uses active codepage for non-ASCII paths, so ASCII per-user install paths (standard `%LOCALAPPDATA%\Programs\VelocityDM`) are recommended for NSIS builds.

## Exact Core v1.0 Integration Fields & Prerequisites

`src-tauri/build.rs` is intentionally NOT modified by this branch (Core owns custom ACL generation, `VersionInfo`, and `asInvoker` app manifest injection). Before running the final product release build and runtime gate, Core / Release must supply:

1. **Product Version & Binaries**:
   - `VelocityDM.exe` (MSVC `x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`) with embedded `RT_MANIFEST` (`requestedExecutionLevel level="asInvoker" uiAccess="false"`) and `RT_VERSION` (`ProductName = "VelocityDM"`, `FileDescription`, `LegalCopyright` containing `MIT`, `FileVersion`/`ProductVersion = "1.0.0.0"`, `OriginalFilename = "VelocityDM.exe"`).
   - `velocity-nmh.exe` with the same clean `asInvoker` manifest and `RT_VERSION` (`OriginalFilename = "velocity-nmh.exe"`), staged alongside `VelocityDM.exe` in `$INSTDIR`.
2. **Sidecars**:
   - Official unmodified `yt-dlp.exe` and `ffmpeg.exe` (no UPX) staged via Core's `externalBin` / sidecar config or `-DVELOCITYDM_YTDLP_EXE` / `-DVELOCITYDM_FFMPEG_EXE`.
3. **Stable Published Extension IDs**:
   - Explicit 32-character `[a-p]{32}` Chromium extension ID(s) from the published store/release key.
   - Explicit Firefox Gecko add-on ID (`velocitydm@velocitydm.org` from `browser-extension/wxt.config.ts` and `browser-extension/.output/firefox-mv3/manifest.json`).
4. **Optional Code Signing (CI Release Only)**:
   - Keep `certificateThumbprint: null` in source; inject signing credentials exclusively in CI (e.g. SignPath.io / Authenticode SHA-256 + RFC3161 timestamp) without committing any private signing material.

## Standalone NSIS Build Example (After Core Supplies v1.0 Artifacts)

```powershell
makensis `
  /DVELOCITYDM_VERSION=1.0.0 `
  /DVELOCITYDM_APP_EXE="C:\path\to\release\VelocityDM.exe" `
  /DVELOCITYDM_NMH_EXE="C:\path\to\release\velocity-nmh.exe" `
  /DVELOCITYDM_YTDLP_EXE="C:\path\to\release\yt-dlp.exe" `
  /DVELOCITYDM_FFMPEG_EXE="C:\path\to\release\ffmpeg.exe" `
  /DVELOCITYDM_TARGET_BROWSERS="chrome,edge,coccoc,brave,firefox" `
  /DVELOCITYDM_CHROMIUM_EXT_IDS="<32-char-a-p-id>" `
  /DVELOCITYDM_FIREFOX_EXT_ID="velocitydm@velocitydm.org" `
  installer\per-user-plan.nsi
```
