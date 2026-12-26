/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — QA-02 Runner.
 *
 * Tests real Chromium + actual built WXT MV3 extension + local NMH installed
 * via approved per-user installer + shipping VelocityDM.exe against
 * `VelocityDM-devtools/qa02-origin-v2/origin.py` (cookie-gated loopback ZIP):
 *  1. Verifies pinned VelocityDM.exe & velocity-nmh.exe SHA-256 hashes + PE
 *     hygiene, built WXT MV3 extension, absent/isolated app DB, isolated
 *     temporary browser profile (NEVER personal profiles), and NMH HKCU setup
 *     (refusing to overwrite pre-existing/foreign registry entries).
 *  2. Launches isolated Chromium with actual built WXT MV3 extension and opts
 *     in through the real extension popup (`popup.html`).
 *  3. Starts pre-armed Windows UIA visible Add dialog watcher, clicks the ZIP
 *     link on the synthetic-cookie origin page, and certifies browser-click to
 *     real visible VelocityDM Add dialog latency < 250 ms.
 *  4. Independently verifies filename & file size in the real Add dialog,
 *     verifies browser download cancellation ONLY on matching accepted desktop
 *     app, confirms cookie-gated desktop download via `authorized`/`closed`
 *     origin NDJSON (with zero cookie leakage) + exact SHA-256/size.
 *  5. Stops exact VelocityDM.exe PID and proves disconnected-host fail-open:
 *     clicking the ZIP link again with opt-in enabled completes natively in
 *     Chromium with matching SHA-256/size and zero Add dialog.
 *
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BROWSER_REGISTRY_TARGETS } from '../../installer/nmh-manifest.mjs';
import {
  assertIsolatedProfileDir,
  checkAppDbAbsentBeforeStart,
  computeFileSha256Streaming,
  computeFileSha256Sync,
  DEFAULT_REPO_ROOT,
  evaluateAcceptanceVerdict,
  EXIT_FAIL,
  getDefaultAppDbPath,
  isValidSha256Hex,
  loadSelectors,
  matchesDisplayedSizeText,
  normalizeComparablePath,
  readSqliteEvidenceReadOnly,
  redactSensitiveEvidence,
  resolveDevtoolsAssetPath,
  verifyBuiltWxtChromiumExtension,
  verifyPinnedProductBinary,
  writeJsonReport,
} from './acceptance-common.mjs';
import {
  clickVisibleLinkWithTrustedMouse,
  inspectAndOptInExtensionPopup,
  launchIsolatedChromium,
  queryBrowserDownloadsViaExtension,
} from './cdp-browser.mjs';
import {
  analyzeQa02OriginEvents,
  evaluateQa02DialogLatency,
  evaluateQa02HandoffAndFailOpen,
  parseNdjsonLine,
  QA02_MAX_DIALOG_LATENCY_MS,
} from './origin-evidence.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UIA_DRIVER_PS1 = path.join(__dirname, 'win-uia-driver.ps1');

export const QA02_OWNED_INSTALL_DIR_NAME_RE = /^VelocityDM-QA02-\d+(?:-[a-z0-9]+)*$/i;
export const QA02_SIBLING_BACKUP_PREFIX = 'VelocityDM.exe.qa02-failopen-unavailable-';
export const QA02_SIBLING_BACKUP_SUFFIX = '.bak';
export const QA02_INSTALL_RECEIPT_FILENAME = 'qa02-install-receipt.json';
const QA02_RUN_ID_RE = /^[a-z0-9_-]{4,64}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const PS_REPARSE_PROBE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$rawPaths = ConvertFrom-Json -InputObject $env:VDM_CHECK_PATHS_JSON',
  '$results = @()',
  'foreach ($p in $rawPaths) {',
  '  $exists = $false; $isReparse = $false; $attrText = $null; $errMsg = $null',
  '  try { $attr = [System.IO.File]::GetAttributes([string]$p); $exists = $true; $attrText = $attr.ToString(); $isReparse = (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) } catch [System.IO.FileNotFoundException] { $exists = $false } catch [System.IO.DirectoryNotFoundException] { $exists = $false } catch { $errMsg = $_.Exception.Message }',
  '  $results += [pscustomobject]@{ path = [string]$p; exists = $exists; isReparsePoint = $isReparse; attributes = $attrText; error = $errMsg }',
  '}',
  'ConvertTo-Json -InputObject @($results) -Compress -Depth 4',
].join('\n');

const PS_MATCHING_PROCESS_PROBE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$targets = ConvertFrom-Json -InputObject $env:VDM_TARGET_EXE_PATHS_JSON',
  '$targetPids = ConvertFrom-Json -InputObject $env:VDM_TARGET_PIDS_JSON',
  '$pathSet = @{}',
  'foreach ($t in $targets) { if (-not [string]::IsNullOrWhiteSpace([string]$t)) { $pathSet[[System.IO.Path]::GetFullPath([string]$t)] = $true } }',
  '$pidSet = @{}',
  'foreach ($tp in $targetPids) { if ($null -ne $tp) { $pidSet[[int]$tp] = $true } }',
  '$procs = @(Get-CimInstance Win32_Process -ErrorAction Stop)',
  '$foundProcs = @()',
  'foreach ($p in $procs) {',
  '  $procId = [int]$p.ProcessId',
  '  $exe = [string]$p.ExecutablePath',
  '  $matchedByPid = $pidSet.ContainsKey($procId)',
  '  $matchedByPath = $false',
  '  $fullExe = $null',
  '  if (-not [string]::IsNullOrWhiteSpace($exe)) { try { $fullExe = [System.IO.Path]::GetFullPath($exe); if ($pathSet.ContainsKey($fullExe)) { $matchedByPath = $true } } catch {} }',
  "  if ($matchedByPid -or $matchedByPath) { $reason = if ($matchedByPid -and $matchedByPath) { 'pid_and_executable_path' } elseif ($matchedByPid) { 'exact_pid' } else { 'executable_path' }; $foundProcs += [pscustomobject]@{ pid = $procId; name = [string]$p.Name; executablePath = $fullExe; matchReason = $reason } }",
  '}',
  'ConvertTo-Json -InputObject ([ordered]@{ ok = $true; matches = @($foundProcs) }) -Compress -Depth 4',
].join('\n');

const PS_NON_OVERWRITING_MOVE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$src = [string]$env:VDM_RENAME_SRC',
  '$dst = [string]$env:VDM_RENAME_DST',
  "if ([string]::IsNullOrWhiteSpace($src) -or [string]::IsNullOrWhiteSpace($dst)) { throw 'Missing source or destination path.' }",
  "if ([System.IO.File]::Exists($dst) -or [System.IO.Directory]::Exists($dst)) { throw 'Destination path already exists; refusing to overwrite.' }",
  '[System.IO.File]::Move($src, $dst)',
  'ConvertTo-Json -InputObject ([ordered]@{ ok = $true }) -Compress',
].join('\n');

function runReadOnlyPowerShellJson(script, extraEnv = {}, timeoutMs = 15_000) {
  const stdout = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      windowsHide: true,
      env: {
        ...process.env,
        ...extraEnv,
      },
    },
  );
  const cleaned = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  return JSON.parse(cleaned);
}

/**
 * Computes the deterministic reversible backup path for the pinned sibling
 * VelocityDM.exe inside the exact QA-owned installation directory.
 */
export function buildQa02BackupExePath(canonicalInstallDir, runId) {
  if (typeof canonicalInstallDir !== 'string' || canonicalInstallDir.trim().length === 0) {
    throw new Error('canonicalInstallDir is required to build QA-02 backup path.');
  }
  if (typeof runId !== 'string' || !QA02_RUN_ID_RE.test(runId.trim())) {
    throw new Error(`Invalid QA-02 runId "${String(runId ?? '')}".`);
  }
  const cleanDir = path.resolve(canonicalInstallDir.trim());
  const backupName = `${QA02_SIBLING_BACKUP_PREFIX}${runId.trim()}${QA02_SIBLING_BACKUP_SUFFIX}`;
  return path.join(cleanDir, backupName);
}

/**
 * Inspects a list of filesystem paths for symlinks, junctions, canonical
 * mismatches, and (on Windows) NTFS FileAttributes.ReparsePoint flags.
 * Fail-closed: any probe error or reparse detection returns `ok: false`.
 */
export function inspectPathsForReparsePoints(
  pathsToCheck = [],
  { platform = process.platform, windowsProbeFn = undefined } = {},
) {
  const normalizedPaths = (Array.isArray(pathsToCheck) ? pathsToCheck : [])
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => path.resolve(p.trim()));
  const uniquePaths = [];
  const seen = new Set();
  for (const p of normalizedPaths) {
    const key = normalizeComparablePath(p) ?? p;
    if (!seen.has(key)) {
      seen.add(key);
      uniquePaths.push(p);
    }
  }

  const entries = [];
  const reparsePaths = [];
  const canonicalMismatchPaths = [];
  const errors = [];

  if (uniquePaths.length === 0) {
    return { ok: true, entries, reparsePaths, canonicalMismatchPaths, errors };
  }

  let winProbeMap = null;
  if (typeof windowsProbeFn === 'function' || platform === 'win32') {
    try {
      const rawProbe =
        typeof windowsProbeFn === 'function'
          ? windowsProbeFn(uniquePaths)
          : runReadOnlyPowerShellJson(PS_REPARSE_PROBE_SCRIPT, {
              VDM_CHECK_PATHS_JSON: JSON.stringify(uniquePaths),
            });
      const list = Array.isArray(rawProbe) ? rawProbe : rawProbe ? [rawProbe] : [];
      winProbeMap = new Map();
      for (const item of list) {
        if (item && typeof item.path === 'string') {
          const key = normalizeComparablePath(item.path) ?? item.path;
          winProbeMap.set(key, item);
        }
      }
    } catch (err) {
      errors.push(`Windows reparse-point attribute probe failed: ${err.message}`);
      return {
        ok: false,
        entries,
        reparsePaths,
        canonicalMismatchPaths,
        errors,
      };
    }
  }

  for (const targetPath of uniquePaths) {
    const key = normalizeComparablePath(targetPath) ?? targetPath;
    let lstat = null;
    let lstatError = null;
    try {
      lstat = fs.lstatSync(targetPath, { throwIfNoEntry: false }) ?? null;
    } catch (err) {
      lstatError = err.message;
    }

    const winInfo = winProbeMap ? winProbeMap.get(key) ?? null : null;
    if (winProbeMap && !winInfo) {
      errors.push(`Windows reparse-point probe omitted path: ${targetPath}`);
    }
    if (winInfo?.error) {
      errors.push(`Windows attribute probe error for "${targetPath}": ${winInfo.error}`);
    }
    if (lstatError) {
      errors.push(`lstat error for "${targetPath}": ${lstatError}`);
    }

    const exists = Boolean(lstat !== null || winInfo?.exists === true);
    const isSymbolicLink = Boolean(lstat?.isSymbolicLink?.());
    const isFile = Boolean(lstat?.isFile?.());
    const isDirectory = Boolean(lstat?.isDirectory?.());
    let canonicalPath = null;
    let canonicalMatches = null;
    if (lstat && !isSymbolicLink) {
      try {
        canonicalPath = fs.realpathSync.native(targetPath);
        canonicalMatches =
          normalizeComparablePath(canonicalPath) === normalizeComparablePath(targetPath);
        if (!canonicalMatches) {
          canonicalMismatchPaths.push(targetPath);
        }
      } catch (err) {
        errors.push(`realpathSync.native failed for "${targetPath}": ${err.message}`);
        canonicalMatches = false;
      }
    }

    const isReparsePoint = Boolean(isSymbolicLink || winInfo?.isReparsePoint === true);
    if (isReparsePoint) {
      reparsePaths.push(targetPath);
    }

    entries.push({
      path: targetPath,
      exists,
      isFile,
      isDirectory,
      isSymbolicLink,
      isReparsePoint,
      canonicalPath,
      canonicalMatches,
      attributes: typeof winInfo?.attributes === 'string' ? winInfo.attributes : null,
      error: lstatError ?? winInfo?.error ?? null,
    });
  }

  return {
    ok:
      errors.length === 0 &&
      reparsePaths.length === 0 &&
      canonicalMismatchPaths.length === 0,
    entries,
    reparsePaths,
    canonicalMismatchPaths,
    errors,
  };
}

/**
 * Strictly read-only check for any running process matching the exact QA-owned
 * executable path(s) or exact PID(s). Fail-closed if process enumeration fails.
 */
export function findMatchingRunningProcesses({
  targetExePaths = [],
  targetPids = [],
  platform = process.platform,
  isPidAliveFn = isExactPidAlive,
  processProbeFn = undefined,
} = {}) {
  const cleanExePaths = (Array.isArray(targetExePaths) ? targetExePaths : [])
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => path.resolve(p.trim()));
  const cleanPids = (Array.isArray(targetPids) ? targetPids : []).filter(
    (pid) => Number.isInteger(pid) && pid > 0,
  );

  const matches = [];
  const seenKeys = new Set();
  const addMatch = (m) => {
    const key = `${m.pid ?? 'none'}|${normalizeComparablePath(m.executablePath ?? '') ?? ''}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      matches.push(m);
    }
  };

  for (const pid of cleanPids) {
    if (isPidAliveFn(pid)) {
      addMatch({
        pid,
        name: null,
        executablePath: null,
        matchReason: 'exact_pid_alive',
      });
    }
  }

  if (typeof processProbeFn === 'function' || platform === 'win32') {
    try {
      const probeResult =
        typeof processProbeFn === 'function'
          ? processProbeFn({ targetExePaths: cleanExePaths, targetPids: cleanPids })
          : runReadOnlyPowerShellJson(PS_MATCHING_PROCESS_PROBE_SCRIPT, {
              VDM_TARGET_EXE_PATHS_JSON: JSON.stringify(cleanExePaths),
              VDM_TARGET_PIDS_JSON: JSON.stringify(cleanPids),
            });
      if (!probeResult || probeResult.ok !== true) {
        return {
          ok: false,
          matches,
          error: probeResult?.error ?? 'Process probe returned non-ok status.',
        };
      }
      const rawMatches = Array.isArray(probeResult.matches)
        ? probeResult.matches
        : probeResult.matches
          ? [probeResult.matches]
          : [];
      for (const m of rawMatches) {
        if (!m || typeof m !== 'object') continue;
        addMatch({
          pid: Number.isInteger(m.pid) ? m.pid : null,
          name: typeof m.name === 'string' ? m.name : null,
          executablePath: typeof m.executablePath === 'string' ? m.executablePath : null,
          matchReason: typeof m.matchReason === 'string' ? m.matchReason : 'executable_path',
        });
      }
    } catch (err) {
      return {
        ok: false,
        matches,
        error: `Running-process inspection failed: ${err.message}`,
      };
    }
  }

  return {
    ok: true,
    matches,
    error: null,
  };
}

/**
 * Performs a reversible, strictly non-overwriting file rename.
 * Fails closed with EEXIST if the destination already exists (never overwrites).
 */
export function nonOverwritingRenameFile(
  sourcePath,
  destinationPath,
  { platform = process.platform, renameFn = undefined } = {},
) {
  if (typeof sourcePath !== 'string' || sourcePath.trim().length === 0) {
    throw new Error('nonOverwritingRenameFile requires a non-empty sourcePath.');
  }
  if (typeof destinationPath !== 'string' || destinationPath.trim().length === 0) {
    throw new Error('nonOverwritingRenameFile requires a non-empty destinationPath.');
  }
  const src = path.resolve(sourcePath.trim());
  const dst = path.resolve(destinationPath.trim());
  if (normalizeComparablePath(src) === normalizeComparablePath(dst)) {
    throw new Error(`Refusing no-op rename where source equals destination: ${src}`);
  }

  const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!srcStat || !srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new Error(`Source file is absent or not a regular non-symlink file: ${src}`);
  }

  const dstStat = fs.lstatSync(dst, { throwIfNoEntry: false });
  if (dstStat) {
    const err = new Error(`Refusing to overwrite existing destination path: ${dst}`);
    err.code = 'EEXIST';
    throw err;
  }

  if (typeof renameFn === 'function') {
    renameFn(src, dst);
  } else if (platform === 'win32') {
    const res = runReadOnlyPowerShellJson(PS_NON_OVERWRITING_MOVE_SCRIPT, {
      VDM_RENAME_SRC: src,
      VDM_RENAME_DST: dst,
    });
    if (!res || res.ok !== true) {
      throw new Error(`Windows non-overwriting File.Move failed for "${src}" -> "${dst}".`);
    }
  } else {
    fs.linkSync(src, dst);
    try {
      fs.unlinkSync(src);
    } catch (unlinkErr) {
      try {
        fs.unlinkSync(dst);
      } catch {
        // ignore rollback error
      }
      throw unlinkErr;
    }
  }

  const srcAfter = fs.lstatSync(src, { throwIfNoEntry: false });
  const dstAfter = fs.lstatSync(dst, { throwIfNoEntry: false });
  if (srcAfter) {
    throw new Error(`Source path still exists after non-overwriting rename: ${src}`);
  }
  if (!dstAfter || !dstAfter.isFile() || dstAfter.isSymbolicLink()) {
    throw new Error(`Destination regular file missing after non-overwriting rename: ${dst}`);
  }
}

function isValidQa02InstallPathShape(rawDir) {
  if (
    typeof rawDir !== 'string' ||
    rawDir.trim().length === 0 ||
    CONTROL_CHAR_RE.test(rawDir) ||
    rawDir.includes('"')
  ) {
    return false;
  }
  const trimmed = rawDir.trim();
  if (!path.isAbsolute(trimmed)) {
    return false;
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return false;
  }
  return true;
}

/**
 * Verifies a freshly created exact QA-owned installation and persists a
 * non-sensitive install receipt under the QA run output directory (never
 * inside the installed directory itself, so uninstall can clean `$INSTDIR`).
 */
export function createAndVerifyQa02InstallReceipt({
  runId,
  receiptPath,
  installerExePath,
  expectedInstallBaseDir,
  installDir,
  existedBeforeInstall,
  browserId,
  extensionId,
  expectedAppSha256,
  expectedNmhSha256,
  hkcuReg,
  platform = process.platform,
  reparseProbeFn = undefined,
} = {}) {
  const failures = [];

  if (typeof runId !== 'string' || !QA02_RUN_ID_RE.test(runId.trim())) {
    failures.push(`Invalid QA-02 runId "${String(runId ?? '')}".`);
  }
  if (existedBeforeInstall !== false) {
    failures.push('Refusing to issue QA-02 install receipt: target install directory already existed before install.');
  }
  if (!isValidQa02InstallPathShape(expectedInstallBaseDir)) {
    failures.push(`Invalid expectedInstallBaseDir for QA-02 install receipt: "${String(expectedInstallBaseDir ?? '')}".`);
  }
  if (!isValidQa02InstallPathShape(installDir)) {
    failures.push(`Invalid installDir for QA-02 install receipt: "${String(installDir ?? '')}".`);
  }
  if (!isValidSha256Hex(expectedAppSha256)) {
    failures.push('Missing or malformed expectedAppSha256 for QA-02 install receipt.');
  }
  if (!isValidSha256Hex(expectedNmhSha256)) {
    failures.push('Missing or malformed expectedNmhSha256 for QA-02 install receipt.');
  }
  const targetBrowser = BROWSER_REGISTRY_TARGETS[browserId];
  if (!targetBrowser) {
    failures.push(`Unsupported browserId "${String(browserId ?? '')}" for QA-02 install receipt.`);
  }
  if (typeof extensionId !== 'string' || !/^[a-p]{32}$/.test(extensionId)) {
    failures.push(`Invalid Chromium extensionId "${String(extensionId ?? '')}" for QA-02 install receipt.`);
  }
  if (failures.length > 0) {
    return { ok: false, receipt: null, failures };
  }

  const resolvedBaseDir = path.resolve(expectedInstallBaseDir.trim());
  const resolvedInstallDir = path.resolve(installDir.trim());
  const dirName = path.basename(resolvedInstallDir);
  if (!QA02_OWNED_INSTALL_DIR_NAME_RE.test(dirName)) {
    failures.push(`QA-02 install directory basename "${dirName}" does not match required VelocityDM-QA02-* pattern.`);
  }
  if (
    normalizeComparablePath(path.dirname(resolvedInstallDir)) !==
    normalizeComparablePath(resolvedBaseDir)
  ) {
    failures.push(
      `QA-02 install directory "${resolvedInstallDir}" is not a direct child of expected QA base directory "${resolvedBaseDir}".`,
    );
  }

  const siblingAppExePath = path.join(resolvedInstallDir, 'VelocityDM.exe');
  const nmhExePath = path.join(resolvedInstallDir, 'velocity-nmh.exe');
  const uninstallerExePath = path.join(resolvedInstallDir, 'uninstall.exe');
  const nmhSubdir = path.join(resolvedInstallDir, 'nmh');
  const expectedManifestPath = path.join(nmhSubdir, targetBrowser.manifestFileName);

  const reparseCheck = inspectPathsForReparsePoints(
    [
      resolvedBaseDir,
      resolvedInstallDir,
      siblingAppExePath,
      nmhExePath,
      uninstallerExePath,
      nmhSubdir,
      expectedManifestPath,
    ],
    { platform, windowsProbeFn: reparseProbeFn },
  );
  if (!reparseCheck.ok) {
    if (reparseCheck.reparsePaths.length > 0) {
      failures.push(`Reparse point detected in fresh QA-02 installation: ${reparseCheck.reparsePaths.join(', ')}`);
    }
    if (reparseCheck.canonicalMismatchPaths.length > 0) {
      failures.push(
        `Non-canonical path detected in fresh QA-02 installation: ${reparseCheck.canonicalMismatchPaths.join(', ')}`,
      );
    }
    failures.push(...reparseCheck.errors);
  }

  const entryByPath = new Map(
    reparseCheck.entries.map((e) => [normalizeComparablePath(e.path), e]),
  );
  const baseEntry = entryByPath.get(normalizeComparablePath(resolvedBaseDir));
  const installEntry = entryByPath.get(normalizeComparablePath(resolvedInstallDir));
  const appEntry = entryByPath.get(normalizeComparablePath(siblingAppExePath));
  const nmhEntry = entryByPath.get(normalizeComparablePath(nmhExePath));
  const uninstEntry = entryByPath.get(normalizeComparablePath(uninstallerExePath));
  const manifestEntry = entryByPath.get(normalizeComparablePath(expectedManifestPath));

  if (!baseEntry?.isDirectory) {
    failures.push(`Expected QA-02 install base directory does not exist as a directory: ${resolvedBaseDir}`);
  }
  if (!installEntry?.isDirectory) {
    failures.push(`Fresh QA-02 install directory does not exist as a directory: ${resolvedInstallDir}`);
  }
  if (!appEntry?.isFile) {
    failures.push(`Installed sibling VelocityDM.exe is missing: ${siblingAppExePath}`);
  }
  if (!nmhEntry?.isFile) {
    failures.push(`Installed velocity-nmh.exe is missing: ${nmhExePath}`);
  }
  if (!uninstEntry?.isFile) {
    failures.push(`Installed uninstall.exe is missing: ${uninstallerExePath}`);
  }
  if (!manifestEntry?.isFile) {
    failures.push(`Installed NMH manifest is missing: ${expectedManifestPath}`);
  }

  let installedAppSha256 = null;
  if (appEntry?.isFile && !appEntry.isReparsePoint) {
    installedAppSha256 = computeFileSha256Sync(siblingAppExePath).sha256.toLowerCase();
    if (installedAppSha256 !== expectedAppSha256.trim().toLowerCase()) {
      failures.push(
        `Installed sibling VelocityDM.exe SHA-256 mismatch: expected ${expectedAppSha256.trim().toLowerCase()}, got ${installedAppSha256}.`,
      );
    }
  }

  let installedNmhSha256 = null;
  if (nmhEntry?.isFile && !nmhEntry.isReparsePoint) {
    installedNmhSha256 = computeFileSha256Sync(nmhExePath).sha256.toLowerCase();
    if (installedNmhSha256 !== expectedNmhSha256.trim().toLowerCase()) {
      failures.push(
        `Installed velocity-nmh.exe SHA-256 mismatch: expected ${expectedNmhSha256.trim().toLowerCase()}, got ${installedNmhSha256}.`,
      );
    }
  }

  if (!hkcuReg || hkcuReg.exists !== true || typeof hkcuReg.manifestPath !== 'string') {
    failures.push(`HKCU NMH registration (${targetBrowser.hkcuKey}) was not present after fresh QA-02 install.`);
  } else if (
    normalizeComparablePath(hkcuReg.manifestPath) !==
    normalizeComparablePath(expectedManifestPath)
  ) {
    failures.push(
      `HKCU NMH registration points to "${hkcuReg.manifestPath}", expected fresh QA-02 manifest "${expectedManifestPath}".`,
    );
  } else {
    const manifestCheck = verifyInstalledNmhManifest({
      manifestPath: expectedManifestPath,
      expectedNmhExePath: nmhExePath,
      extensionId,
    });
    if (!manifestCheck.ok) {
      failures.push(...manifestCheck.failures);
    }
  }

  if (failures.length > 0) {
    return { ok: false, receipt: null, failures };
  }

  const canonicalBaseDir = baseEntry.canonicalPath ?? resolvedBaseDir;
  const canonicalInstallDir = installEntry.canonicalPath ?? resolvedInstallDir;
  const canonicalSiblingAppExePath = appEntry.canonicalPath ?? siblingAppExePath;
  const canonicalNmhExePath = nmhEntry.canonicalPath ?? nmhExePath;
  const canonicalUninstallerExePath = uninstEntry.canonicalPath ?? uninstallerExePath;
  const canonicalManifestPath = manifestEntry.canonicalPath ?? expectedManifestPath;
  const resolvedReceiptPath =
    typeof receiptPath === 'string' && receiptPath.trim().length > 0
      ? path.resolve(receiptPath.trim())
      : null;

  let canonicalReceiptPath = null;
  if (resolvedReceiptPath) {
    fs.mkdirSync(path.dirname(resolvedReceiptPath), { recursive: true });
    const canonicalReceiptDir = fs.realpathSync.native(path.dirname(resolvedReceiptPath));
    canonicalReceiptPath = path.join(canonicalReceiptDir, path.basename(resolvedReceiptPath));
    if (isPathInsideDir(canonicalReceiptPath, canonicalInstallDir)) {
      failures.push(
        `QA-02 install receipt path must reside outside the installed directory so uninstall can cleanly remove it: ${canonicalReceiptPath}`,
      );
      return { ok: false, receipt: null, failures };
    }
  }

  const receipt = {
    schemaVersion: 1,
    runId: runId.trim(),
    createdByRun: true,
    existedBeforeInstall: false,
    installerExePath:
      typeof installerExePath === 'string' && installerExePath.trim().length > 0
        ? path.resolve(installerExePath.trim())
        : null,
    browserId,
    extensionId,
    expectedInstallBaseDir: canonicalBaseDir,
    installDir: canonicalInstallDir,
    installDirName: path.basename(canonicalInstallDir),
    siblingAppExePath: canonicalSiblingAppExePath,
    nmhExePath: canonicalNmhExePath,
    nmhManifestPath: canonicalManifestPath,
    uninstallerExePath: canonicalUninstallerExePath,
    expectedAppSha256: expectedAppSha256.trim().toLowerCase(),
    installedAppSha256,
    expectedNmhSha256: expectedNmhSha256.trim().toLowerCase(),
    installedNmhSha256,
    installedAtUtc: new Date().toISOString(),
    receiptPath: canonicalReceiptPath,
  };

  if (canonicalReceiptPath) {
    fs.writeFileSync(canonicalReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  }

  return { ok: true, receipt, failures: [] };
}

/**
 * Re-verifies an in-memory QA-02 install receipt (and its persisted JSON file
 * on disk when `receiptPath` is present) plus canonical QA path invariants.
 */
export function verifyQa02InstallReceipt({
  receipt,
  expectedAppSha256 = undefined,
  expectedNmhSha256 = undefined,
  browserId = undefined,
  extensionId = undefined,
  platform = process.platform,
  reparseProbeFn = undefined,
} = {}) {
  const failures = [];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      ok: false,
      canonicalInstallDir: null,
      siblingAppExePath: null,
      nmhExePath: null,
      backupExePath: null,
      failures: [
        'Missing fresh exact QA-owned installation receipt; refusing to rename any pre-existing or external VelocityDM.exe.',
      ],
    };
  }

  if (receipt.schemaVersion !== 1) {
    failures.push(`Unsupported QA-02 install receipt schemaVersion: ${String(receipt.schemaVersion)}.`);
  }
  if (receipt.createdByRun !== true) {
    failures.push('QA-02 install receipt does not confirm createdByRun === true.');
  }
  if (receipt.existedBeforeInstall !== false) {
    failures.push('QA-02 install receipt does not confirm fresh installation (existedBeforeInstall === false).');
  }
  if (typeof receipt.runId !== 'string' || !QA02_RUN_ID_RE.test(receipt.runId)) {
    failures.push(`Invalid QA-02 install receipt runId: "${String(receipt.runId ?? '')}".`);
  }
  if (!isValidQa02InstallPathShape(receipt.expectedInstallBaseDir)) {
    failures.push('QA-02 install receipt has invalid expectedInstallBaseDir.');
  }
  if (!isValidQa02InstallPathShape(receipt.installDir)) {
    failures.push('QA-02 install receipt has invalid installDir.');
  }
  if (!isValidSha256Hex(receipt.expectedAppSha256)) {
    failures.push('QA-02 install receipt has invalid expectedAppSha256.');
  }
  if (!isValidSha256Hex(receipt.expectedNmhSha256)) {
    failures.push('QA-02 install receipt has invalid expectedNmhSha256.');
  }
  if (
    expectedAppSha256 &&
    (!isValidSha256Hex(expectedAppSha256) ||
      String(receipt.expectedAppSha256 ?? '').toLowerCase() !== expectedAppSha256.trim().toLowerCase())
  ) {
    failures.push('QA-02 install receipt expectedAppSha256 does not match pinned VelocityDM.exe SHA-256.');
  }
  if (
    expectedNmhSha256 &&
    (!isValidSha256Hex(expectedNmhSha256) ||
      String(receipt.expectedNmhSha256 ?? '').toLowerCase() !== expectedNmhSha256.trim().toLowerCase())
  ) {
    failures.push('QA-02 install receipt expectedNmhSha256 does not match pinned velocity-nmh.exe SHA-256.');
  }
  if (browserId && receipt.browserId !== browserId) {
    failures.push(`QA-02 install receipt browserId "${receipt.browserId}" does not match "${browserId}".`);
  }
  if (extensionId && receipt.extensionId !== extensionId) {
    failures.push(`QA-02 install receipt extensionId "${receipt.extensionId}" does not match "${extensionId}".`);
  }

  let canonicalInstallDir = null;
  let siblingAppExePath = null;
  let nmhExePath = null;
  let backupExePath = null;

  if (failures.length === 0) {
    const resolvedBase = path.resolve(receipt.expectedInstallBaseDir);
    const resolvedDir = path.resolve(receipt.installDir);
    const dirName = path.basename(resolvedDir);
    if (!QA02_OWNED_INSTALL_DIR_NAME_RE.test(dirName)) {
      failures.push(`QA-02 installDir basename "${dirName}" does not match VelocityDM-QA02-* pattern.`);
    }
    if (normalizeComparablePath(path.dirname(resolvedDir)) !== normalizeComparablePath(resolvedBase)) {
      failures.push(`QA-02 installDir "${resolvedDir}" is not a direct child of expectedInstallBaseDir "${resolvedBase}".`);
    }

    const expectedSiblingApp = path.join(resolvedDir, 'VelocityDM.exe');
    const expectedSiblingNmh = path.join(resolvedDir, 'velocity-nmh.exe');
    const expectedUninstaller = path.join(resolvedDir, 'uninstall.exe');

    if (
      normalizeComparablePath(receipt.siblingAppExePath) !==
      normalizeComparablePath(expectedSiblingApp)
    ) {
      failures.push('QA-02 install receipt siblingAppExePath is not exact sibling VelocityDM.exe inside installDir.');
    }
    if (
      normalizeComparablePath(receipt.nmhExePath) !==
      normalizeComparablePath(expectedSiblingNmh)
    ) {
      failures.push('QA-02 install receipt nmhExePath is not exact sibling velocity-nmh.exe inside installDir.');
    }
    if (
      normalizeComparablePath(receipt.uninstallerExePath) !==
      normalizeComparablePath(expectedUninstaller)
    ) {
      failures.push('QA-02 install receipt uninstallerExePath is not exact uninstall.exe inside installDir.');
    }
    if (!isPathInsideDir(receipt.nmhManifestPath, resolvedDir)) {
      failures.push('QA-02 install receipt nmhManifestPath is outside installDir.');
    }

    // Re-read persisted receipt file from disk when receiptPath is recorded
    if (typeof receipt.receiptPath === 'string' && receipt.receiptPath.trim().length > 0) {
      const rp = path.resolve(receipt.receiptPath.trim());
      const rpReparse = inspectPathsForReparsePoints([rp], {
        platform,
        windowsProbeFn: reparseProbeFn,
      });
      if (!rpReparse.ok) {
        failures.push(`QA-02 install receipt file failed reparse/canonical check: ${rp}`);
      } else {
        const rpEntry = rpReparse.entries[0];
        if (!rpEntry?.isFile) {
          failures.push(`QA-02 install receipt file is missing on disk: ${rp}`);
        } else {
          try {
            const diskReceipt = JSON.parse(fs.readFileSync(rp, 'utf8'));
            const criticalFields = [
              'schemaVersion',
              'runId',
              'createdByRun',
              'existedBeforeInstall',
              'browserId',
              'extensionId',
              'expectedAppSha256',
              'expectedNmhSha256',
            ];
            for (const field of criticalFields) {
              if (diskReceipt?.[field] !== receipt[field]) {
                failures.push(`Persisted QA-02 install receipt mismatch on field "${field}".`);
              }
            }
            const pathFields = [
              'expectedInstallBaseDir',
              'installDir',
              'siblingAppExePath',
              'nmhExePath',
              'nmhManifestPath',
              'uninstallerExePath',
            ];
            for (const field of pathFields) {
              if (
                normalizeComparablePath(diskReceipt?.[field]) !==
                normalizeComparablePath(receipt[field])
              ) {
                failures.push(`Persisted QA-02 install receipt mismatch on path field "${field}".`);
              }
            }
          } catch (err) {
            failures.push(`Failed to read/parse persisted QA-02 install receipt "${rp}": ${err.message}`);
          }
        }
      }
    }

    canonicalInstallDir = resolvedDir;
    siblingAppExePath = expectedSiblingApp;
    nmhExePath = expectedSiblingNmh;
    backupExePath = buildQa02BackupExePath(resolvedDir, receipt.runId);
  }

  return {
    ok: failures.length === 0,
    canonicalInstallDir,
    siblingAppExePath,
    nmhExePath,
    backupExePath,
    failures,
  };
}

/**
 * Makes ONLY the pinned sibling `VelocityDM.exe` temporarily unavailable for
 * QA-02 Part B fail-open via a reversible, non-overwriting rename inside the
 * fresh exact QA-owned installation AFTER verified process stop.
 *
 * Enforces all safety guards fail-closed:
 * - Verified stop of exact QA-owned app PID
 * - Fresh exact QA-owned installation with verified install receipt
 * - Canonical QA path (no traversal, strict VelocityDM-QA02-* name, direct child of base)
 * - Exact expected SHA-256 hash on sibling VelocityDM.exe (and intact velocity-nmh.exe)
 * - Zero reparse points (symlinks, junctions, NTFS ReparsePoint)
 * - Absent backup path and zero pre-existing QA backup files
 * - Zero matching running processes
 * - Native Messaging Host remains registered in HKCU (read-only verification only)
 */
export function makePinnedSiblingAppTemporarilyUnavailable({
  installReceipt = null,
  expectedAppSha256 = undefined,
  expectedNmhSha256 = undefined,
  stopOutcome = null,
  ownedAppPid = null,
  browserId = 'chrome',
  extensionId = undefined,
  platform = process.platform,
  readHkcuRegFn = readHkcuNmhRegistrationReadOnly,
  reparseProbeFn = undefined,
  processProbeFn = undefined,
  isPidAliveFn = isExactPidAlive,
  nonOverwritingRenameFn = undefined,
} = {}) {
  const failures = [];
  const checks = {
    stopVerified: false,
    installReceiptVerified: false,
    canonicalQaPathVerified: false,
    expectedHashVerified: false,
    noReparsePointsVerified: false,
    backupAbsentBeforeRename: false,
    noMatchingRunningProcess: false,
    nmhStillRegistered: false,
    nmhExeIntact: false,
    siblingUnavailableAfterRename: false,
    backupHashVerifiedAfterRename: false,
  };

  const makeFailureResult = ({
    unsafeDetected = false,
    renameAttempted = false,
    renamed = false,
    canonicalInstallDir = null,
    siblingAppExePath = null,
    backupExePath = null,
    nmhExePath = null,
    preRenameAppSha256 = null,
    postRenameBackupSha256 = null,
  } = {}) => ({
    ok: false,
    attempted: true,
    guardPassed: false,
    renameAttempted,
    renamed,
    unsafeDetected,
    canonicalInstallDir,
    siblingAppExePath,
    backupExePath,
    nmhExePath,
    expectedAppSha256: isValidSha256Hex(expectedAppSha256)
      ? expectedAppSha256.trim().toLowerCase()
      : null,
    preRenameAppSha256,
    postRenameBackupSha256,
    checks,
    failures,
    renamedAtEpochMs: null,
  });

  // 1. Require verified stop of exact QA-owned VelocityDM process
  if (stopOutcome?.verifiedStopped !== true || (ownedAppPid && isPidAliveFn(ownedAppPid))) {
    failures.push('Refusing Part B sibling rename: exact QA-owned VelocityDM process stop was not verified.');
    return makeFailureResult({ unsafeDetected: false });
  }
  checks.stopVerified = true;

  // 2. Require fresh exact QA-owned installation receipt & canonical QA path shape
  if (!installReceipt) {
    failures.push(
      'Refusing Part B sibling rename: no fresh exact QA-owned installation receipt exists for this run (will not modify pre-existing or external installations).',
    );
    return makeFailureResult({ unsafeDetected: false });
  }

  const receiptCheck = verifyQa02InstallReceipt({
    receipt: installReceipt,
    expectedAppSha256,
    expectedNmhSha256,
    browserId,
    extensionId,
    platform,
    reparseProbeFn,
  });
  if (!receiptCheck.ok) {
    failures.push(...receiptCheck.failures);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir: receiptCheck.canonicalInstallDir,
      siblingAppExePath: receiptCheck.siblingAppExePath,
      backupExePath: receiptCheck.backupExePath,
      nmhExePath: receiptCheck.nmhExePath,
    });
  }
  checks.installReceiptVerified = true;

  const {
    canonicalInstallDir,
    siblingAppExePath,
    nmhExePath,
    backupExePath,
  } = receiptCheck;
  const expectedAppHex = expectedAppSha256.trim().toLowerCase();
  const expectedNmhHex = expectedNmhSha256.trim().toLowerCase();

  // 3. Require zero reparse points & canonical realpath on all QA install paths
  const reparseCheck = inspectPathsForReparsePoints(
    [
      installReceipt.expectedInstallBaseDir,
      canonicalInstallDir,
      siblingAppExePath,
      nmhExePath,
      path.dirname(installReceipt.nmhManifestPath),
      installReceipt.nmhManifestPath,
      backupExePath,
    ],
    { platform, windowsProbeFn: reparseProbeFn },
  );
  if (!reparseCheck.ok) {
    if (reparseCheck.reparsePaths.length > 0) {
      failures.push(`Refusing Part B sibling rename: reparse point detected on ${reparseCheck.reparsePaths.join(', ')}.`);
    }
    if (reparseCheck.canonicalMismatchPaths.length > 0) {
      failures.push(
        `Refusing Part B sibling rename: non-canonical path detected on ${reparseCheck.canonicalMismatchPaths.join(', ')}.`,
      );
    }
    failures.push(...reparseCheck.errors);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    });
  }
  checks.noReparsePointsVerified = true;
  checks.canonicalQaPathVerified = true;

  const entryByPath = new Map(
    reparseCheck.entries.map((e) => [normalizeComparablePath(e.path), e]),
  );
  const installDirEntry = entryByPath.get(normalizeComparablePath(canonicalInstallDir));
  const siblingEntry = entryByPath.get(normalizeComparablePath(siblingAppExePath));
  const nmhEntry = entryByPath.get(normalizeComparablePath(nmhExePath));
  const backupEntry = entryByPath.get(normalizeComparablePath(backupExePath));

  if (!installDirEntry?.isDirectory) {
    failures.push(`Refusing Part B sibling rename: canonical QA install directory missing (${canonicalInstallDir}).`);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    });
  }

  // 4. Require absent backup path and zero pre-existing QA backup files in installDir
  let existingBackupNames = [];
  try {
    existingBackupNames = fs
      .readdirSync(canonicalInstallDir)
      .filter((name) => name.toLowerCase().startsWith(QA02_SIBLING_BACKUP_PREFIX.toLowerCase()));
  } catch (err) {
    failures.push(`Failed to inspect QA install directory for pre-existing backup files: ${err.message}`);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    });
  }
  if (backupEntry?.exists === true || existingBackupNames.length > 0) {
    failures.push(
      `Refusing Part B sibling rename: backup path already exists (${existingBackupNames.join(', ') || path.basename(backupExePath)}).`,
    );
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    });
  }
  checks.backupAbsentBeforeRename = true;

  // 5. Require exact expected SHA-256 hash on sibling VelocityDM.exe AND intact velocity-nmh.exe
  if (!siblingEntry?.isFile) {
    failures.push(`Refusing Part B sibling rename: pinned sibling VelocityDM.exe is missing (${siblingAppExePath}).`);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    });
  }
  if (!nmhEntry?.isFile) {
    failures.push(`Refusing Part B sibling rename: sibling velocity-nmh.exe is missing (${nmhExePath}).`);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    });
  }

  const preRenameAppSha256 = computeFileSha256Sync(siblingAppExePath).sha256.toLowerCase();
  if (preRenameAppSha256 !== expectedAppHex) {
    failures.push(
      `Refusing Part B sibling rename: VelocityDM.exe SHA-256 mismatch (expected ${expectedAppHex}, got ${preRenameAppSha256}).`,
    );
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
    });
  }
  checks.expectedHashVerified = true;

  const actualNmhSha256 = computeFileSha256Sync(nmhExePath).sha256.toLowerCase();
  if (actualNmhSha256 !== expectedNmhHex) {
    failures.push(
      `Refusing Part B sibling rename: velocity-nmh.exe SHA-256 mismatch (expected ${expectedNmhHex}, got ${actualNmhSha256}).`,
    );
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
    });
  }
  checks.nmhExeIntact = true;

  // 6. Keep native host registered (read-only verification only, ZERO registry edits)
  const hkcuReg = readHkcuRegFn(browserId);
  if (
    !hkcuReg?.exists ||
    normalizeComparablePath(hkcuReg.manifestPath) !==
      normalizeComparablePath(installReceipt.nmhManifestPath)
  ) {
    failures.push(
      `Refusing Part B sibling rename: HKCU NMH registration does not point to the fresh QA-02 manifest (${installReceipt.nmhManifestPath}).`,
    );
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
    });
  }
  const nmhManifestCheck = verifyInstalledNmhManifest({
    manifestPath: hkcuReg.manifestPath,
    expectedNmhExePath: nmhExePath,
    extensionId: extensionId ?? installReceipt.extensionId,
  });
  if (!nmhManifestCheck.ok) {
    failures.push(...nmhManifestCheck.failures);
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
    });
  }
  checks.nmhStillRegistered = true;

  // 7. Require zero matching running processes before renaming
  const procCheck = findMatchingRunningProcesses({
    targetExePaths: [siblingAppExePath, backupExePath],
    targetPids: Number.isInteger(ownedAppPid) && ownedAppPid > 0 ? [ownedAppPid] : [],
    platform,
    isPidAliveFn,
    processProbeFn,
  });
  if (!procCheck.ok || procCheck.matches.length > 0) {
    failures.push(
      !procCheck.ok
        ? `Refusing Part B sibling rename: unable to verify absence of matching running processes (${procCheck.error}).`
        : `Refusing Part B sibling rename: ${procCheck.matches.length} matching running process(es) detected for QA-02 VelocityDM.exe.`,
    );
    return makeFailureResult({
      unsafeDetected: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
    });
  }
  checks.noMatchingRunningProcess = true;

  // 8. Reversible non-overwriting rename of ONLY the pinned sibling VelocityDM.exe
  try {
    nonOverwritingRenameFile(siblingAppExePath, backupExePath, {
      platform,
      renameFn: nonOverwritingRenameFn,
    });
  } catch (err) {
    const backupNowExists = Boolean(fs.lstatSync(backupExePath, { throwIfNoEntry: false }));
    failures.push(`Part B reversible non-overwriting sibling rename failed: ${err.message}`);
    return makeFailureResult({
      unsafeDetected: true,
      renameAttempted: true,
      renamed: backupNowExists,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
    });
  }

  // 9. Post-rename verification: sibling absent, backup intact with exact hash, NMH intact & registered
  const postReparse = inspectPathsForReparsePoints(
    [canonicalInstallDir, siblingAppExePath, backupExePath, nmhExePath],
    { platform, windowsProbeFn: reparseProbeFn },
  );
  const postSiblingExists = Boolean(fs.lstatSync(siblingAppExePath, { throwIfNoEntry: false }));
  const postBackupStat = fs.lstatSync(backupExePath, { throwIfNoEntry: false });
  let postRenameBackupSha256 = null;
  if (postBackupStat && postBackupStat.isFile() && !postBackupStat.isSymbolicLink()) {
    postRenameBackupSha256 = computeFileSha256Sync(backupExePath).sha256.toLowerCase();
  }

  checks.siblingUnavailableAfterRename = !postSiblingExists;
  checks.backupHashVerifiedAfterRename =
    postReparse.ok && postRenameBackupSha256 === expectedAppHex;

  const postNmhStat = fs.lstatSync(nmhExePath, { throwIfNoEntry: false });
  const postNmhIntact = Boolean(
    postNmhStat &&
      postNmhStat.isFile() &&
      !postNmhStat.isSymbolicLink() &&
      computeFileSha256Sync(nmhExePath).sha256.toLowerCase() === expectedNmhHex,
  );
  checks.nmhExeIntact = postNmhIntact;

  const postHkcuReg = readHkcuRegFn(browserId);
  checks.nmhStillRegistered = Boolean(
    postHkcuReg?.exists &&
      normalizeComparablePath(postHkcuReg.manifestPath) ===
        normalizeComparablePath(installReceipt.nmhManifestPath),
  );

  if (
    !postReparse.ok ||
    !checks.siblingUnavailableAfterRename ||
    !checks.backupHashVerifiedAfterRename ||
    !checks.nmhExeIntact ||
    !checks.nmhStillRegistered
  ) {
    failures.push(
      'Post-rename verification failed: sibling VelocityDM.exe unavailability, backup SHA-256, or registered velocity-nmh.exe integrity could not be confirmed.',
    );
    return makeFailureResult({
      unsafeDetected: true,
      renameAttempted: true,
      renamed: true,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
      preRenameAppSha256,
      postRenameBackupSha256,
    });
  }

  return {
    ok: true,
    attempted: true,
    guardPassed: true,
    renameAttempted: true,
    renamed: true,
    unsafeDetected: false,
    canonicalInstallDir,
    siblingAppExePath,
    backupExePath,
    nmhExePath,
    expectedAppSha256: expectedAppHex,
    preRenameAppSha256,
    postRenameBackupSha256,
    checks,
    failures: [],
    renamedAtEpochMs: Date.now(),
  };
}

/**
 * Restores the temporarily renamed pinned sibling `VelocityDM.exe` from its
 * QA-02 backup via non-overwriting rename and verifies the exact expected
 * SHA-256 hash BEFORE uninstall is permitted.
 *
 * Fail-closed: if ANY safety guard fails (canonical path, receipt, reparse
 * points, non-absent destination, missing/corrupt backup, matching running
 * process, or post-restore hash mismatch), refuses to overwrite/uninstall and
 * returns `ok: false, safe: false` so evidence is retained.
 */
export function restorePinnedSiblingAppExe({
  installReceipt = null,
  unavailabilityState = null,
  expectedAppSha256 = undefined,
  ownedAppPid = null,
  platform = process.platform,
  reparseProbeFn = undefined,
  processProbeFn = undefined,
  isPidAliveFn = isExactPidAlive,
  nonOverwritingRenameFn = undefined,
} = {}) {
  const failures = [];
  const checks = {
    installReceiptVerified: false,
    canonicalQaPathVerified: false,
    noReparsePointsVerified: false,
    targetAbsentBeforeRestore: false,
    backupPresentBeforeRestore: false,
    hashVerifiedBeforeRestore: false,
    noMatchingRunningProcess: false,
    restoredNonOverwriting: false,
    backupAbsentAfterRestore: false,
    hashVerifiedAfterRestore: false,
  };

  const makeUnsafe = ({
    restored = false,
    preRestoreBackupSha256 = null,
    postRestoreAppSha256 = null,
  } = {}) => ({
    ok: false,
    safe: false,
    restored,
    hashVerifiedBeforeRestore: checks.hashVerifiedBeforeRestore,
    hashVerifiedAfterRestore: checks.hashVerifiedAfterRestore,
    backupAbsentAfterRestore: checks.backupAbsentAfterRestore,
    expectedAppSha256: isValidSha256Hex(expectedAppSha256)
      ? expectedAppSha256.trim().toLowerCase()
      : null,
    preRestoreBackupSha256,
    postRestoreAppSha256,
    checks,
    failures,
    restoredAtEpochMs: null,
  });

  if (!isValidSha256Hex(expectedAppSha256)) {
    failures.push('Unsafe restore: missing or invalid expectedAppSha256.');
    return makeUnsafe();
  }
  const expectedAppHex = expectedAppSha256.trim().toLowerCase();

  // 1. Re-verify install receipt & canonical QA path
  const receiptCheck = verifyQa02InstallReceipt({
    receipt: installReceipt,
    expectedAppSha256: expectedAppHex,
    expectedNmhSha256: installReceipt?.expectedNmhSha256,
    platform,
    reparseProbeFn,
  });
  if (!receiptCheck.ok) {
    failures.push(...receiptCheck.failures);
    return makeUnsafe();
  }
  checks.installReceiptVerified = true;

  const { canonicalInstallDir, siblingAppExePath, backupExePath, nmhExePath } = receiptCheck;
  if (
    unavailabilityState?.siblingAppExePath &&
    normalizeComparablePath(unavailabilityState.siblingAppExePath) !==
      normalizeComparablePath(siblingAppExePath)
  ) {
    failures.push('Unsafe restore: unavailability state siblingAppExePath disagrees with verified install receipt.');
    return makeUnsafe();
  }
  if (
    unavailabilityState?.backupExePath &&
    normalizeComparablePath(unavailabilityState.backupExePath) !==
      normalizeComparablePath(backupExePath)
  ) {
    failures.push('Unsafe restore: unavailability state backupExePath disagrees with verified install receipt.');
    return makeUnsafe();
  }

  // 2. Verify zero reparse points & canonical paths before restoring
  const reparseBefore = inspectPathsForReparsePoints(
    [
      installReceipt.expectedInstallBaseDir,
      canonicalInstallDir,
      siblingAppExePath,
      backupExePath,
      nmhExePath,
    ],
    { platform, windowsProbeFn: reparseProbeFn },
  );
  if (!reparseBefore.ok) {
    if (reparseBefore.reparsePaths.length > 0) {
      failures.push(`Unsafe restore: reparse point detected on ${reparseBefore.reparsePaths.join(', ')}.`);
    }
    if (reparseBefore.canonicalMismatchPaths.length > 0) {
      failures.push(`Unsafe restore: non-canonical path detected on ${reparseBefore.canonicalMismatchPaths.join(', ')}.`);
    }
    failures.push(...reparseBefore.errors);
    return makeUnsafe();
  }
  checks.noReparsePointsVerified = true;
  checks.canonicalQaPathVerified = true;

  const entryByPath = new Map(
    reparseBefore.entries.map((e) => [normalizeComparablePath(e.path), e]),
  );
  const targetEntry = entryByPath.get(normalizeComparablePath(siblingAppExePath));
  const backupEntry = entryByPath.get(normalizeComparablePath(backupExePath));

  // 3. Target VelocityDM.exe MUST be absent (never overwrite!) and backup MUST exist
  if (targetEntry?.exists === true) {
    failures.push(
      `Unsafe restore: target sibling VelocityDM.exe already exists at "${siblingAppExePath}"; refusing to overwrite.`,
    );
    return makeUnsafe();
  }
  checks.targetAbsentBeforeRestore = true;

  if (!backupEntry?.isFile) {
    failures.push(`Unsafe restore: QA-02 backup file is missing or not a regular file (${backupExePath}).`);
    return makeUnsafe();
  }
  checks.backupPresentBeforeRestore = true;

  // 4. Verify exact expected SHA-256 hash on backup BEFORE restoring
  const preRestoreBackupSha256 = computeFileSha256Sync(backupExePath).sha256.toLowerCase();
  if (preRestoreBackupSha256 !== expectedAppHex) {
    failures.push(
      `Unsafe restore: backup file SHA-256 mismatch before restore (expected ${expectedAppHex}, got ${preRestoreBackupSha256}); refusing to restore corrupted file.`,
    );
    return makeUnsafe({ preRestoreBackupSha256 });
  }
  checks.hashVerifiedBeforeRestore = true;

  // 5. Verify zero matching running processes before restoring
  const procCheck = findMatchingRunningProcesses({
    targetExePaths: [siblingAppExePath, backupExePath],
    targetPids: Number.isInteger(ownedAppPid) && ownedAppPid > 0 ? [ownedAppPid] : [],
    platform,
    isPidAliveFn,
    processProbeFn,
  });
  if (!procCheck.ok || procCheck.matches.length > 0) {
    failures.push(
      !procCheck.ok
        ? `Unsafe restore: running-process verification failed (${procCheck.error}).`
        : `Unsafe restore: ${procCheck.matches.length} matching running process(es) detected before restore.`,
    );
    return makeUnsafe({ preRestoreBackupSha256 });
  }
  checks.noMatchingRunningProcess = true;

  // 6. Perform non-overwriting restore rename: backup -> VelocityDM.exe
  try {
    nonOverwritingRenameFile(backupExePath, siblingAppExePath, {
      platform,
      renameFn: nonOverwritingRenameFn,
    });
  } catch (err) {
    failures.push(`Unsafe restore: non-overwriting rename failed: ${err.message}`);
    return makeUnsafe({ preRestoreBackupSha256 });
  }
  checks.restoredNonOverwriting = true;

  // 7. Post-restore verification: backup absent, no reparse point, EXACT expected SHA-256 hash
  const reparseAfter = inspectPathsForReparsePoints(
    [canonicalInstallDir, siblingAppExePath, backupExePath],
    { platform, windowsProbeFn: reparseProbeFn },
  );
  const backupAfterStat = fs.lstatSync(backupExePath, { throwIfNoEntry: false });
  const targetAfterStat = fs.lstatSync(siblingAppExePath, { throwIfNoEntry: false });
  checks.backupAbsentAfterRestore = !backupAfterStat;

  let postRestoreAppSha256 = null;
  if (targetAfterStat && targetAfterStat.isFile() && !targetAfterStat.isSymbolicLink()) {
    postRestoreAppSha256 = computeFileSha256Sync(siblingAppExePath).sha256.toLowerCase();
  }
  checks.hashVerifiedAfterRestore =
    reparseAfter.ok &&
    checks.backupAbsentAfterRestore &&
    postRestoreAppSha256 === expectedAppHex;

  if (!checks.hashVerifiedAfterRestore) {
    failures.push(
      `Unsafe restore: post-restore verification failed (reparseOk=${reparseAfter.ok}, backupAbsent=${checks.backupAbsentAfterRestore}, expectedSha256=${expectedAppHex}, actualSha256=${postRestoreAppSha256 ?? 'missing'}).`,
    );
    return makeUnsafe({
      restored: Boolean(targetAfterStat),
      preRestoreBackupSha256,
      postRestoreAppSha256,
    });
  }

  return {
    ok: true,
    safe: true,
    restored: true,
    hashVerifiedBeforeRestore: true,
    hashVerifiedAfterRestore: true,
    backupAbsentAfterRestore: true,
    expectedAppSha256: expectedAppHex,
    preRestoreBackupSha256,
    postRestoreAppSha256,
    checks,
    failures: [],
    restoredAtEpochMs: Date.now(),
  };
}

/**
 * Orchestrates `finally` cleanup for the fresh exact QA-owned installation:
 * 1. If the pinned sibling VelocityDM.exe was renamed, restores it and verifies
 *    its exact expected SHA-256 hash BEFORE uninstall is permitted.
 * 2. If any guard or restore check is unsafe, fails closed, skips uninstall,
 *    and retains all evidence on disk.
 * 3. Only runs uninstall when this run created the install AND restore/guards
 *    are verified safe.
 */
export function finalizeQa02InstallCleanup({
  installedByThisRunDir = null,
  installReceipt = null,
  siblingUnavailability = null,
  unsafeInstallDetected = false,
  expectedAppSha256 = undefined,
  ownedAppPid = null,
  platform = process.platform,
  reparseProbeFn = undefined,
  processProbeFn = undefined,
  isPidAliveFn = isExactPidAlive,
  nonOverwritingRenameFn = undefined,
  runUninstallerFn = undefined,
} = {}) {
  const failures = [];
  const backupCreatedByThisRun = Boolean(
    siblingUnavailability?.renamed === true ||
      (siblingUnavailability?.renameAttempted === true &&
        siblingUnavailability?.checks?.backupAbsentBeforeRename === true &&
        typeof siblingUnavailability?.backupExePath === 'string' &&
        Boolean(fs.lstatSync(siblingUnavailability.backupExePath, { throwIfNoEntry: false }))),
  );
  const restoreRequired = backupCreatedByThisRun;

  let restoreOutcome = null;
  let unsafeDetected = Boolean(
    unsafeInstallDetected === true || siblingUnavailability?.unsafeDetected === true,
  );
  let uninstallAllowed = false;
  let uninstallAttempted = false;
  let uninstalledByRun = false;
  let uninstallSkippedReason = null;
  let uninstallError = null;
  const evidenceRetained = true;

  if (restoreRequired) {
    restoreOutcome = restorePinnedSiblingAppExe({
      installReceipt,
      unavailabilityState: siblingUnavailability,
      expectedAppSha256,
      ownedAppPid,
      platform,
      reparseProbeFn,
      processProbeFn,
      isPidAliveFn,
      nonOverwritingRenameFn,
    });
    if (
      !restoreOutcome.ok ||
      !restoreOutcome.safe ||
      !restoreOutcome.restored ||
      !restoreOutcome.hashVerifiedAfterRestore
    ) {
      unsafeDetected = true;
      if (restoreOutcome.failures.length > 0) {
        failures.push(...restoreOutcome.failures);
      } else {
        failures.push(
          'Unsafe sibling VelocityDM.exe restore state in finally; refusing to uninstall and retaining evidence.',
        );
      }
    }
  }

  if (installedByThisRunDir) {
    if (unsafeDetected) {
      uninstallAllowed = false;
      uninstallSkippedReason = restoreRequired
        ? 'unsafe_sibling_restore_evidence_retained'
        : 'unsafe_sibling_guard_evidence_retained';
    } else if (
      restoreRequired &&
      (!restoreOutcome || !restoreOutcome.ok || !restoreOutcome.hashVerifiedAfterRestore)
    ) {
      uninstallAllowed = false;
      uninstallSkippedReason = 'unverified_restore_hash_evidence_retained';
      failures.push('Refusing uninstall because restored sibling VelocityDM.exe hash was not verified.');
    } else {
      const targetInstallDir = installReceipt?.installDir ?? path.resolve(installedByThisRunDir);
      const uninst = installReceipt?.uninstallerExePath ?? path.join(targetInstallDir, 'uninstall.exe');
      const uninstReparse = inspectPathsForReparsePoints([targetInstallDir, uninst], {
        platform,
        windowsProbeFn: reparseProbeFn,
      });
      if (!uninstReparse.ok || !isPathInsideDir(uninst, targetInstallDir)) {
        unsafeDetected = true;
        uninstallAllowed = false;
        uninstallSkippedReason = 'unsafe_uninstaller_path_evidence_retained';
        failures.push(
          `Refusing to run QA-02 uninstaller due to reparse point or non-canonical path: ${uninst}`,
        );
      } else if (fs.existsSync(uninst)) {
        uninstallAllowed = true;
        uninstallAttempted = true;
        try {
          if (typeof runUninstallerFn === 'function') {
            runUninstallerFn(uninst);
          } else {
            execFileSync(uninst, ['/S'], { windowsHide: true, timeout: 45_000 });
          }
          uninstalledByRun = true;
        } catch (err) {
          uninstallError = err.message;
        }
      } else {
        uninstallSkippedReason = 'uninstaller_absent';
      }
    }
  } else {
    uninstallSkippedReason = 'not_installed_by_this_run';
  }

  return {
    restoreRequired,
    restoreOutcome,
    unsafeDetected,
    uninstallAllowed,
    uninstallAttempted,
    uninstalledByRun,
    uninstallSkippedReason,
    uninstallError,
    evidenceRetained,
    failures,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toFiniteEpochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function computeDeltaMs(startMs, endMs) {
  const s = toFiniteEpochMs(startMs);
  const e = toFiniteEpochMs(endMs);
  if (s === null || e === null) {
    return null;
  }
  return e - s;
}

/**
 * Checks whether an exact numeric PID is currently alive without terminating it.
 */
export function isExactPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * Verifies whether `candidatePath` resides strictly inside `baseDir`
 * (rejecting traversal, prefix collisions, drive mismatches, and bare baseDir).
 */
export function isPathInsideDir(candidatePath, baseDir) {
  if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0) {
    return false;
  }
  if (typeof baseDir !== 'string' || baseDir.trim().length === 0) {
    return false;
  }
  const resolvedCandidate = path.resolve(candidatePath.trim());
  const resolvedBase = path.resolve(baseDir.trim());
  const cmpCandidate =
    process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const cmpBase =
    process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
  const rel = path.relative(cmpBase, cmpCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Matches an exact download basename or Chromium's numeric deduplication form
 * (e.g. `archive.zip` or `archive (1).zip`).
 */
export function matchesExpectedDownloadFileName(actualFileName, expectedFileName) {
  if (typeof actualFileName !== 'string' || typeof expectedFileName !== 'string') {
    return false;
  }
  const actualBase = path.basename(actualFileName.trim()).toLowerCase();
  const expectedBase = path.basename(expectedFileName.trim()).toLowerCase();
  if (!actualBase || !expectedBase) {
    return false;
  }
  if (actualBase === expectedBase) {
    return true;
  }
  const ext = path.extname(expectedBase);
  const stem = expectedBase.slice(0, expectedBase.length - ext.length);
  if (!stem || !ext) {
    return false;
  }
  const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedExt = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escapedStem} \\(\\d+\\)${escapedExt}$`, 'i').test(actualBase);
}

/**
 * Stops ONLY the exact QA-owned VelocityDM PID via `win-uia-driver.ps1 -Action stop-pid`
 * and independently verifies that the exact PID (and all recorded child PIDs) exited.
 */
export async function stopOwnedAppPid({
  pid,
  proc = null,
  runDriver = runUiaDriver,
  isPidAliveFn = isExactPidAlive,
  waitMs = 2_000,
} = {}) {
  const requestedEpochMs = Date.now();
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      targetPid: pid ?? null,
      driverExitCode: 1,
      driverOk: false,
      exited: false,
      alreadyExited: false,
      stoppedPidCount: 0,
      remainingPidCount: 0,
      pidAliveAfterStop: false,
      fallbackChildKillUsed: false,
      verifiedStopped: false,
      requestedEpochMs,
      confirmedEpochMs: Date.now(),
    };
  }

  const res = await runDriver(['-Action', 'stop-pid', '-TargetPid', String(pid)]);
  const parsed = res?.parsed ?? {};
  const driverExited = parsed.exited === true || parsed.alreadyExited === true;
  const driverOk = res?.exitCode === 0 && parsed.ok === true && driverExited;
  const stoppedPidCount = Array.isArray(parsed.stoppedPids) ? parsed.stoppedPids.length : 0;
  const remainingPidCount = Array.isArray(parsed.remainingPids) ? parsed.remainingPids.length : 0;

  let pidAliveAfterStop = isPidAliveFn(pid);
  let fallbackChildKillUsed = false;

  if (pidAliveAfterStop) {
    if (proc && proc.exitCode === null && typeof proc.kill === 'function') {
      fallbackChildKillUsed = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    const deadline = Date.now() + Math.max(0, waitMs);
    while (pidAliveAfterStop && Date.now() < deadline) {
      await sleep(100);
      pidAliveAfterStop = isPidAliveFn(pid);
    }
  }

  const verifiedStopped = driverOk && remainingPidCount === 0 && !pidAliveAfterStop;
  return {
    targetPid: pid,
    driverExitCode: typeof res?.exitCode === 'number' ? res.exitCode : 1,
    driverOk,
    exited: Boolean(driverExited && !pidAliveAfterStop),
    alreadyExited: Boolean(parsed.alreadyExited),
    stoppedPidCount,
    remainingPidCount,
    pidAliveAfterStop,
    fallbackChildKillUsed,
    verifiedStopped,
    requestedEpochMs,
    confirmedEpochMs: Date.now(),
  };
}

/**
 * Correlates ONLY the newly created test download in a given phase across CDP
 * download events and `chrome.downloads.search({})` items, excluding baseline
 * entries and unrelated downloads.
 */
export function correlateQa02TestDownload({
  cdpDownloads = [],
  preCdpGuids = new Set(),
  extensionDownloads = [],
  preExtensionDownloadIds = new Set(),
  fixtureZipUrl,
  expectedFileName,
  clickEpochMs = null,
} = {}) {
  const newCdpMatches = (Array.isArray(cdpDownloads) ? cdpDownloads : []).filter((d) => {
    if (!d || typeof d.guid !== 'string' || preCdpGuids.has(d.guid)) {
      return false;
    }
    const urlMatch = typeof fixtureZipUrl === 'string' && d.url === fixtureZipUrl;
    const nameMatch =
      typeof expectedFileName === 'string' &&
      typeof d.suggestedFilename === 'string' &&
      matchesExpectedDownloadFileName(d.suggestedFilename, expectedFileName);
    return urlMatch || nameMatch;
  });

  const sortedCdp = [...newCdpMatches].sort(
    (a, b) => (a.willBeginEpochMs ?? 0) - (b.willBeginEpochMs ?? 0),
  );
  const cdpAfterClick =
    typeof clickEpochMs === 'number' && Number.isFinite(clickEpochMs)
      ? sortedCdp.filter((d) => (d.willBeginEpochMs ?? clickEpochMs) >= clickEpochMs - 2_000)
      : sortedCdp;
  const cdpDownload =
    cdpAfterClick.length > 0
      ? cdpAfterClick[cdpAfterClick.length - 1]
      : sortedCdp.length > 0
        ? sortedCdp[sortedCdp.length - 1]
        : null;

  const newExtMatches = (Array.isArray(extensionDownloads) ? extensionDownloads : []).filter((d) => {
    if (!d || typeof d.id !== 'number' || preExtensionDownloadIds.has(d.id)) {
      return false;
    }
    const urlMatch =
      typeof fixtureZipUrl === 'string' &&
      (d.url === fixtureZipUrl || d.finalUrl === fixtureZipUrl);
    const nameMatch =
      typeof expectedFileName === 'string' &&
      typeof d.filename === 'string' &&
      matchesExpectedDownloadFileName(d.filename, expectedFileName);
    return urlMatch || nameMatch;
  });

  const sortedExt = [...newExtMatches].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  const browserDownloadItem = sortedExt.length > 0 ? sortedExt[sortedExt.length - 1] : null;

  return {
    cdpDownload,
    browserDownloadItem,
    newCdpMatchCount: newCdpMatches.length,
    newExtensionMatchCount: newExtMatches.length,
  };
}

/**
 * Builds non-sensitive CDP & UIA observation phase timestamps for QA-02 Part A
 * click-to-visible latency diagnosis without redefining or loosening the <250ms SLA.
 * Contains zero URLs, cookie values, headers, or unrelated profile data.
 */
export function buildQa02LatencyPhaseEvidence({
  watcherArmedEpochMs = null,
  clickTimings = null,
  isTrustedClick = null,
  browserDownloadWillBeginEpochMs = null,
  browserDownloadCanceledEpochMs = null,
  dialogVisibleEpochMs = null,
  watcherObservation = null,
  cdpDownloadEventsEnabled = false,
} = {}) {
  const domClickEpochMs = toFiniteEpochMs(clickTimings?.domClickEpochMs);
  const mouseReleasedEpochMs = toFiniteEpochMs(clickTimings?.mouseReleasedEpochMs);
  const effectiveClickEpochMs = domClickEpochMs ?? mouseReleasedEpochMs;
  const willBeginMs = toFiniteEpochMs(browserDownloadWillBeginEpochMs);
  const canceledMs = toFiniteEpochMs(browserDownloadCanceledEpochMs);
  const visibleMs = toFiniteEpochMs(dialogVisibleEpochMs);

  const timestampsMs = {
    watcherReadyEpochMs: toFiniteEpochMs(watcherObservation?.watcherReadyEpochMs),
    watcherArmedHostEpochMs: toFiniteEpochMs(watcherArmedEpochMs),
    bringToFrontEpochMs: toFiniteEpochMs(clickTimings?.bringToFrontEpochMs),
    linkLocatedEpochMs: toFiniteEpochMs(clickTimings?.linkLocatedEpochMs),
    clickDispatchStartEpochMs: toFiniteEpochMs(clickTimings?.clickDispatchStartEpochMs),
    mousePressedEpochMs: toFiniteEpochMs(clickTimings?.mousePressedEpochMs),
    mouseReleasedEpochMs,
    domClickEpochMs,
    clickDispatchEndEpochMs: toFiniteEpochMs(clickTimings?.clickDispatchEndEpochMs),
    browserDownloadWillBeginEpochMs: willBeginMs,
    dialogVisibleEpochMs: visibleMs,
    browserDownloadCanceledEpochMs: canceledMs,
  };

  const durationsMs = {
    clickDispatchDurationMs: computeDeltaMs(
      timestampsMs.clickDispatchStartEpochMs,
      timestampsMs.clickDispatchEndEpochMs,
    ),
    mousePressedToDomClickMs: computeDeltaMs(
      timestampsMs.mousePressedEpochMs,
      timestampsMs.domClickEpochMs,
    ),
    clickToDownloadWillBeginMs: computeDeltaMs(effectiveClickEpochMs, willBeginMs),
    downloadWillBeginToDialogVisibleMs: computeDeltaMs(willBeginMs, visibleMs),
    clickToDialogVisibleMs: computeDeltaMs(effectiveClickEpochMs, visibleMs),
    clickToBrowserDownloadCanceledMs: computeDeltaMs(effectiveClickEpochMs, canceledMs),
    dialogVisibleToBrowserDownloadCanceledMs: computeDeltaMs(visibleMs, canceledMs),
  };

  const uiaWatcher = watcherObservation
    ? {
        pollIntervalMs:
          typeof watcherObservation.pollIntervalMs === 'number'
            ? watcherObservation.pollIntervalMs
            : null,
        pollCount:
          typeof watcherObservation.pollCount === 'number'
            ? watcherObservation.pollCount
            : null,
        lastPollStartEpochMs: toFiniteEpochMs(watcherObservation.lastPollStartEpochMs),
        lastPollDurationMs:
          typeof watcherObservation.lastPollDurationMs === 'number'
            ? watcherObservation.lastPollDurationMs
            : null,
        maxPollDurationMs:
          typeof watcherObservation.maxPollDurationMs === 'number'
            ? watcherObservation.maxPollDurationMs
            : null,
        avgPollDurationMs:
          typeof watcherObservation.avgPollDurationMs === 'number'
            ? watcherObservation.avgPollDurationMs
            : null,
      }
    : null;

  return {
    isTrustedClick: typeof isTrustedClick === 'boolean' ? isTrustedClick : null,
    cdpDownloadEventsEnabled: Boolean(cdpDownloadEventsEnabled),
    timestampsMs,
    durationsMs,
    uiaWatcher,
  };
}

/**
 * Evaluates QA-02 Part B offline fail-open attempt with non-sensitive per-phase
 * evidence that distinguishes:
 *  - `no_browser_download`
 *  - `browser_blocked_or_interrupted`
 *  - `extension_canceled`
 *  - `redirected_path`
 *  - `wrong_file_size`
 *  - `sha256_mismatch`
 *  - `completed_verified`
 *  - `not_attempted_app_still_running`
 *  - `not_attempted_sibling_guard_failed`
 *
 * Strictly omits URLs, cookie values, HTTP headers, and unrelated profile paths.
 */
export function evaluateQa02FailOpenAttempt({
  expectedFileName,
  expectedBytes,
  expectedSha256,
  isolatedDownloadDir,
  stopOutcome = null,
  siblingUnavailability = null,
  offlineBefore = null,
  offlineAfter = null,
  clickResult = null,
  cdpDownload = null,
  browserDownloadItem = null,
  isolatedDirNewFiles = [],
  verifiedFileDigest = null,
  partBOriginEvents = null,
  phaseTimestamps = null,
  attempted = true,
} = {}) {
  const failures = [];

  const matchingRunningProcessAfterTest = offlineAfter?.matchingRunningProcessAfterTest === true;
  const matchingRunningProcessesAfterTestCount =
    typeof offlineAfter?.matchingRunningProcessesAfterTestCount === 'number' &&
    Number.isFinite(offlineAfter.matchingRunningProcessesAfterTestCount)
      ? offlineAfter.matchingRunningProcessesAfterTestCount
      : matchingRunningProcessAfterTest
        ? 1
        : 0;
  const exactOwnedAppStopped =
    stopOutcome?.verifiedStopped === true &&
    offlineAfter?.pidAliveAfterTest === false &&
    !matchingRunningProcessAfterTest;
  const siblingUnavailableVerified =
    siblingUnavailability?.ok === true &&
    siblingUnavailability?.guardPassed === true &&
    siblingUnavailability?.renamed === true &&
    siblingUnavailability?.checks?.stopVerified === true &&
    siblingUnavailability?.checks?.installReceiptVerified === true &&
    siblingUnavailability?.checks?.canonicalQaPathVerified === true &&
    siblingUnavailability?.checks?.expectedHashVerified === true &&
    siblingUnavailability?.checks?.noReparsePointsVerified === true &&
    siblingUnavailability?.checks?.backupAbsentBeforeRename === true &&
    siblingUnavailability?.checks?.noMatchingRunningProcess === true &&
    siblingUnavailability?.checks?.nmhStillRegistered === true &&
    siblingUnavailability?.checks?.nmhExeIntact === true &&
    siblingUnavailability?.checks?.siblingUnavailableAfterRename === true &&
    siblingUnavailability?.checks?.backupHashVerifiedAfterRename === true;
  const nmhStillRegisteredAfterTest = offlineAfter?.nmhStillRegisteredAfterTest !== false;
  const offlineStateBeforeTrue =
    offlineBefore?.offline === true &&
    offlineBefore?.connected === false &&
    offlineBefore?.optInChecked === true &&
    offlineBefore?.optInStored === true;
  const offlineStateAfterTrue =
    offlineAfter?.offline === true &&
    offlineAfter?.connected === false &&
    offlineAfter?.optInChecked === true &&
    offlineAfter?.optInStored === true;
  const offlineStateRemainedTrue =
    exactOwnedAppStopped && offlineStateBeforeTrue && offlineStateAfterTrue;
  const newAppDbRowsCount =
    typeof offlineAfter?.newAppDbRowsCount === 'number' && Number.isFinite(offlineAfter.newAppDbRowsCount)
      ? offlineAfter.newAppDbRowsCount
      : 0;
  const noAppAcceptanceOrDialog =
    exactOwnedAppStopped &&
    !matchingRunningProcessAfterTest &&
    offlineAfter?.connected === false &&
    newAppDbRowsCount === 0;
  const trustedClickDispatched =
    clickResult?.clicked === true && clickResult?.isTrustedClick === true;

  if (!exactOwnedAppStopped) {
    failures.push(
      matchingRunningProcessAfterTest
        ? `Unexpected matching VelocityDM.exe process detected running during/after Part B fail-open (count=${matchingRunningProcessesAfterTestCount}).`
        : 'Exact QA-owned VelocityDM process was not verified stopped for Part B offline fail-open.',
    );
  }
  if (!siblingUnavailableVerified) {
    if (Array.isArray(siblingUnavailability?.failures) && siblingUnavailability.failures.length > 0) {
      failures.push(...siblingUnavailability.failures);
    } else {
      failures.push(
        'Part B reversible pinned sibling VelocityDM.exe unavailability guard was not verified in a fresh exact QA-owned installation.',
      );
    }
  }
  if (!nmhStillRegisteredAfterTest) {
    failures.push('Native Messaging Host registration did not remain intact through Part B fail-open.');
  }
  if (!offlineStateBeforeTrue) {
    failures.push('Extension popup did not confirm offline host with opt-in enabled before Part B click.');
  }
  if (offlineBefore?.cookieSessionPresent === false) {
    failures.push('Intended fixture cookie session was not retained in isolated Chromium before Part B click.');
  }
  if (!offlineStateAfterTrue) {
    failures.push('Offline host state with opt-in enabled did not remain true through the end of Part B.');
  }
  if (!noAppAcceptanceOrDialog) {
    failures.push('Unexpected desktop app liveness, connection, or SQLite acceptance detected during Part B fail-open.');
  }
  if (attempted && !trustedClickDispatched) {
    failures.push(
      `Part B failed to click the real visible fixture link with trusted Chromium mouse input (reason=${clickResult?.reason ?? 'untrusted_or_not_clicked'}).`,
    );
  }

  const extState = typeof browserDownloadItem?.state === 'string' ? browserDownloadItem.state.toLowerCase() : null;
  const extError = typeof browserDownloadItem?.error === 'string' ? browserDownloadItem.error : null;
  const extErrorUpper = extError ? extError.toUpperCase() : null;
  const extDanger = typeof browserDownloadItem?.danger === 'string' ? browserDownloadItem.danger.toLowerCase() : null;
  const cdpState = typeof cdpDownload?.state === 'string' ? cdpDownload.state.toLowerCase() : null;

  const hasNonSafeDanger = Boolean(extDanger && extDanger !== 'safe' && extDanger !== 'accepted');

  const extFilePath =
    typeof browserDownloadItem?.filename === 'string' && browserDownloadItem.filename.trim().length > 0
      ? browserDownloadItem.filename.trim()
      : null;
  const cdpFilePath =
    typeof cdpDownload?.filePath === 'string' && cdpDownload.filePath.trim().length > 0
      ? cdpDownload.filePath.trim()
      : null;

  const extFileInIsolated =
    extFilePath !== null ? isPathInsideDir(extFilePath, isolatedDownloadDir) : null;
  const cdpFileInIsolated =
    cdpFilePath !== null ? isPathInsideDir(cdpFilePath, isolatedDownloadDir) : null;

  const matchingIsolatedNewFiles = (Array.isArray(isolatedDirNewFiles) ? isolatedDirNewFiles : []).filter(
    (f) =>
      f &&
      f.isRegularFile === true &&
      f.isSymlink !== true &&
      typeof f.fileName === 'string' &&
      matchesExpectedDownloadFileName(f.fileName, expectedFileName),
  );

  let inIsolatedDownloadDir = false;
  if (extFileInIsolated !== null) {
    inIsolatedDownloadDir = extFileInIsolated;
  } else if (cdpFileInIsolated !== null) {
    inIsolatedDownloadDir = cdpFileInIsolated;
  } else if (verifiedFileDigest !== null || matchingIsolatedNewFiles.length > 0) {
    inIsolatedDownloadDir = true;
  }

  const reportedBaseNameMatched =
    extFilePath !== null
      ? matchesExpectedDownloadFileName(extFilePath, expectedFileName)
      : cdpFilePath !== null
        ? matchesExpectedDownloadFileName(cdpFilePath, expectedFileName)
        : verifiedFileDigest?.fileName
          ? matchesExpectedDownloadFileName(verifiedFileDigest.fileName, expectedFileName)
          : null;

  const erasedFromBrowserDownloads = Boolean(
    cdpDownload && !browserDownloadItem && cdpState === 'canceled',
  );

  let downloadOutcome;
  let sizeMatched = false;
  let sha256Matched = false;

  if (!attempted) {
    downloadOutcome =
      stopOutcome?.verifiedStopped === true && !siblingUnavailableVerified
        ? 'not_attempted_sibling_guard_failed'
        : 'not_attempted_app_still_running';
  } else if (
    !cdpDownload &&
    !browserDownloadItem &&
    matchingIsolatedNewFiles.length === 0 &&
    !verifiedFileDigest
  ) {
    downloadOutcome = 'no_browser_download';
    failures.push('Part B fail-open observed no browser download (no CDP download event, no browser download item, and no file in isolated download directory).');
  } else if (
    erasedFromBrowserDownloads ||
    (extState === 'interrupted' && extErrorUpper === 'USER_CANCELED')
  ) {
    downloadOutcome = 'extension_canceled';
    failures.push(
      `Part B fail-open download was canceled unexpectedly (outcome=extension_canceled, erased=${erasedFromBrowserDownloads}, error=${extError ?? 'none'}).`,
    );
  } else if (
    extState === 'interrupted' ||
    hasNonSafeDanger ||
    extState === 'in_progress' ||
    (cdpState === 'inprogress' && extState !== 'complete' && !verifiedFileDigest) ||
    (cdpState === 'willbegin' && extState !== 'complete' && !verifiedFileDigest) ||
    (cdpState === 'canceled' && extState !== 'complete' && !verifiedFileDigest)
  ) {
    downloadOutcome = 'browser_blocked_or_interrupted';
    failures.push(
      `Part B fail-open download was blocked or interrupted by the browser (state=${extState ?? cdpState ?? 'unknown'}, error=${extError ?? 'none'}, danger=${extDanger ?? 'none'}).`,
    );
  } else if (
    extFileInIsolated === false ||
    cdpFileInIsolated === false ||
    !inIsolatedDownloadDir ||
    !verifiedFileDigest
  ) {
    downloadOutcome = 'redirected_path';
    failures.push(
      'Part B fail-open download completed outside the isolated browser download directory or was absent at the correlated isolated path (outcome=redirected_path).',
    );
  } else if (Number(verifiedFileDigest.sizeBytes) !== Number(expectedBytes)) {
    downloadOutcome = 'wrong_file_size';
    failures.push(
      `Part B fail-open downloaded file size mismatch (expected=${expectedBytes} bytes, actual=${verifiedFileDigest.sizeBytes} bytes).`,
    );
  } else if (
    typeof verifiedFileDigest.sha256 !== 'string' ||
    verifiedFileDigest.sha256.toLowerCase() !== String(expectedSha256 ?? '').toLowerCase()
  ) {
    downloadOutcome = 'sha256_mismatch';
    sizeMatched = true;
    failures.push('Part B fail-open downloaded file size matched but SHA-256 digest mismatched fixture.');
  } else {
    downloadOutcome = 'completed_verified';
    sizeMatched = true;
    sha256Matched = true;
  }

  const disconnectedBrowserDownloadCompleted =
    downloadOutcome === 'completed_verified' ||
    downloadOutcome === 'wrong_file_size' ||
    downloadOutcome === 'sha256_mismatch';
  const disconnectedBrowserFileSha256Matches =
    downloadOutcome === 'completed_verified' && sizeMatched && sha256Matched;

  const passed =
    exactOwnedAppStopped &&
    siblingUnavailableVerified &&
    nmhStillRegisteredAfterTest &&
    offlineStateBeforeTrue &&
    offlineStateAfterTrue &&
    noAppAcceptanceOrDialog &&
    trustedClickDispatched &&
    offlineBefore?.cookieSessionPresent !== false &&
    reportedBaseNameMatched !== false &&
    downloadOutcome === 'completed_verified' &&
    inIsolatedDownloadDir &&
    sizeMatched &&
    sha256Matched &&
    failures.length === 0;

  const safeTimestamps = phaseTimestamps
    ? {
        stopRequestedEpochMs: toFiniteEpochMs(phaseTimestamps.stopRequestedEpochMs),
        stopConfirmedEpochMs: toFiniteEpochMs(phaseTimestamps.stopConfirmedEpochMs),
        siblingRenamedEpochMs: toFiniteEpochMs(phaseTimestamps.siblingRenamedEpochMs),
        offlineVerifiedBeforeEpochMs: toFiniteEpochMs(phaseTimestamps.offlineVerifiedBeforeEpochMs),
        clickEpochMs: toFiniteEpochMs(phaseTimestamps.clickEpochMs),
        downloadWillBeginEpochMs: toFiniteEpochMs(phaseTimestamps.downloadWillBeginEpochMs),
        downloadSettledEpochMs: toFiniteEpochMs(phaseTimestamps.downloadSettledEpochMs),
        offlineVerifiedAfterEpochMs: toFiniteEpochMs(phaseTimestamps.offlineVerifiedAfterEpochMs),
        digestVerifiedEpochMs: toFiniteEpochMs(phaseTimestamps.digestVerifiedEpochMs),
      }
    : null;

  return {
    passed,
    downloadOutcome,
    disconnectedHostConfirmedOffline: offlineStateRemainedTrue,
    disconnectedDialogAppeared: !noAppAcceptanceOrDialog,
    disconnectedBrowserDownloadCompleted,
    disconnectedBrowserFileSha256Matches,
    phases: {
      stopOwnedProcess: {
        verifiedStopped: exactOwnedAppStopped,
        driverOk: Boolean(stopOutcome?.driverOk),
        exited: Boolean(stopOutcome?.exited),
        alreadyExited: Boolean(stopOutcome?.alreadyExited),
        stoppedPidCount: stopOutcome?.stoppedPidCount ?? 0,
        remainingPidCount: stopOutcome?.remainingPidCount ?? 0,
        pidAliveAfterStop: Boolean(stopOutcome?.pidAliveAfterStop),
        pidAliveAfterTest: Boolean(offlineAfter?.pidAliveAfterTest),
        matchingRunningProcessAfterTest,
        matchingRunningProcessesAfterTestCount,
      },
      siblingUnavailability: {
        attempted: Boolean(siblingUnavailability?.attempted),
        ok: siblingUnavailableVerified,
        guardPassed: Boolean(siblingUnavailability?.guardPassed),
        renamed: Boolean(siblingUnavailability?.renamed),
        unsafeDetected: Boolean(siblingUnavailability?.unsafeDetected),
        checks: siblingUnavailability?.checks ? { ...siblingUnavailability.checks } : null,
        failures: Array.isArray(siblingUnavailability?.failures)
          ? [...siblingUnavailability.failures]
          : [],
      },
      offlinePrecheck: {
        offline: Boolean(offlineBefore?.offline),
        connected: Boolean(offlineBefore?.connected),
        optInChecked: Boolean(offlineBefore?.optInChecked),
        optInStored: Boolean(offlineBefore?.optInStored),
        cookieSessionPresent:
          typeof offlineBefore?.cookieSessionPresent === 'boolean'
            ? offlineBefore.cookieSessionPresent
            : null,
        cookieSessionCount:
          typeof offlineBefore?.cookieSessionCount === 'number'
            ? offlineBefore.cookieSessionCount
            : null,
      },
      trustedClick: {
        attempted: Boolean(attempted),
        clicked: Boolean(clickResult?.clicked),
        isTrustedClick:
          typeof clickResult?.isTrustedClick === 'boolean' ? clickResult.isTrustedClick : null,
        hitTargetVerified: Boolean(clickResult?.hitTargetVerified),
        reason: clickResult?.reason ?? null,
      },
      browserDownload: {
        outcome: downloadOutcome,
        cdpEventObserved: Boolean(cdpDownload),
        cdpState,
        cdpSuggestedFileNameMatched:
          typeof cdpDownload?.suggestedFilename === 'string'
            ? matchesExpectedDownloadFileName(cdpDownload.suggestedFilename, expectedFileName)
            : null,
        cdpReceivedBytes:
          typeof cdpDownload?.receivedBytes === 'number' ? cdpDownload.receivedBytes : null,
        cdpTotalBytes:
          typeof cdpDownload?.totalBytes === 'number' ? cdpDownload.totalBytes : null,
        extensionDownloadObserved: Boolean(browserDownloadItem),
        extensionDownloadState: extState,
        extensionDownloadError: extError,
        extensionDownloadDanger: extDanger,
        extensionDownloadBytesReceived:
          typeof browserDownloadItem?.bytesReceived === 'number'
            ? browserDownloadItem.bytesReceived
            : null,
        extensionDownloadTotalBytes:
          typeof browserDownloadItem?.totalBytes === 'number'
            ? browserDownloadItem.totalBytes
            : null,
        erasedFromBrowserDownloads,
        originAuthorizedEventsAfterClick: partBOriginEvents?.authorizedCount ?? 0,
        originClosedEventsAfterClick: partBOriginEvents?.closedCount ?? 0,
      },
      isolatedFileVerification: {
        inIsolatedDownloadDir,
        reportedBaseNameMatched,
        fileBaseName: inIsolatedDownloadDir
          ? (verifiedFileDigest?.fileName ?? matchingIsolatedNewFiles[0]?.fileName ?? null)
          : null,
        expectedFileName: typeof expectedFileName === 'string' ? path.basename(expectedFileName) : null,
        expectedBytes: Number.isFinite(Number(expectedBytes)) ? Number(expectedBytes) : null,
        actualBytes:
          verifiedFileDigest && Number.isFinite(Number(verifiedFileDigest.sizeBytes))
            ? Number(verifiedFileDigest.sizeBytes)
            : null,
        sizeMatched,
        sha256Matched,
      },
      offlinePostcheck: {
        offline: Boolean(offlineAfter?.offline),
        connected: Boolean(offlineAfter?.connected),
        optInChecked: Boolean(offlineAfter?.optInChecked),
        optInStored: Boolean(offlineAfter?.optInStored),
        nmhStillRegisteredAfterTest,
        matchingRunningProcessAfterTest,
        matchingRunningProcessesAfterTestCount,
        newAppDbRowsCount,
        noAppAcceptanceOrDialog,
      },
      timestampsMs: safeTimestamps,
    },
    failures,
  };
}

function snapshotIsolatedDirEntries(dirPath) {
  const entries = new Map();
  if (!dirPath || !fs.existsSync(dirPath)) {
    return entries;
  }
  for (const name of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    entries.set(name.toLowerCase(), {
      fileName: name,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      isRegularFile: stat.isFile(),
      isSymlink: stat.isSymbolicLink(),
    });
  }
  return entries;
}

function diffNewIsolatedDirFiles(dirPath, preSnapshot) {
  const current = snapshotIsolatedDirEntries(dirPath);
  const createdOrUpdated = [];
  for (const [key, info] of current.entries()) {
    const lowerName = info.fileName.toLowerCase();
    if (lowerName.endsWith('.crdownload') || lowerName.endsWith('.tmp')) {
      continue;
    }
    const prev = preSnapshot.get(key);
    if (!prev || prev.mtimeMs !== info.mtimeMs || prev.sizeBytes !== info.sizeBytes) {
      createdOrUpdated.push(info);
    }
  }
  return createdOrUpdated;
}

function runUiaDriver(args, timeoutMs = 45_000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UIA_DRIVER_PS1, ...args],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const exitCode = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        let parsed = null;
        try {
          parsed = JSON.parse(String(stdout ?? '').trim());
        } catch {
          parsed = {
            ok: false,
            rawStdout: String(stdout ?? '').slice(0, 1000),
            rawStderr: String(stderr ?? '').slice(0, 1000),
          };
        }
        resolve({ exitCode, parsed, stderr: String(stderr ?? '') });
      },
    );
  });
}

/**
 * Starts the Windows UIA visible Add dialog watcher BEFORE clicking the link
 * so there is zero PowerShell startup skew in the <250 ms measurement.
 */
function startPreArmedDialogWatcher({ targetPid, selectorsPath, timeoutMs = 10_000, evidenceDir, evidenceTag }) {
  const proc = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      UIA_DRIVER_PS1,
      '-Action',
      'watch-add-dialog',
      '-TargetPid',
      String(targetPid),
      '-SelectorsJsonPath',
      selectorsPath,
      '-TimeoutMs',
      String(timeoutMs),
      '-PollIntervalMs',
      '10',
      '-EvidenceDir',
      evidenceDir,
      '-EvidenceTag',
      evidenceTag,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  let readyDone = false;

  const stdoutChunks = [];
  const stderrChunks = [];

  proc.stdout.on('data', (d) => stdoutChunks.push(d.toString('utf8')));
  proc.stderr.on('data', (d) => {
    const text = d.toString('utf8');
    stderrChunks.push(text);
    if (!readyDone && text.includes('WATCHER_READY')) {
      readyDone = true;
      readyResolve(Date.now());
    }
  });

  const resultPromise = new Promise((resolve) => {
    proc.on('close', (code) => {
      if (!readyDone) {
        readyDone = true;
        readyReject(new Error(`Dialog watcher exited before WATCHER_READY (code=${code}): ${stderrChunks.join('')}`));
      }
      let parsed = null;
      try {
        parsed = JSON.parse(stdoutChunks.join('').trim());
      } catch {
        parsed = {
          ok: false,
          rawStdout: stdoutChunks.join('').slice(0, 1000),
          rawStderr: stderrChunks.join('').slice(0, 1000),
        };
      }
      resolve({ exitCode: code ?? 1, parsed });
    });
  });

  return {
    waitUntilArmed(armTimeoutMs = 15_000) {
      return Promise.race([
        readyPromise,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error(`Timed out arming UIA Add dialog watcher (${armTimeoutMs}ms)`)), armTimeoutMs),
        ),
      ]);
    },
    resultPromise,
    kill() {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Reads an HKCU NativeMessagingHosts default value strictly read-only.
 */
export function readHkcuNmhRegistrationReadOnly(browserId = 'chrome') {
  const target = BROWSER_REGISTRY_TARGETS[browserId];
  if (!target) {
    return { exists: false, hkcuKey: null, manifestPath: null, error: `Unsupported browser "${browserId}".` };
  }
  if (process.platform !== 'win32') {
    return { exists: false, hkcuKey: target.hkcuKey, manifestPath: null, error: 'Non-Windows host.' };
  }
  try {
    const out = execFileSync('reg.exe', ['query', target.hkcuKey, '/ve'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const m = /REG_SZ\s+(.+)$/im.exec(out);
    if (m) {
      return { exists: true, hkcuKey: target.hkcuKey, manifestPath: m[1].trim(), error: null };
    }
    return { exists: false, hkcuKey: target.hkcuKey, manifestPath: null, error: null };
  } catch {
    return { exists: false, hkcuKey: target.hkcuKey, manifestPath: null, error: null };
  }
}

/**
 * Verifies an installed HKCU NMH manifest matches the exact pinned velocity-nmh.exe
 * and authorizes the actual loaded Chromium extension ID.
 */
export function verifyInstalledNmhManifest({ manifestPath, expectedNmhExePath, extensionId }) {
  const failures = [];
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return {
      ok: false,
      manifestPath,
      parsed: null,
      failures: [`HKCU NMH manifest file does not exist: ${manifestPath ?? '(null)'}`],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      manifestPath,
      parsed: null,
      failures: [`Failed to parse NMH manifest JSON: ${err.message}`],
    };
  }
  if (parsed.name !== 'org.velocitydm.nmh') {
    failures.push(`NMH manifest name is "${parsed.name}", expected "org.velocitydm.nmh".`);
  }
  if (parsed.type !== 'stdio') {
    failures.push(`NMH manifest type is "${parsed.type}", expected "stdio".`);
  }
  if (
    expectedNmhExePath &&
    String(parsed.path ?? '').toLowerCase() !== path.resolve(expectedNmhExePath).toLowerCase()
  ) {
    failures.push(
      `NMH manifest path "${parsed.path}" does not match pinned velocity-nmh.exe "${path.resolve(expectedNmhExePath)}".`,
    );
  }
  const expectedOrigin = `chrome-extension://${extensionId}/`;
  if (!Array.isArray(parsed.allowed_origins) || !parsed.allowed_origins.includes(expectedOrigin)) {
    failures.push(
      `NMH manifest allowed_origins does not authorize loaded extension origin "${expectedOrigin}".`,
    );
  }
  return {
    ok: failures.length === 0,
    manifestPath,
    parsed,
    failures,
  };
}

function startQa02OriginProducer(originScriptPath, pythonExe = 'python', ndjsonLogPath = null) {
  const args = pythonExe === 'py' ? ['-3', originScriptPath] : [originScriptPath];
  const proc = spawn(pythonExe, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const events = [];
  const stderrLines = [];
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  let readySettled = false;

  const logStream = ndjsonLogPath ? fs.createWriteStream(ndjsonLogPath, { flags: 'a' }) : null;
  const rl = readline.createInterface({ input: proc.stdout });

  rl.on('line', (line) => {
    try {
      const evt = parseNdjsonLine(line);
      if (!evt) return;
      events.push(evt);
      if (logStream) {
        logStream.write(`${JSON.stringify(redactSensitiveEvidence(evt))}\n`);
      }
      if (!readySettled && evt._eventType === 'ready') {
        readySettled = true;
        readyResolve(evt);
      }
    } catch {
      // ignore non-JSON diagnostic lines
    }
  });

  proc.stderr.on('data', (chunk) => {
    if (stderrLines.length < 50) {
      stderrLines.push(chunk.toString('utf8'));
    }
  });

  proc.on('exit', (code) => {
    if (!readySettled) {
      readySettled = true;
      readyReject(new Error(`qa02-origin exited early (code=${code}): ${stderrLines.join('').slice(0, 400)}`));
    }
  });

  return {
    proc,
    events,
    waitForReady(timeoutMs = 15_000) {
      return Promise.race([
        readyPromise,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error(`Timed out waiting for qa02-origin ready NDJSON (${timeoutMs}ms)`)), timeoutMs),
        ),
      ]);
    },
    async stop() {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      rl.close();
      if (logStream) {
        logStream.end();
      }
    },
  };
}

/**
 * Executes QA-02 integrated product runtime acceptance.
 */
export async function runQa02(options = {}) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    appExePath = undefined,
    expectedAppSha256 = undefined,
    nmhExePath = undefined,
    expectedNmhSha256 = undefined,
    installerExePath = undefined,
    artifactHashesFile = undefined,
    extensionDir = undefined,
    chromiumExe = undefined,
    browserId = 'chrome',
    devtoolsDir = undefined,
    qa02OriginPath = undefined,
    appDbPath = undefined,
    browserUserDataDir = undefined,
    selectorsFile = undefined,
    outputDir = undefined,
    maxDialogLatencyMs = QA02_MAX_DIALOG_LATENCY_MS,
    pythonExe = 'python',
  } = options;

  const startedAtUtc = new Date().toISOString();
  const missingPrerequisites = [];
  const failures = [];
  const certifiedChecks = {
    pinnedAppVerified: false,
    pinnedNmhVerified: false,
    wxtExtensionVerified: false,
    dbAbsentBeforeStart: false,
    uiaPreflightPassed: false,
    nmhRegistrationVerified: false,
    extensionOptedInViaRealPopup: false,
    dialogLatencyUnder250Ms: false,
    nameAndSizeIndependentlyVerified: false,
    browserCancelMatchedAcceptedApp: false,
    cookieGatedAppDownloadVerified: false,
    originNdjsonZeroCookieLeak: false,
    disconnectedHostFailOpenVerified: false,
    partBSiblingRestoredAndHashVerified: false,
  };

  let selectors;
  try {
    selectors = loadSelectors(selectorsFile);
  } catch (err) {
    failures.push(`Invalid selectors configuration: ${err.message}`);
    selectors = loadSelectors();
  }

  // 1. Verify pinned shipping VelocityDM.exe and velocity-nmh.exe
  const appAudit = verifyPinnedProductBinary({
    role: 'app',
    filePath: appExePath,
    expectedSha256: expectedAppSha256,
    hashFilePath: artifactHashesFile,
    requireHashPin: true,
    auditPe: true,
    peOptions: { requireVersionInfo: false, requireAsInvoker: true, expectedOriginalFilename: 'VelocityDM.exe' },
  });
  missingPrerequisites.push(...appAudit.missingPrerequisites);
  failures.push(...appAudit.failures);
  certifiedChecks.pinnedAppVerified = appAudit.status === 'OK';

  const nmhAudit = verifyPinnedProductBinary({
    role: 'nmh',
    filePath: nmhExePath,
    expectedSha256: expectedNmhSha256,
    hashFilePath: artifactHashesFile,
    requireHashPin: true,
    auditPe: true,
    peOptions: { requireVersionInfo: false, requireAsInvoker: true, expectedOriginalFilename: 'velocity-nmh.exe' },
  });
  missingPrerequisites.push(...nmhAudit.missingPrerequisites);
  failures.push(...nmhAudit.failures);
  certifiedChecks.pinnedNmhVerified = nmhAudit.status === 'OK';

  // 2. Verify actual built WXT MV3 extension
  const extAudit = verifyBuiltWxtChromiumExtension(extensionDir, repoRoot);
  missingPrerequisites.push(...extAudit.missingPrerequisites);
  failures.push(...extAudit.failures);
  certifiedChecks.wxtExtensionVerified = extAudit.status === 'OK';

  // 3. Verify dedicated Chromium binary path
  if (typeof chromiumExe !== 'string' || chromiumExe.trim().length === 0 || !fs.existsSync(chromiumExe.trim())) {
    missingPrerequisites.push(
      `Missing dedicated Chromium executable (--chromium-exe): ${chromiumExe ?? '(not provided)'}.`,
    );
  }

  // 4. Verify qa02-origin-v2/origin.py
  const resolvedOrigin = resolveDevtoolsAssetPath(
    qa02OriginPath,
    devtoolsDir,
    path.join('qa02-origin-v2', 'origin.py'),
  );
  if (!resolvedOrigin || !fs.existsSync(resolvedOrigin) || !fs.statSync(resolvedOrigin).isFile()) {
    missingPrerequisites.push(
      `Missing QA-02 origin producer script qa02-origin-v2/origin.py (${resolvedOrigin ?? 'pass --qa02-origin-path or --devtools-dir'}).`,
    );
  }

  // 5. Verify isolated browser profile path if explicitly supplied (never personal profile!)
  if (browserUserDataDir) {
    try {
      assertIsolatedProfileDir(browserUserDataDir, '--browser-user-data-dir');
    } catch (err) {
      failures.push(err.message);
    }
  }

  // 6. Verify app DB absent before start
  const resolvedDbPath = appDbPath ? path.resolve(appDbPath) : getDefaultAppDbPath();
  const dbGuard = checkAppDbAbsentBeforeStart(resolvedDbPath);
  if (!dbGuard.isolated) {
    missingPrerequisites.push(dbGuard.reason);
  } else {
    certifiedChecks.dbAbsentBeforeStart = true;
  }

  // 7. Verify Windows UIA preflight
  let uiaPreflight = null;
  if (process.platform !== 'win32') {
    missingPrerequisites.push(`QA-02 requires Windows UI Automation on win32 (current platform: ${process.platform}).`);
  } else if (missingPrerequisites.length === 0 && failures.length === 0) {
    const pf = await runUiaDriver(['-Action', 'preflight']);
    uiaPreflight = pf.parsed;
    if (pf.exitCode === 2 || !pf.parsed?.ok) {
      missingPrerequisites.push(`Windows UIA preflight blocked: ${pf.parsed?.reason ?? 'non-interactive session'}.`);
    } else {
      certifiedChecks.uiaPreflightPassed = true;
    }
  }

  const requiredCertifiedChecks = Object.keys(certifiedChecks);

  if (missingPrerequisites.length > 0 || failures.length > 0) {
    const verdict = evaluateAcceptanceVerdict({
      missingPrerequisites,
      failures,
      certifiedChecks,
      requiredCertifiedChecks,
    });
    const report = {
      caseId: 'QA-02',
      ...verdict,
      startedAtUtc,
      finishedAtUtc: new Date().toISOString(),
      appArtifact: appAudit,
      nmhArtifact: nmhAudit,
      extensionAudit: extAudit,
      originPath: resolvedOrigin,
      appDbPath: resolvedDbPath,
      uiaPreflight,
      certifiedChecks,
    };
    writeJsonReport(outputDir, 'qa02-report.json', report);
    return report;
  }

  const runRoot = outputDir
    ? path.resolve(outputDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'velocitydm-qa02-'));
  fs.mkdirSync(runRoot, { recursive: true });

  const isolatedProfileDir = browserUserDataDir
    ? assertIsolatedProfileDir(browserUserDataDir, '--browser-user-data-dir')
    : path.join(runRoot, `chromium-profile-${Date.now()}`);
  const browserDownloadDir = path.join(runRoot, 'browser-downloads');
  const appDownloadDir = path.join(runRoot, 'app-downloads');
  const webView2UserDataDir = path.join(runRoot, `webview2-profile-${Date.now()}`);
  const evidenceDir = path.join(runRoot, 'evidence');
  for (const d of [isolatedProfileDir, browserDownloadDir, appDownloadDir, webView2UserDataDir, evidenceDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const resolvedSelectorsPath = path.join(runRoot, 'qa02-selectors.resolved.json');
  fs.writeFileSync(resolvedSelectorsPath, `${JSON.stringify(selectors, null, 2)}\n`, 'utf8');

  const ndjsonLogPath = path.join(runRoot, 'qa02-origin-events.ndjson');
  const origin = startQa02OriginProducer(resolvedOrigin, pythonExe, ndjsonLogPath);

  const runId = crypto.randomBytes(4).toString('hex');
  const installReceiptPath = path.join(fs.realpathSync.native(runRoot), QA02_INSTALL_RECEIPT_FILENAME);
  let browserHandle = null;
  let appProc = null;
  let appPid = null;
  let ownedAppPid = null;
  let activeWatcher = null;
  let installedByThisRunDir = null;
  let installReceipt = null;
  let unsafeInstallDetected = false;
  let siblingUnavailability = null;
  let readyEvent = null;
  let latencyEvidence = null;
  let latencyPhaseEvidence = null;
  let originAnalysis = null;
  let popupConnectedSnapshot = null;
  let popupOfflineSnapshot = null;
  let popupOfflineAfterSnapshot = null;
  let dialogEvidence = null;
  let failOpenEvidence = null;
  let cleanupEvidence = null;

  try {
    readyEvent = await origin.waitForReady(15_000);

    // Launch isolated Chromium with actual built WXT MV3 extension
    browserHandle = await launchIsolatedChromium({
      chromiumExe: chromiumExe.trim(),
      extensionDir: extAudit.chromeOutputDir,
      userDataDir: isolatedProfileDir,
      downloadDir: browserDownloadDir,
    });

    if (!browserHandle.extensionId) {
      failures.push('Loaded WXT MV3 extension ID could not be discovered from isolated Chromium CDP targets.');
      throw new Error('EXT_ID_MISSING');
    }

    // Verify local NMH registration (either pre-installed by approved installer test OR
    // installed cleanly via explicit --installer-exe ONLY when HKCU key is absent).
    let hkcuReg = readHkcuNmhRegistrationReadOnly(browserId);
    if (!hkcuReg.exists) {
      if (installerExePath && fs.existsSync(installerExePath)) {
        const canonicalLocalRoot = fs.realpathSync.native(process.env.LOCALAPPDATA || runRoot);
        const expectedInstallBaseDir = path.join(canonicalLocalRoot, 'Programs');
        const scopedDir = path.join(
          expectedInstallBaseDir,
          `VelocityDM-QA02-${Date.now()}-${process.pid}-${runId}`,
        );
        const existedBeforeInstall = fs.existsSync(scopedDir);
        if (existedBeforeInstall) {
          failures.push(`Fresh QA-02 install target directory unexpectedly already exists: ${scopedDir}`);
          throw new Error('INSTALL_RECEIPT_FAILED');
        }
        execFileSync(
          path.resolve(installerExePath),
          ['/S', `/BROWSERS=${browserId}`, `/CHROMIUM_EXT_IDS=${browserHandle.extensionId}`, `/D=${scopedDir}`],
          { windowsHide: true, timeout: 60_000 },
        );
        installedByThisRunDir = scopedDir;
        hkcuReg = readHkcuNmhRegistrationReadOnly(browserId);

        const receiptResult = createAndVerifyQa02InstallReceipt({
          runId,
          receiptPath: installReceiptPath,
          installerExePath: path.resolve(installerExePath),
          expectedInstallBaseDir,
          installDir: scopedDir,
          existedBeforeInstall,
          browserId,
          extensionId: browserHandle.extensionId,
          expectedAppSha256: appAudit.expectedSha256,
          expectedNmhSha256: nmhAudit.expectedSha256,
          hkcuReg,
        });
        if (!receiptResult.ok) {
          unsafeInstallDetected = true;
          failures.push(...receiptResult.failures);
          throw new Error('INSTALL_RECEIPT_FAILED');
        }
        installReceipt = receiptResult.receipt;
        installedByThisRunDir = installReceipt.installDir;
      } else {
        missingPrerequisites.push(
          `HKCU Native Messaging Host registration (${hkcuReg.hkcuKey}) is absent. Install NMH via approved installer (tests/e2e/verify-product-install.ps1) or pass --installer-exe.`,
        );
        throw new Error('NMH_BLOCKED');
      }
    }

    const nmhManifestCheck = verifyInstalledNmhManifest({
      manifestPath: hkcuReg.manifestPath,
      expectedNmhExePath: installReceipt
        ? installReceipt.nmhExePath
        : installedByThisRunDir
          ? path.join(installedByThisRunDir, 'velocity-nmh.exe')
          : nmhAudit.filePath,
      extensionId: browserHandle.extensionId,
    });
    if (!nmhManifestCheck.ok) {
      // Never overwrite a pre-existing mismatched registration
      missingPrerequisites.push(
        `Pre-existing HKCU NMH registration does not match this dedicated test context (${nmhManifestCheck.failures.join('; ')}). Refusing to modify existing registry keys.`,
      );
      throw new Error('NMH_BLOCKED');
    }
    certifiedChecks.nmhRegistrationVerified = true;

    // Launch exact shipping VelocityDM.exe
    const appBinaryToRun = installReceipt
      ? installReceipt.siblingAppExePath
      : installedByThisRunDir
        ? path.join(installedByThisRunDir, 'VelocityDM.exe')
        : appAudit.filePath;
    appProc = spawn(appBinaryToRun, [], {
      env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: webView2UserDataDir },
      stdio: 'ignore',
      windowsHide: false,
    });
    appPid = appProc.pid;
    ownedAppPid = appProc.pid;

    const winWait = await runUiaDriver([
      '-Action', 'wait-window',
      '-TargetPid', String(appPid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa02-app-wait',
    ]);
    if (winWait.exitCode !== 0 || !winWait.parsed?.ok) {
      failures.push(`VelocityDM main window did not appear: ${JSON.stringify(winWait.parsed)}`);
      throw new Error('APP_WINDOW_FAILED');
    }

    // Opt in through real extension popup and confirm desktop host is Connected
    popupConnectedSnapshot = await inspectAndOptInExtensionPopup(browserHandle, { enableOptIn: true });
    certifiedChecks.extensionOptedInViaRealPopup =
      popupConnectedSnapshot.optInChecked === true && popupConnectedSnapshot.optInStored === true;
    if (!certifiedChecks.extensionOptedInViaRealPopup) {
      failures.push(`Extension opt-in via real popup failed: ${JSON.stringify(popupConnectedSnapshot)}`);
      throw new Error('OPTIN_FAILED');
    }
    if (!popupConnectedSnapshot.connected) {
      failures.push(`Extension popup did not connect to local VelocityDM NMH host: ${JSON.stringify(popupConnectedSnapshot)}`);
      throw new Error('NMH_OFFLINE');
    }

    // Open the cookie-setting fixture landing page, which may be the ready URL itself.
    const readyUrl = new URL(readyEvent.url);
    const landingUrl = new URL(readyEvent.pageUrl || readyEvent.cookieUrl || `${readyUrl.origin}/`);
    if (landingUrl.origin !== readyUrl.origin || landingUrl.hostname !== '127.0.0.1') {
      throw new Error('QA-02 landing page must match the loopback fixture origin.');
    }
    const page = await browserHandle.openPage(landingUrl.href);

    // Target an actual link from the loaded fixture, not an injected anchor to the landing page.
    // openPage creates the CDP target before the navigation may have completed.
    let fixtureZipUrl;
    const fixtureReadyDeadline = Date.now() + 10_000;
    while (Date.now() < fixtureReadyDeadline && !fixtureZipUrl) {
      fixtureZipUrl = await page.evaluate(`(() => {
        const expectedOrigin = ${JSON.stringify(landingUrl.origin)};
        const expectedName = ${JSON.stringify(readyEvent.name)};
        if (!document.body || location.origin !== expectedOrigin || document.readyState === 'loading') return null;
        const matches = [...document.querySelectorAll('a[href]')].filter(a => {
          const parsed = new URL(a.href);
          return parsed.origin === expectedOrigin && parsed.pathname.split('/').at(-1) === expectedName;
        });
        return matches.length === 1 ? matches[0].href : null;
      })()`);
      if (!fixtureZipUrl) await sleep(125);
    }
    if (!fixtureZipUrl) throw new Error('QA-02 landing page did not expose exactly one same-origin ZIP link for the ready filename.');

    const prePartACdpGuids = new Set(
      (browserHandle.getCdpDownloadsSnapshot?.() ?? []).map((d) => d.guid),
    );

    // Pre-arm Windows UIA Add dialog watcher BEFORE clicking link (zero PS startup skew)
    const watcher = startPreArmedDialogWatcher({
      targetPid: appPid,
      selectorsPath: resolvedSelectorsPath,
      timeoutMs: 8_000,
      evidenceDir,
      evidenceTag: 'qa02-add-dialog',
    });
    activeWatcher = watcher;
    const watcherArmedEpochMs = await watcher.waitUntilArmed(15_000);

    // Click the real visible ZIP link using trusted Chromium mouse input & record exact millisecond timestamp
    const partAClick = await clickVisibleLinkWithTrustedMouse(page, {
      expectedOrigin: landingUrl.origin,
      expectedFileName: readyEvent.name,
      exactHref: fixtureZipUrl,
      timeoutMs: 10_000,
    });
    if (!partAClick.clicked || partAClick.isTrustedClick !== true) {
      watcher.kill();
      activeWatcher = null;
      throw new Error(
        `QA-02 Part A failed to click real visible fixture link with trusted Chromium mouse input (reason=${partAClick.reason ?? 'untrusted_click'}).`,
      );
    }
    const browserClickEpochMs = partAClick.clickEpochMs;

    const watcherRes = await watcher.resultPromise;
    activeWatcher = null;
    dialogEvidence = watcherRes.parsed;

    const partACorrInitial = correlateQa02TestDownload({
      cdpDownloads: browserHandle.getCdpDownloadsSnapshot?.() ?? [],
      preCdpGuids: prePartACdpGuids,
      fixtureZipUrl,
      expectedFileName: readyEvent.name,
      clickEpochMs: browserClickEpochMs,
    });

    latencyEvidence = evaluateQa02DialogLatency({
      browserClickEpochMs,
      browserDownloadCreatedEpochMs: partACorrInitial.cdpDownload?.willBeginEpochMs ?? undefined,
      dialogVisibleEpochMs: dialogEvidence?.dialogVisibleEpochMs ?? null,
      maxLatencyMs: maxDialogLatencyMs,
    });
    certifiedChecks.dialogLatencyUnder250Ms = latencyEvidence.passed;
    failures.push(...latencyEvidence.failures);

    latencyPhaseEvidence = buildQa02LatencyPhaseEvidence({
      watcherArmedEpochMs,
      clickTimings: partAClick.timings,
      isTrustedClick: partAClick.isTrustedClick,
      browserDownloadWillBeginEpochMs: partACorrInitial.cdpDownload?.willBeginEpochMs ?? null,
      browserDownloadCanceledEpochMs: partACorrInitial.cdpDownload?.canceledEpochMs ?? null,
      dialogVisibleEpochMs: dialogEvidence?.dialogVisibleEpochMs ?? null,
      watcherObservation: dialogEvidence?.watcherObservation ?? null,
      cdpDownloadEventsEnabled: Boolean(browserHandle.cdpDownloadEventsEnabled),
    });

    // Independently check displayed filename & size inside the real visible Add dialog
    const allDialogStrings = [
      ...(Array.isArray(dialogEvidence?.visibleTexts) ? dialogEvidence.visibleTexts : []),
      ...(Array.isArray(dialogEvidence?.editValues) ? dialogEvidence.editValues.map((e) => `${e.name} ${e.value}`) : []),
    ];
    const connectedNameMatches = allDialogStrings.some((s) =>
      String(s).toLowerCase().includes(String(readyEvent.name).toLowerCase()),
    );
    const connectedSizeMatches = allDialogStrings.some((s) => matchesDisplayedSizeText(String(s), Number(readyEvent.bytes)));

    certifiedChecks.nameAndSizeIndependentlyVerified = connectedNameMatches && connectedSizeMatches;

    // Confirm download in VelocityDM Add dialog
    const confirmRes = await runUiaDriver([
      '-Action', 'confirm-add-dialog',
      '-TargetPid', String(appPid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-SaveDir', appDownloadDir,
      '-TimeoutMs', '10000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa02-confirm',
    ]);
    if (confirmRes.exitCode !== 0 || !confirmRes.parsed?.ok) {
      failures.push(`Failed to confirm QA-02 Add dialog: ${JSON.stringify(confirmRes.parsed)}`);
    }

    // Check browser download was cancelled/erased ONLY on matching accepted desktop app
    await sleep(1_200);
    const partACorrAfterCancel = correlateQa02TestDownload({
      cdpDownloads: browserHandle.getCdpDownloadsSnapshot?.() ?? [],
      preCdpGuids: prePartACdpGuids,
      fixtureZipUrl,
      expectedFileName: readyEvent.name,
      clickEpochMs: browserClickEpochMs,
    });
    if (partACorrAfterCancel.cdpDownload) {
      latencyPhaseEvidence = buildQa02LatencyPhaseEvidence({
        watcherArmedEpochMs,
        clickTimings: partAClick.timings,
        isTrustedClick: partAClick.isTrustedClick,
        browserDownloadWillBeginEpochMs: partACorrAfterCancel.cdpDownload.willBeginEpochMs ?? null,
        browserDownloadCanceledEpochMs: partACorrAfterCancel.cdpDownload.canceledEpochMs ?? null,
        dialogVisibleEpochMs: dialogEvidence?.dialogVisibleEpochMs ?? null,
        watcherObservation: dialogEvidence?.watcherObservation ?? null,
        cdpDownloadEventsEnabled: Boolean(browserHandle.cdpDownloadEventsEnabled),
      });
    }
    const browserDownloadsAfterConnected = await queryBrowserDownloadsViaExtension(browserHandle, fixtureZipUrl);
    const filesInBrowserDirAfterConnected = fs.readdirSync(browserDownloadDir).filter((f) => !f.endsWith('.crdownload'));
    const connectedBrowserDownloadCancelled =
      filesInBrowserDirAfterConnected.length === 0 &&
      browserDownloadsAfterConnected.every((d) => d.state !== 'complete' && d.state !== 'in_progress');
    certifiedChecks.browserCancelMatchedAcceptedApp =
      Boolean(dialogEvidence?.dialogVisible) && connectedBrowserDownloadCancelled;

    // Wait for desktop app to finish downloading cookie-gated ZIP and verify SHA-256/size
    let connectedAppDownloadSha256Matches = false;
    const dlDeadline = Date.now() + 60_000;
    let appZipPath = null;
    while (Date.now() < dlDeadline) {
      const snap = await readSqliteEvidenceReadOnly(resolvedDbPath, { pythonExe });
      const row = snap.evidence?.downloads?.find((d) => d.url === fixtureZipUrl);
      if (row && String(row.status).toLowerCase() === 'completed') {
        const candidate =
          row.outputPath ||
          (row.saveDir && row.fileName ? path.join(row.saveDir, row.fileName) : path.join(appDownloadDir, readyEvent.name));
        if (fs.existsSync(candidate)) {
          appZipPath = candidate;
          break;
        }
      }
      const directCandidate = path.join(appDownloadDir, readyEvent.name);
      if (fs.existsSync(directCandidate) && fs.statSync(directCandidate).size === Number(readyEvent.bytes)) {
        appZipPath = directCandidate;
        break;
      }
      await sleep(400);
    }

    if (appZipPath && fs.existsSync(appZipPath)) {
      const digest = await computeFileSha256Streaming(appZipPath);
      connectedAppDownloadSha256Matches =
        digest.sizeBytes === Number(readyEvent.bytes) &&
        digest.sha256.toLowerCase() === String(readyEvent.sha256).toLowerCase();
    }
    certifiedChecks.cookieGatedAppDownloadVerified = connectedAppDownloadSha256Matches;

    // =========================================================================
    // Part B: Disconnected-Host Fail-Open Verification
    // =========================================================================
    const partBStopOutcome = await stopOwnedAppPid({
      pid: appPid,
      proc: appProc,
      runDriver: runUiaDriver,
    });
    if (partBStopOutcome.verifiedStopped) {
      appPid = null;
    }

    const prePartBAppDbSnap = await readSqliteEvidenceReadOnly(resolvedDbPath, { pythonExe });
    const prePartBAppDbRowCount = prePartBAppDbSnap.evidence?.downloads?.length ?? 0;

    // Make ONLY the pinned sibling VelocityDM.exe temporarily unavailable via
    // reversible non-overwriting rename inside the fresh exact QA-owned install
    // after verified stop (keeping velocity-nmh.exe registered and intact per
    // SPEC 4.3 / host.rs sibling autolaunch behavior).
    siblingUnavailability = makePinnedSiblingAppTemporarilyUnavailable({
      installReceipt,
      expectedAppSha256: appAudit.expectedSha256,
      expectedNmhSha256: nmhAudit.expectedSha256,
      stopOutcome: partBStopOutcome,
      ownedAppPid,
      browserId,
      extensionId: browserHandle.extensionId,
    });

    // Wait boundedly for extension popup to observe offline host (never blind sleep alone)
    if (partBStopOutcome.verifiedStopped) {
      const offlineConfirmDeadline = Date.now() + 4_000;
      while (Date.now() < offlineConfirmDeadline) {
        popupOfflineSnapshot = await inspectAndOptInExtensionPopup(browserHandle, {
          enableOptIn: false,
          cookieSessionCheckUrl: fixtureZipUrl,
        });
        if (popupOfflineSnapshot.offline === true && popupOfflineSnapshot.connected === false) {
          break;
        }
        await sleep(300);
      }
    } else {
      popupOfflineSnapshot = await inspectAndOptInExtensionPopup(browserHandle, {
        enableOptIn: false,
        cookieSessionCheckUrl: fixtureZipUrl,
      });
    }
    const offlineVerifiedBeforeEpochMs = Date.now();

    const prePartBCdpGuids = new Set(
      (browserHandle.getCdpDownloadsSnapshot?.() ?? []).map((d) => d.guid),
    );
    const prePartBExtDownloads = await queryBrowserDownloadsViaExtension(browserHandle);
    const prePartBExtDownloadIds = new Set(prePartBExtDownloads.map((d) => d.id));
    const prePartBIsolatedSnapshot = snapshotIsolatedDirEntries(browserDownloadDir);
    const prePartBOriginEventIndex = origin.events.length;

    let partBClick = null;
    let correlatedCdp = null;
    let correlatedExt = null;
    let isolatedDirNewFiles = [];
    let verifiedFileDigest = null;
    let downloadSettledEpochMs = null;
    let digestVerifiedEpochMs = null;
    const partBAttempted =
      partBStopOutcome.verifiedStopped === true &&
      siblingUnavailability.ok === true &&
      siblingUnavailability.renamed === true;

    if (partBAttempted) {
      // Trigger Part B through the real visible fixture link using trusted Chromium mouse input,
      // retaining the established isolated browser cookie session.
      partBClick = await clickVisibleLinkWithTrustedMouse(page, {
        expectedOrigin: landingUrl.origin,
        expectedFileName: readyEvent.name,
        exactHref: fixtureZipUrl,
        timeoutMs: 10_000,
      });

      if (partBClick.clicked && partBClick.isTrustedClick === true) {
        const failOpenStartMs = Date.now();
        const noStartTimeoutMs = 15_000;
        const failOpenDeadline = failOpenStartMs + 45_000;
        let lastExtPollMs = 0;
        let dangerObservedSinceMs = null;
        let lastIsolatedSizeByName = new Map();

        while (Date.now() < failOpenDeadline) {
          const corr = correlateQa02TestDownload({
            cdpDownloads: browserHandle.getCdpDownloadsSnapshot?.() ?? [],
            preCdpGuids: prePartBCdpGuids,
            fixtureZipUrl,
            expectedFileName: readyEvent.name,
            clickEpochMs: partBClick.clickEpochMs,
          });
          if (corr.cdpDownload) {
            correlatedCdp = corr.cdpDownload;
            if (correlatedCdp.state === 'completed' || correlatedCdp.state === 'canceled') {
              downloadSettledEpochMs =
                correlatedCdp.completedEpochMs ?? correlatedCdp.canceledEpochMs ?? Date.now();
              await sleep(250);
              break;
            }
          }

          isolatedDirNewFiles = diffNewIsolatedDirFiles(browserDownloadDir, prePartBIsolatedSnapshot);
          const matchingFiles = isolatedDirNewFiles.filter(
            (f) => f.isRegularFile && !f.isSymlink && matchesExpectedDownloadFileName(f.fileName, readyEvent.name),
          );
          const hasCrdownload = fs
            .readdirSync(browserDownloadDir)
            .some((f) => f.toLowerCase().endsWith('.crdownload'));
          const cdpActivelyInProgress =
            correlatedCdp?.state === 'inProgress' || correlatedCdp?.state === 'willBegin';
          if (matchingFiles.length > 0 && !hasCrdownload && !cdpActivelyInProgress) {
            const candidate = matchingFiles[0];
            const prevSeenSize = lastIsolatedSizeByName.get(candidate.fileName);
            if (
              candidate.sizeBytes === Number(readyEvent.bytes) ||
              (prevSeenSize !== undefined && prevSeenSize === candidate.sizeBytes && candidate.sizeBytes > 0)
            ) {
              downloadSettledEpochMs = Date.now();
              break;
            }
            lastIsolatedSizeByName.set(candidate.fileName, candidate.sizeBytes);
          }

          // Only poll extension downloads when CDP events are unavailable, no CDP event
          // appeared after 4s, or an in-progress CDP download appears stalled (>= 5s since last progress).
          const elapsedMs = Date.now() - failOpenStartMs;
          const cdpStalledMs =
            correlatedCdp && cdpActivelyInProgress
              ? Date.now() - (correlatedCdp.lastProgressEpochMs ?? correlatedCdp.willBeginEpochMs ?? failOpenStartMs)
              : 0;
          const shouldPollExt =
            (!browserHandle.cdpDownloadEventsEnabled ||
              (!correlatedCdp && elapsedMs >= 4_000) ||
              (cdpActivelyInProgress && cdpStalledMs >= 5_000)) &&
            Date.now() - lastExtPollMs >= 2_500;
          if (shouldPollExt) {
            lastExtPollMs = Date.now();
            const extList = await queryBrowserDownloadsViaExtension(browserHandle);
            const extCorr = correlateQa02TestDownload({
              extensionDownloads: extList,
              preExtensionDownloadIds: prePartBExtDownloadIds,
              fixtureZipUrl,
              expectedFileName: readyEvent.name,
              clickEpochMs: partBClick.clickEpochMs,
            });
            if (extCorr.browserDownloadItem) {
              correlatedExt = extCorr.browserDownloadItem;
              const st = String(correlatedExt.state ?? '').toLowerCase();
              const danger = String(correlatedExt.danger ?? '').toLowerCase();
              if (st === 'complete' || st === 'interrupted') {
                downloadSettledEpochMs = Date.now();
                break;
              }
              if (danger && danger !== 'safe' && danger !== 'accepted') {
                if (dangerObservedSinceMs === null) {
                  dangerObservedSinceMs = Date.now();
                } else if (Date.now() - dangerObservedSinceMs >= 2_000) {
                  downloadSettledEpochMs = Date.now();
                  break;
                }
              }
            }
          }

          if (!correlatedCdp && !correlatedExt && matchingFiles.length === 0 && elapsedMs >= noStartTimeoutMs) {
            downloadSettledEpochMs = Date.now();
            break;
          }

          await sleep(250);
        }

        // Authoritative post-settle correlation snapshot
        const finalExtList = await queryBrowserDownloadsViaExtension(browserHandle);
        const finalCorr = correlateQa02TestDownload({
          cdpDownloads: browserHandle.getCdpDownloadsSnapshot?.() ?? [],
          preCdpGuids: prePartBCdpGuids,
          extensionDownloads: finalExtList,
          preExtensionDownloadIds: prePartBExtDownloadIds,
          fixtureZipUrl,
          expectedFileName: readyEvent.name,
          clickEpochMs: partBClick.clickEpochMs,
        });
        correlatedCdp = finalCorr.cdpDownload ?? correlatedCdp;
        correlatedExt = finalCorr.browserDownloadItem ?? correlatedExt;
        isolatedDirNewFiles = diffNewIsolatedDirFiles(browserDownloadDir, prePartBIsolatedSnapshot);

        // Determine exact correlated file strictly inside browserDownloadDir (NEVER read redirected paths)
        let correlatedIsolatedPath = null;
        if (typeof correlatedExt?.filename === 'string' && correlatedExt.filename.trim().length > 0) {
          if (isPathInsideDir(correlatedExt.filename, browserDownloadDir)) {
            correlatedIsolatedPath = path.resolve(correlatedExt.filename.trim());
          }
        } else if (typeof correlatedCdp?.filePath === 'string' && correlatedCdp.filePath.trim().length > 0) {
          if (isPathInsideDir(correlatedCdp.filePath, browserDownloadDir)) {
            correlatedIsolatedPath = path.resolve(correlatedCdp.filePath.trim());
          }
        } else {
          const matchingNew = isolatedDirNewFiles.filter(
            (f) => f.isRegularFile && !f.isSymlink && matchesExpectedDownloadFileName(f.fileName, readyEvent.name),
          );
          if (matchingNew.length === 1) {
            correlatedIsolatedPath = path.join(browserDownloadDir, matchingNew[0].fileName);
          }
        }

        if (correlatedIsolatedPath && isPathInsideDir(correlatedIsolatedPath, browserDownloadDir)) {
          const stat = fs.lstatSync(correlatedIsolatedPath, { throwIfNoEntry: false });
          if (stat && stat.isFile() && !stat.isSymbolicLink()) {
            const digest = await computeFileSha256Streaming(correlatedIsolatedPath);
            verifiedFileDigest = {
              fileName: path.basename(correlatedIsolatedPath),
              sizeBytes: digest.sizeBytes,
              sha256: digest.sha256,
            };
            digestVerifiedEpochMs = Date.now();
          }
        }
      }
    }

    // Re-verify offline state, exact QA-owned PID, zero matching running processes,
    // and intact HKCU NMH registration after Part B completes
    popupOfflineAfterSnapshot = await inspectAndOptInExtensionPopup(browserHandle, {
      enableOptIn: false,
    });
    const offlineVerifiedAfterEpochMs = Date.now();
    const pidAliveAfterTest = isExactPidAlive(ownedAppPid);
    const postPartBProcessCheck = findMatchingRunningProcesses({
      targetExePaths: [
        siblingUnavailability?.siblingAppExePath,
        siblingUnavailability?.backupExePath,
      ].filter(Boolean),
      targetPids: Number.isInteger(ownedAppPid) && ownedAppPid > 0 ? [ownedAppPid] : [],
    });
    const matchingRunningProcessAfterTest =
      !postPartBProcessCheck.ok || postPartBProcessCheck.matches.length > 0;
    const postPartBHkcuReg = readHkcuNmhRegistrationReadOnly(browserId);
    const postPartBNmhManifestCheck = postPartBHkcuReg.exists
      ? verifyInstalledNmhManifest({
          manifestPath: postPartBHkcuReg.manifestPath,
          expectedNmhExePath: installReceipt ? installReceipt.nmhExePath : nmhAudit.filePath,
          extensionId: browserHandle.extensionId,
        })
      : { ok: false };
    const nmhStillRegisteredAfterTest = Boolean(
      postPartBHkcuReg.exists === true &&
        postPartBNmhManifestCheck.ok === true &&
        (!installReceipt ||
          normalizeComparablePath(postPartBHkcuReg.manifestPath) ===
            normalizeComparablePath(installReceipt.nmhManifestPath)),
    );
    const postPartBAppDbSnap = await readSqliteEvidenceReadOnly(resolvedDbPath, { pythonExe });
    const postPartBAppDbRowCount = postPartBAppDbSnap.evidence?.downloads?.length ?? 0;
    const newAppDbRowsCount = Math.max(0, postPartBAppDbRowCount - prePartBAppDbRowCount);

    const partBOriginSlice = origin.events.slice(prePartBOriginEventIndex);
    const partBOriginEvents = {
      authorizedCount: partBOriginSlice.filter((e) => e._eventType === 'authorized').length,
      closedCount: partBOriginSlice.filter((e) => e._eventType === 'closed').length,
    };

    failOpenEvidence = evaluateQa02FailOpenAttempt({
      expectedFileName: readyEvent.name,
      expectedBytes: Number(readyEvent.bytes),
      expectedSha256: String(readyEvent.sha256),
      isolatedDownloadDir: browserDownloadDir,
      stopOutcome: partBStopOutcome,
      siblingUnavailability,
      offlineBefore: popupOfflineSnapshot,
      offlineAfter: {
        ...popupOfflineAfterSnapshot,
        pidAliveAfterTest,
        matchingRunningProcessAfterTest,
        matchingRunningProcessesAfterTestCount: postPartBProcessCheck.matches.length,
        nmhStillRegisteredAfterTest,
        newAppDbRowsCount,
      },
      clickResult: partBClick,
      cdpDownload: correlatedCdp,
      browserDownloadItem: correlatedExt,
      isolatedDirNewFiles,
      verifiedFileDigest,
      partBOriginEvents,
      phaseTimestamps: {
        stopRequestedEpochMs: partBStopOutcome.requestedEpochMs,
        stopConfirmedEpochMs: partBStopOutcome.confirmedEpochMs,
        siblingRenamedEpochMs: siblingUnavailability?.renamedAtEpochMs ?? null,
        offlineVerifiedBeforeEpochMs,
        clickEpochMs: partBClick?.clickEpochMs ?? null,
        downloadWillBeginEpochMs: correlatedCdp?.willBeginEpochMs ?? null,
        downloadSettledEpochMs,
        offlineVerifiedAfterEpochMs,
        digestVerifiedEpochMs,
      },
      attempted: partBAttempted,
    });

    certifiedChecks.disconnectedHostFailOpenVerified = failOpenEvidence.passed === true;
    failures.push(...failOpenEvidence.failures);

    // Evaluate origin NDJSON events (authorized/closed timestamps + zero cookie leakage)
    originAnalysis = analyzeQa02OriginEvents(origin.events);
    certifiedChecks.originNdjsonZeroCookieLeak = originAnalysis.passed && originAnalysis.cookieLeakCount === 0;
    failures.push(...originAnalysis.failures);

    const handoffVerdict = evaluateQa02HandoffAndFailOpen({
      connectedHandoffAccepted: Boolean(dialogEvidence?.dialogVisible),
      connectedRequestIdMatched: Boolean(dialogEvidence?.dialogVisible) && connectedBrowserDownloadCancelled,
      connectedBrowserDownloadCancelled,
      connectedAppDownloadSha256Matches,
      connectedNameMatches,
      connectedSizeMatches,
      disconnectedHostConfirmedOffline: failOpenEvidence.disconnectedHostConfirmedOffline,
      disconnectedBrowserDownloadCompleted: failOpenEvidence.disconnectedBrowserDownloadCompleted,
      disconnectedBrowserFileSha256Matches: failOpenEvidence.disconnectedBrowserFileSha256Matches,
      disconnectedDialogAppeared: failOpenEvidence.disconnectedDialogAppeared,
    });
    for (const msg of handoffVerdict.failures) {
      if (!failures.includes(msg)) {
        failures.push(msg);
      }
    }

    await page.close();
  } catch (err) {
    if (
      ![
        'NMH_BLOCKED',
        'EXT_ID_MISSING',
        'APP_WINDOW_FAILED',
        'OPTIN_FAILED',
        'NMH_OFFLINE',
        'INSTALL_RECEIPT_FAILED',
      ].includes(err.message)
    ) {
      failures.push(`QA-02 runtime error: ${err.message}`);
    }
  } finally {
    let cleanupStopOutcome = null;
    let browserClosed = false;
    let originStopped = false;
    let installCleanupOutcome = null;

    if (activeWatcher) {
      try {
        activeWatcher.kill();
      } catch {
        // ignore
      }
      activeWatcher = null;
    }

    const pidToStop = appPid ?? (ownedAppPid && isExactPidAlive(ownedAppPid) ? ownedAppPid : null);
    if (pidToStop) {
      try {
        cleanupStopOutcome = await stopOwnedAppPid({
          pid: pidToStop,
          proc: appProc,
          runDriver: runUiaDriver,
        });
        if (!cleanupStopOutcome.verifiedStopped) {
          failures.push(
            `Cleanup failed to stop exact QA-owned VelocityDM PID ${pidToStop} (alive=${cleanupStopOutcome.pidAliveAfterStop}, remainingPids=${cleanupStopOutcome.remainingPidCount}).`,
          );
        }
      } catch (cleanupErr) {
        failures.push(`Cleanup error stopping QA-owned VelocityDM PID ${pidToStop}: ${cleanupErr.message}`);
      }
    }

    if (browserHandle) {
      try {
        await browserHandle.close();
        browserClosed = true;
      } catch {
        // ignore
      }
    }

    try {
      await origin.stop();
      originStopped = true;
    } catch {
      // ignore
    }

    // Restore pinned sibling VelocityDM.exe and verify exact expected SHA-256
    // hash BEFORE uninstall; if unsafe, fail closed, skip uninstall, and retain evidence.
    installCleanupOutcome = finalizeQa02InstallCleanup({
      installedByThisRunDir,
      installReceipt,
      siblingUnavailability,
      unsafeInstallDetected,
      expectedAppSha256: appAudit.expectedSha256,
      ownedAppPid,
    });
    for (const msg of installCleanupOutcome.failures) {
      if (!failures.includes(msg)) {
        failures.push(msg);
      }
    }
    certifiedChecks.partBSiblingRestoredAndHashVerified = Boolean(
      installCleanupOutcome.restoreRequired &&
        installCleanupOutcome.restoreOutcome?.ok === true &&
        installCleanupOutcome.restoreOutcome?.safe === true &&
        installCleanupOutcome.restoreOutcome?.restored === true &&
        installCleanupOutcome.restoreOutcome?.hashVerifiedAfterRestore === true &&
        installCleanupOutcome.failures.length === 0,
    );

    cleanupEvidence = {
      ownedAppPid,
      ownedAppAliveAfterCleanup: ownedAppPid ? isExactPidAlive(ownedAppPid) : false,
      appStopOutcome: cleanupStopOutcome,
      browserClosed,
      originStopped,
      restoreRequired: installCleanupOutcome.restoreRequired,
      siblingRestoreOutcome: installCleanupOutcome.restoreOutcome,
      unsafeDetected: installCleanupOutcome.unsafeDetected,
      uninstallAllowed: installCleanupOutcome.uninstallAllowed,
      uninstallAttempted: installCleanupOutcome.uninstallAttempted,
      uninstalledByRun: installCleanupOutcome.uninstalledByRun,
      uninstallSkippedReason: installCleanupOutcome.uninstallSkippedReason,
      uninstallError: installCleanupOutcome.uninstallError,
      evidenceRetained: installCleanupOutcome.evidenceRetained,
    };
  }

  const verdict = evaluateAcceptanceVerdict({
    missingPrerequisites,
    failures,
    certifiedChecks,
    requiredCertifiedChecks,
  });

  const report = {
    caseId: 'QA-02',
    ...verdict,
    startedAtUtc,
    finishedAtUtc: new Date().toISOString(),
    appArtifact: appAudit,
    nmhArtifact: nmhAudit,
    extensionAudit: extAudit,
    installReceipt,
    siblingUnavailability,
    originPath: resolvedOrigin,
    appDbPath: resolvedDbPath,
    isolatedProfileDir,
    popupConnectedSnapshot,
    popupOfflineSnapshot,
    popupOfflineAfterSnapshot,
    latencyEvidence,
    latencyPhaseEvidence,
    dialogEvidence,
    originAnalysis,
    failOpenEvidence,
    cleanupEvidence,
    certifiedChecks,
  };

  writeJsonReport(outputDir ?? runRoot, 'qa02-report.json', report);
  return report;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--app-exe': opts.appExePath = next(); break;
      case '--expected-app-sha256': opts.expectedAppSha256 = next(); break;
      case '--nmh-exe': opts.nmhExePath = next(); break;
      case '--expected-nmh-sha256': opts.expectedNmhSha256 = next(); break;
      case '--installer-exe': opts.installerExePath = next(); break;
      case '--artifact-hashes-file': opts.artifactHashesFile = next(); break;
      case '--extension-dir': opts.extensionDir = next(); break;
      case '--chromium-exe': opts.chromiumExe = next(); break;
      case '--browser': opts.browserId = next().toLowerCase(); break;
      case '--devtools-dir': opts.devtoolsDir = next(); break;
      case '--qa02-origin-path': opts.qa02OriginPath = next(); break;
      case '--app-db-path': opts.appDbPath = next(); break;
      case '--browser-user-data-dir': opts.browserUserDataDir = next(); break;
      case '--selectors-file': opts.selectorsFile = next(); break;
      case '--output-dir': opts.outputDir = next(); break;
      case '--max-dialog-latency-ms': opts.maxDialogLatencyMs = Number(next()); break;
      case '--python-exe': opts.pythonExe = next(); break;
      default: throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  runQa02(parseCliArgs(process.argv.slice(2)))
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exitCode = report.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = EXIT_FAIL;
    });
}
