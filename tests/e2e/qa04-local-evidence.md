# VelocityDM QA-04 Evidence Map

Concise evidence map for **SPEC QA-04** (zero Defender malware warnings, `VersionInfo`, `asInvoker`, no UPX, and removal of HKCU native messaging registration on uninstall).

This map separates safe offline PE inspection checks from unrun operator-only lifecycle gates. Do not claim `PASS` from offline artifact checks alone.

## Offline artifact evidence

Safe, read-only offline PE checks for built local binaries (no installs, registry access, Defender scans, signing, real browser/profile access, extra dependencies, or network).

- **Target artifacts**: `VelocityDM.exe`, `velocity-nmh.exe`
- [ ] **Artifact hash (SHA-256)**: Compute and log the exact SHA-256 hash, artifact path, and UTC timestamp for `VelocityDM.exe` and `velocity-nmh.exe` before recording PE observations.
- [ ] **Version resource (`VersionInfo`)**: Inspect the PE `VS_VERSION_INFO` version resource in `VelocityDM.exe` and `velocity-nmh.exe` and log observed fields (e.g., `FileVersion`, `ProductVersion`, `ProductName`, `CompanyName`).
- [ ] **Requested execution level (`asInvoker`)**: Inspect the embedded application manifest in `VelocityDM.exe` and `velocity-nmh.exe` and log the observed `<requestedExecutionLevel level="..." />` value (`asInvoker` expected).
- [ ] **Section enumeration (no UPX)**: Enumerate all PE section names in `VelocityDM.exe` and `velocity-nmh.exe` and log the full section list, checking for absence of `UPX0`, `UPX1`, `UPX2`, or other packer sections.

### Logging artifact hash and result (without claiming PASS)

Record each artifact's SHA-256 hash alongside raw PE observations using neutral, non-final statuses (`OBSERVED`, `MISMATCH`, or `NOT RUN`). Never mark `PASS` here—offline PE checks are necessary evidence only and do not verify QA-04 without the operator-only gates below.

| Artifact | SHA-256 | Version resource (`VersionInfo`) | Requested execution level | Section enumeration (no UPX) | Result (`OBSERVED` / `MISMATCH` / `NOT RUN` — do not mark `PASS`) |
| --- | --- | --- | --- | --- | --- |
| `VelocityDM.exe` | `<sha256>` | `<fields / absent>` | `<asInvoker / other>` | `<section names>` | `NOT RUN` |
| `velocity-nmh.exe` | `<sha256>` | `<fields / absent>` | `<asInvoker / other>` | `<section names>` | `NOT RUN` |

## Operator-only lifecycle evidence

All four operator-dependent findings below are **not verified** and remain unrun until executed manually by an operator on a target Windows environment:

- [ ] **Zero Windows Defender malware warnings** — **Not verified**: Unrun Defender scan gate on `VelocityDM.exe`, `velocity-nmh.exe`, and installer outputs; requires operator-side Windows Defender scan confirming zero malware warnings.
- [ ] **Installer install/uninstall lifecycle** — **Not verified**: Unrun installer gate; requires operator-side install and uninstall execution confirming clean deployment and removal without leftover binaries.
- [ ] **Removal of HKCU native messaging registration on uninstall** — **Not verified**: Unrun registry lifecycle gate; requires operator-side verification that HKCU native messaging host registration is written on install and cleanly removed on uninstall.
- [ ] **Signing and real browser/profile lifecycle** — **Not verified**: Unrun signing and real browser/profile gate; no Authenticode signing check, real browser/profile native messaging verification, dependency setup, or network check was performed.
