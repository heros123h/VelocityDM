# VelocityDM QA-02 Passive Extension Popup Manual Checklist (Chromium on `.14`)

- **Scope:** Passive MV3 preview prereq (`browser-extension/.output/chrome-mv3`)
- **Execution Status:** `NOT RUN` (document only — no browser run performed)
- **Browser Matrix (`.14`):**
  - **Chrome (Chromium MV3):** Confirmed present — **In scope**
  - **Microsoft Edge (Chromium MV3):** Confirmed present — **In scope**
  - **Firefox:** Not confirmed on `.14` — **Out of scope / Deferred** (no `firefox` run in this checklist)
- **Reference Sources:**
  - `browser-extension/entrypoints/popup/main.ts`
  - `browser-extension/entrypoints/popup/index.html`
  - `browser-extension/utils/settings.ts` (`OPT_IN_STORAGE_KEY = 'velocitydm.optIn'`)
  - `installer/verify-passive-extension.mjs`

---

## 1. Isolation & Safety Rules (Mandatory)

1. **Never touch any primary browser profile** (no settings, extensions, bookmarks, sync, or downloads on default profiles).
2. **Disposable profile only:** Launch Chrome or Edge with an empty temporary `--user-data-dir` (e.g., `%TEMP%\vdm-qa02-chrome` or `%TEMP%\vdm-qa02-edge`) and `--no-first-run` (no account sign-in).
3. **No host/system changes:** No Windows Registry edits, no enterprise policies, no native messaging host installation, and no VelocityDM desktop app launch.
4. **Offline & synthetic only:** No external network requests, no real URLs, and no real media files. Use only a local synthetic text payload (`data:` / `blob:` download).
5. **Cleanup after run:** Close the disposable browser instance and delete the temporary `--user-data-dir` directory.

---

## 2. Pre-Flight Prereqs

| ID | Check | Command / Action | Expected | Actual | Status |
| --- | --- | --- | --- | --- | --- |
| PRE-01 | Verify prebuilt passive MV3 manifest | `node installer/verify-passive-extension.mjs browser-extension/.output/chrome-mv3/manifest.json` | Exit code `0`; stdout `OK: browser-extension/.output/chrome-mv3/manifest.json` (MV3, `permissions: ["storage"]` only, `action.default_popup: "popup.html"`, zero forbidden keys). | _Pending_ | `NOT RUN` |
| PRE-02 | Launch isolated disposable Chromium profile | Start Chrome or Edge with `--user-data-dir="%TEMP%\vdm-qa02-<browser>" --no-first-run` (do not sign in). | Fresh profile opens with zero existing extensions and no primary profile data visible. | _Pending_ | `NOT RUN` |
| PRE-03 | Load unpacked prebuilt extension | Open `chrome://extensions` (or `edge://extensions`) -> enable **Developer mode** -> **Load unpacked** -> select `browser-extension/.output/chrome-mv3`. Pin **VelocityDM** to toolbar. | Extension loads as `VelocityDM` (`0.1.0`) with zero manifest/runtime errors and only storage permission shown; toolbar icon visible. | _Pending_ | `NOT RUN` |

---

## 3. Run Metadata (Fill During Execution)

- **Host:** `.14`
- **Tester / Date:** _Pending_
- **Browser & Version:** _Pending (Chrome / Edge)_
- **Disposable Profile Path:** _Pending_
- **Extension Build Path:** `browser-extension/.output/chrome-mv3`

---

## 4. Executable Test Cases

### QA02-01 — Default-Off Initial State
- **Status:** `NOT RUN`
- **Steps:**
  1. In the fresh disposable profile (never toggled before), click the pinned **VelocityDM** toolbar icon to open the popup.
  2. Wait for `Loading saved preference…` to settle.
- **Expected:**
  - Heading displays `Not connected`.
  - Detail displays `No connection to VelocityDM and no active download interception exists. Browser downloads are unaffected.`
  - Checkbox `Opt in to VelocityDM download handoff` is **unchecked** and **enabled**.
  - Status text displays `Saved locally: Off. No connection or active interception exists.`
  - No console/extension errors on `chrome://extensions` / `edge://extensions`.
- **Actual:** _Pending_

### QA02-02 — Basic Browser Keyboard Open, Navigation & Dismiss
- **Status:** `NOT RUN`
- **Steps:**
  1. Ensure the popup is closed and focus is on the browser page/address bar.
  2. Move keyboard focus to the browser toolbar (Chrome/Edge: `Alt+Shift+T` or `F10` / `Shift+F6`), use `Arrow` keys to highlight the **VelocityDM** extension action button, and press `Enter` (or `Space`) to open the popup.
  3. Inside the popup, press `Tab` to move focus across the opt-in checkbox and the `Close` button; verify visible focus outline on each control.
  4. Press `Escape` to dismiss the popup.
  5. Reopen the popup via keyboard (Step 2), `Tab` to the `Close` button, and press `Enter` (or `Space`) to dismiss.
- **Expected:**
  - Popup opens via keyboard activation of the toolbar action button.
  - `Tab` reaches both the opt-in checkbox and `Close` button with visible focus indicators.
  - `Escape` closes the popup cleanly (`keydown` -> `window.close()`).
  - Activating `Close` via `Enter`/`Space` closes the popup cleanly.
- **Actual:** _Pending_

### QA02-03 — Save Confirmed (`On` and `Off`) Persists Across Close/Reopen
- **Status:** `NOT RUN`
- **Steps:**
  1. Open the popup (starting from `Off`).
  2. Toggle `Opt in to VelocityDM download handoff` **On** (click or `Space`).
  3. Wait until the status line updates to `Saved locally: On. No connection or active interception exists.`
  4. Close the popup (`Escape` or `Close`), then reopen it.
  5. Record observed state.
  6. Toggle `Opt in to VelocityDM download handoff` **Off**.
  7. Wait until the status line updates to `Saved locally: Off. No connection or active interception exists.`
  8. Close the popup, then reopen it, and record observed state.
- **Expected:**
  - After Step 3 & Step 4 reopen: checkbox remains **checked** and status displays `Saved locally: On. No connection or active interception exists.`
  - After Step 7 & Step 8 reopen: checkbox remains **unchecked** and status displays `Saved locally: Off. No connection or active interception exists.`
  - Status card remains `Not connected` throughout; no fail-closed error message appears.
- **Actual:** _Pending_

### QA02-04 — Immediate Close While Saving (`UNSPECIFIED / UNVERIFIED`)
- **Status:** `NOT RUN` (**Classification: UNSPECIFIED / UNVERIFIED**)
- **Background:** In `browser-extension/entrypoints/popup/main.ts`, the `change` handler starts `void flushWrites()` asynchronously (`browser.storage.local.set`) without a synchronous unload guard. Closing the popup immediately before the `Saved locally: ...` status updates has **unspecified and unverified** persistence behavior.
- **Steps:**
  1. Open the popup with a known starting state (note whether `Off` or `On`).
  2. Toggle the checkbox (`Space` or click) and **immediately** press `Escape` (or click `Close`) before visually confirming the `Saved locally: ...` update.
  3. Reopen the popup and inspect the checkbox state, status message, and extension error log.
- **Expected (Informational / Non-Contractual):**
  - Persistence of the toggled value is **unspecified / unverified** (reopened state may reflect either the prior value or the new value depending on storage flush timing).
  - Popup must reopen cleanly without crashing, corruption, or unexpected fail-closed lock (`Local storage unavailable...` / `Could not save preference locally...`).
- **Actual (Record Observed State Only):** _Pending_

### QA02-05 — Browser Remains in Control on Synthetic Local Download (Opt-In `Off` & `On`)
- **Status:** `NOT RUN`
- **Steps:**
  1. With no network access needed, create a tiny local test HTML file inside the disposable temp folder (e.g., `%TEMP%\vdm-qa02-download.html`) containing only:
     ```html
     <!doctype html>
     <a id="dl" download="qa02-synthetic.txt" href="data:text/plain;charset=utf-8,VelocityDM%20QA-02%20synthetic%20local%20download">Download synthetic file</a>
     ```
  2. Open that local file in the disposable Chromium profile.
  3. **Pass A (Opt-In `Off`):** Confirm popup shows `Saved locally: Off...`, close popup, click **Download synthetic file**.
  4. **Pass B (Opt-In `On`):** Open popup, toggle opt-in **On**, wait for `Saved locally: On. No connection or active interception exists.`, close popup, click **Download synthetic file** again.
  5. Inspect the browser's Downloads view (`Ctrl+J`) and the downloaded file contents.
- **Expected:**
  - In **both** Pass A (`Off`) and Pass B (`On`), the browser handles the download natively via its own download UI and saves `qa02-synthetic.txt` (and `qa02-synthetic (1).txt`) containing `VelocityDM QA-02 synthetic local download`.
  - No download interception, no redirect/cancellation, no VelocityDM handoff prompt, and no desktop app launch occur.
  - Zero extension errors appear on `chrome://extensions` / `edge://extensions`.
- **Actual:** _Pending_

---

## 5. Summary & Evidence Log

| Case ID | Scenario | Browser(s) | Result | Evidence Notes (Expected vs Actual) |
| --- | --- | --- | --- | --- |
| PRE-01 | Passive MV3 manifest verification | N/A (Node CLI) | `NOT RUN` | _Pending_ |
| PRE-02 | Disposable Chromium profile isolation | Chrome / Edge | `NOT RUN` | _Pending_ |
| PRE-03 | Unpacked extension load (`chrome-mv3`) | Chrome / Edge | `NOT RUN` | _Pending_ |
| QA02-01 | Default-off initial popup state | Chrome / Edge | `NOT RUN` | _Pending_ |
| QA02-02 | Basic browser keyboard open & dismiss | Chrome / Edge | `NOT RUN` | _Pending_ |
| QA02-03 | Save confirmed then close/reopen (`On`/`Off`) | Chrome / Edge | `NOT RUN` | _Pending_ |
| QA02-04 | Immediate close while saving (**UNSPECIFIED / UNVERIFIED**) | Chrome / Edge | `NOT RUN` | _Pending_ |
| QA02-05 | Browser remains in control on synthetic local download (`Off` & `On`) | Chrome / Edge | `NOT RUN` | _Pending_ |

---

## 6. Post-Run Teardown

| Check | Action | Expected | Actual | Status |
| --- | --- | --- | --- | --- |
| POST-01 | Close disposable browser and delete `%TEMP%\vdm-qa02-<browser>` and `%TEMP%\vdm-qa02-download.html` | Disposable profile and synthetic file removed; primary Chrome/Edge profiles untouched. | _Pending_ | `NOT RUN` |
