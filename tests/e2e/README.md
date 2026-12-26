# VelocityDM v1.0 Milestone D — Installer Contract & Product Runtime E2E Harness

This directory provides:
1. **Immediate deterministic source contract regression** (`installer-contract.test.mjs`) — runnable now before Core v1.0 binaries exist.
2. **Parameterized product runtime gate** (`run-product-gate.mjs`) — audits actual built binaries and WXT artifacts, failing closed with explicit `BLOCKED` status (exit code `2`) until real Core v1.0 artifacts are supplied.
3. **Real Windows per-user install/uninstall acceptance harness** (`verify-product-install.ps1`) — executes the actual per-user NSIS installer and uninstaller on scoped host `.14` with read-only Defender status, no elevation, no security modifications, and no uploads.

## Exit Code Contract

| Exit Code | Status | Meaning |
| :--- | :--- | :--- |
| `0` | `PASS` | Actual product artifacts present and all checks passed |
| `1` | `FAIL` | One or more metadata, manifest, packer, registry, or cleanup checks failed |
| `2` | `BLOCKED` | Required actual product binaries or clean host prerequisites are missing (never fakes artifacts to claim pass) |

## 1. Source Contract Checks (Runnable Now)

Known real extension source tests in `browser-extension/` (`pnpm --dir browser-extension test`) already pass. Run the deterministic Milestone D installer contract suite with:

```powershell
node --test tests/e2e/installer-contract.test.mjs
```

This verifies:
- Alignment with existing WXT build artifacts (`browser-extension/.output/{chrome-mv3,firefox-mv3}/manifest.json`) and `org.velocitydm.nmh`.
- Fail-closed Chromium (`^[a-p]{32}$`) and Firefox Gecko ID validation.
- Exact `org.velocitydm.nmh` JSON manifest rendering and RFC 8259 Windows path escaping for `velocity-nmh.exe`.
- Ownership verification before overwriting or deleting HKCU entries, preservation of unrelated sibling registrations, and clean uninstall of exact owned files/keys.
- Static hygiene of `src-tauri/tauri.windows.conf.json`, `installer/windows-hooks.nsh`, `installer/windows-hooks.nsi`, and `installer/per-user-plan.nsi`.
- PE metadata/manifest/packer auditor unit tests (in-memory synthetic buffers only; never written or launched as fake product artifacts).
- Explicit `BLOCKED` (`exitCode: 2`) behavior of `run-product-gate.mjs` when actual Core v1.0 artifacts are absent.

## 2. Final Product Runtime Gate (After Core Supplies v1.0 Release Assets)

### Step A: Parameterized PE Metadata & Checksum Gate (Node or PowerShell)

```powershell
# Node cross-check gate
node tests/e2e/run-product-gate.mjs `
  --artifact-dir "C:\path\to\v1.0-release-assets" `
  --expected-version "1.0.0" `
  --browsers "chrome,edge,coccoc,brave,firefox" `
  --chromium-ext-ids "<32-char-a-p-id>" `
  --firefox-ext-id "velocitydm@velocitydm.org" `
  --require-sidecars `
  --output-dir "C:\path\to\gate-output"

# Windows PowerShell metadata + Authenticode + read-only Defender status audit (no uploads)
powershell -NoProfile -ExecutionPolicy Bypass -File installer/verify-artifacts.ps1 `
  -ArtifactDir "C:\path\to\v1.0-release-assets" `
  -ExpectedVersion "1.0.0" `
  -RequireSidecars `
  -OutputDir "C:\path\to\gate-output"
```

### Step B: Real Per-User Install/Uninstall Verification on Scoped Host `.14`

Run as a standard non-elevated user on scoped host `.14` (never touches private browser profiles, never changes Defender/security settings, never uploads artifacts):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/e2e/verify-product-install.ps1 `
  -InstallerExePath "C:\path\to\v1.0-release-assets\VelocityDM-1.0.0-x64-per-user-setup.exe" `
  -ExpectedVersion "1.0.0" `
  -Browsers "chrome,edge,coccoc,brave,firefox" `
  -ChromiumExtensionIds "<32-char-a-p-id>" `
  -FirefoxExtensionId "velocitydm@velocitydm.org" `
  -VerifyCanaryPreservation `
  -OutputDir "C:\path\to\gate-output"
```

Optional local-only Defender custom scan (still zero uploads, zero security setting changes): add `-RunLocalDefenderScan`.

## Explicit Blocked States

The product runtime gate and `.14` install harness intentionally exit `2` (`BLOCKED`) when:
- Actual Core v1.0 `VelocityDM.exe`, `velocity-nmh.exe`, or per-user NSIS installer binary is not yet present.
- `-RequireSidecars` / `--require-sidecars` is set and actual `yt-dlp.exe` or `ffmpeg.exe` is missing.
- A pre-existing `HKCU\...\NativeMessagingHosts\org.velocitydm.nmh` entry already exists on the `.14` host (refuses to clobber existing registrations).

---

# Integrated Product Runtime Acceptance Automation (QA-01 .. QA-03)

In addition to the preserved Milestone D / QA-04 installer & binary gate above, `tests/e2e/` provides integrated runtime acceptance automation against the **shipping `VelocityDM.exe`**, **actual built WXT MV3 extension** (`browser-extension/.output/chrome-mv3`), and **actual `velocity-nmh.exe`** Native Messaging Host:

| File | Purpose |
| :--- | :--- |
| `acceptance-common.mjs` | Shared SHA-256 binary pinning, PE hygiene checks, DB/profile isolation guards, EN/VI parameterizable selectors, read-only SQLite evidence collector, external media authorization & DRM blocklist, fail-closed verdict engine |
| `origin-evidence.mjs` | NDJSON analyzers for `qa01-origin-v1`, `qa02-origin-v2` (including `< 250 ms` latency & zero-cookie-leak checks), and `qa03-original-media-v1/index.m3u8` non-DRM validation |
| `media-sync-verify.mjs` | FFprobe A/V stream verifier (1080p MP4 + MP3) and FFmpeg flash-luma vs PCM test-tone A/V synchronization analyzer |
| `cdp-browser.mjs` | Zero-dependency RFC 6455 loopback CDP client, isolated Chromium launcher, real popup opt-in driver, and closed-Shadow-DOM Floating Video Panel click driver |
| `win-uia-driver.ps1` | Windows PowerShell 5.1 UI Automation driver for the shipping Fluent `VelocityDM.exe` window (exact PID targeting, pre-armed `< 250 ms` dialog watcher, UIA tree + screenshot failure evidence) |
| `run-qa01.mjs` | QA-01: 512,000,000-byte dynamic loopback download, 8 concurrent initial ranges, work stealing, ~45% exact-PID stop, read-only SQLite checkpoint, reopen & GUI Resume, persisted offset resume & SHA-256/size proof |
| `run-qa02.mjs` | QA-02: Isolated Chromium + opted-in WXT MV3 + approved-installer NMH, cookie-gated ZIP click to visible Add dialog `< 250 ms`, independent name/size/SHA-256 check, matching-acceptance-only browser cancel, and disconnected-host fail-open |
| `run-qa03.mjs` | QA-03: Real extension Floating Video Panel on synthetic HTML/HLS fixture (`qa03-original-media-v1/index.m3u8`) + optional authorized non-DRM external media, 1080p MP4 & MP3 quality actions, FFprobe + flash/tone A/V sync proof |
| `run-acceptance-suite.mjs` | Unified entrypoint running any subset of `qa01,qa02,qa03,qa04` (delegating `qa04` to `run-product-gate.mjs`) |
| `runtime-acceptance.test.mjs` | Deterministic harness & fail-closed contract test suite (zero placeholders producing PASS) |

## Deterministic Harness Tests (Runnable Now, Before Shipping Binaries Exist)

```powershell
# Existing Milestone D / QA-04 contract tests (preserved)
node --test tests/e2e/installer-contract.test.mjs

# Integrated QA-01..QA-03 runtime acceptance harness & fail-closed contract tests
node --test tests/e2e/runtime-acceptance.test.mjs
```

## Shared Prerequisites & Safety Invariants (All Cases QA-01 .. QA-03)

1. **Exact Pinned Product Artifacts**:
   - Actual shipping `VelocityDM.exe` (`--app-exe`) with pinned 64-char hex SHA-256 (`--expected-app-sha256` or `--artifact-hashes-file <SHA256SUMS.txt>`).
   - Actual `velocity-nmh.exe` (`--nmh-exe`) with pinned SHA-256 (`--expected-nmh-sha256` or `--artifact-hashes-file`) for QA-02 and QA-03.
   - Actual built WXT MV3 extension at `browser-extension/.output/chrome-mv3/` (built via `pnpm --dir browser-extension build`).
2. **Strict Host & User-Data Isolation**:
   - Run ONLY in a dedicated interactive Windows test context (non-elevated standard user; UI Automation requires an unlocked interactive desktop session).
   - `%LOCALAPPDATA%\org.velocitydm.app\velocitydm.sqlite3` (and `-wal`/`-shm`) MUST be **absent** before starting; if a pre-existing DB exists, every runner exits `2` (`BLOCKED`) without reading or modifying it.
   - Each run uses a unique temporary `WEBVIEW2_USER_DATA_FOLDER` and unique temporary Chromium `--user-data-dir` (personal browser profile paths are refused with `FAIL`).
   - Pre-existing HKCU Native Messaging keys and Windows Security/Defender settings are never modified.
3. **Explicit `VelocityDM-devtools` Paths**:
   - Supply `--devtools-dir "C:\path\to\VelocityDM-devtools"` OR explicit per-case paths:
     - `--qa01-origin-path "C:\path\to\VelocityDM-devtools\qa01-origin-v1\origin.mjs"`
     - `--qa02-origin-path "C:\path\to\VelocityDM-devtools\qa02-origin-v2\origin.py"`
     - `--qa03-manifest-path "C:\path\to\VelocityDM-devtools\qa03-original-media-v1\index.m3u8"`
4. **Parameterizable UI Automation Selectors (English + Vietnamese)**:
   - Default selectors cover EN/VI labels (`Add`/`Thêm`, `Download address (URL)`/`Địa chỉ tải xuống (URL)`, `Check link`/`Kiểm tra liên kết`, `Download now`/`Tải ngay`, `Pause`/`Tạm dừng`, `Resume`/`Tiếp tục`, `1080p MP4`, `MP3`).
   - Override any subset via `--selectors-file "C:\path\to\selectors.json"`. Any missing selector fails (`exitCode: 1`) with a saved UIA tree JSON dump and window screenshot under `<output-dir>\evidence\`.

## QA-01: Multipart Concurrency, Work Stealing, Crash/Restart & GUI Resume

### Prerequisites
- Shipping `VelocityDM.exe` + pinned SHA-256.
- `qa01-origin-v1/origin.mjs` (loopback dynamic 512,000,000 bytes).
- Node.js (v20+) and Python 3 (for read-only SQLite `mode=ro` fallback if `node:sqlite` is unavailable).
- Absent `%LOCALAPPDATA%\org.velocitydm.app\velocitydm.sqlite3` and interactive Windows desktop.

### Command
```powershell
node tests/e2e/run-qa01.mjs `
  --app-exe "C:\path\to\v1.0-release-assets\VelocityDM.exe" `
  --artifact-hashes-file "C:\path\to\gate-output\SHA256SUMS.txt" `
  --devtools-dir "C:\path\to\VelocityDM-devtools" `
  --stop-target-percent 45 `
  --stop-tolerance-percent 10 `
  --output-dir "C:\path\to\qa-output\qa01"
```

## QA-02: Chromium Extension Interception (< 250 ms), Scoped Cookie Handoff & Fail-Open

### Prerequisites
- Shipping `VelocityDM.exe` + `velocity-nmh.exe` + pinned SHA-256 hashes.
- Built WXT MV3 extension (`browser-extension/.output/chrome-mv3`).
- Local per-user NMH registered via the approved installer test (`tests/e2e/verify-product-install.ps1`), OR pass `--installer-exe` on a clean host with no pre-existing `HKCU\...\org.velocitydm.nmh` key (installed cleanly and uninstalled in `finally`).
- Dedicated installed Chromium executable (`--chromium-exe`), Python 3, and `qa02-origin-v2/origin.py`.
- Absent `%LOCALAPPDATA%\org.velocitydm.app\velocitydm.sqlite3` and interactive Windows desktop.

### Command
```powershell
node tests/e2e/run-qa02.mjs `
  --app-exe "C:\path\to\v1.0-release-assets\VelocityDM.exe" `
  --nmh-exe "C:\path\to\v1.0-release-assets\velocity-nmh.exe" `
  --artifact-hashes-file "C:\path\to\gate-output\SHA256SUMS.txt" `
  --chromium-exe "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --browser chrome `
  --devtools-dir "C:\path\to\VelocityDM-devtools" `
  --max-dialog-latency-ms 250 `
  --output-dir "C:\path\to\qa-output\qa02"
```

## QA-03: Extension Video Panel (HLS 1080p MP4 & MP3), FFprobe & Flash/Tone A/V Sync

### Prerequisites
- Shipping `VelocityDM.exe` + `velocity-nmh.exe` + pinned SHA-256 hashes.
- Built WXT MV3 extension (`browser-extension/.output/chrome-mv3`) + approved local NMH registration.
- Dedicated Chromium executable (`--chromium-exe`), `ffmpeg.exe` (`--ffmpeg-exe`), and `ffprobe.exe` (`--ffprobe-exe`).
- `qa03-original-media-v1/index.m3u8` (generated non-DRM 1080p & 720p HLS with synchronized flash and test tone).
- **Optional external extractor verification**: pass BOTH `--authorized-external-url "<url>"` AND `--external-media-authorization-file "<attestation.json>"` (JSON with `authorizedBy`, `mediaOwner`, `url`, `nonDrmConfirmed: true`, `nonProtectedMusicConfirmed: true`). DRM and protected music services are strictly refused (`FAIL`). Add `--require-external-extractor` to require it (exits `2` `BLOCKED` if omitted).

### Command
```powershell
node tests/e2e/run-qa03.mjs `
  --app-exe "C:\path\to\v1.0-release-assets\VelocityDM.exe" `
  --nmh-exe "C:\path\to\v1.0-release-assets\velocity-nmh.exe" `
  --artifact-hashes-file "C:\path\to\gate-output\SHA256SUMS.txt" `
  --chromium-exe "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --browser chrome `
  --devtools-dir "C:\path\to\VelocityDM-devtools" `
  --ffmpeg-exe "C:\path\to\v1.0-release-assets\ffmpeg.exe" `
  --ffprobe-exe "C:\path\to\ffprobe.exe" `
  --max-sync-drift-ms 80 `
  --output-dir "C:\path\to\qa-output\qa03"
```

## Unified Coordinator Entrypoint (QA-01 .. QA-04)

```powershell
node tests/e2e/run-acceptance-suite.mjs `
  --cases "qa01,qa02,qa03,qa04" `
  --artifact-dir "C:\path\to\v1.0-release-assets" `
  --app-exe "C:\path\to\v1.0-release-assets\VelocityDM.exe" `
  --nmh-exe "C:\path\to\v1.0-release-assets\velocity-nmh.exe" `
  --installer-exe "C:\path\to\v1.0-release-assets\VelocityDM-1.0.0-x64-per-user-setup.exe" `
  --artifact-hashes-file "C:\path\to\gate-output\SHA256SUMS.txt" `
  --chromium-exe "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --browser chrome `
  --browsers "chrome,edge,coccoc,brave,firefox" `
  --chromium-ext-ids "<32-char-a-p-id>" `
  --firefox-ext-id "velocitydm@velocitydm.org" `
  --expected-version "1.0.0" `
  --devtools-dir "C:\path\to\VelocityDM-devtools" `
  --ffmpeg-exe "C:\path\to\v1.0-release-assets\ffmpeg.exe" `
  --ffprobe-exe "C:\path\to\ffprobe.exe" `
  --output-dir "C:\path\to\qa-output\suite"
```
