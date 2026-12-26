/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — QA-03 Runner.
 *
 * Tests actual extension Floating Video Panel on a synthetic loopback HTML/HLS
 * fixture serving `VelocityDM-devtools/qa03-original-media-v1/index.m3u8`
 * (generated 1080p & 720p A/V with synchronized flash and test tone) plus
 * optional strictly authorized non-DRM user-controlled external media:
 *  1. Verifies pinned VelocityDM.exe & velocity-nmh.exe SHA-256 + PE hygiene,
 *     actual built WXT MV3 extension, non-DRM 1080p+720p HLS manifest,
 *     `ffmpeg`/`ffprobe` availability, isolated Chromium, absent app DB,
 *     and Windows UIA preflight.
 *  2. Serves the synthetic HTML5 `<video>` + HLS fixture on loopback HTTP so
 *     the real extension discovers `index.m3u8` and mounts its closed Shadow
 *     DOM "VelocityDM Video Panel".
 *  3. Clicks the real extension panel button (via CDP Accessibility + real
 *     mouse events), drives actual VelocityDM quality actions for BOTH
 *     **1080p MP4** and **MP3**.
 *  4. Runs FFprobe on both outputs (verifying 1080p video + audio in MP4,
 *     MP3 audio-only stream, matching durations) AND runs real FFmpeg
 *     flash-frame luma vs PCM test-tone A/V sync analysis.
 *  5. Enforces strict zero-DRM / zero-protected-music policy and explicit
 *     written authorization attestation for any external extractor URL.
 *
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assertIsolatedProfileDir,
  checkAppDbAbsentBeforeStart,
  DEFAULT_REPO_ROOT,
  evaluateAcceptanceVerdict,
  EXIT_FAIL,
  getDefaultAppDbPath,
  isValidSha256Hex,
  loadSelectors,
  resolveDevtoolsAssetPath,
  validateExternalMediaAuthorization,
  verifyBuiltWxtChromiumExtension,
  verifyPinnedProductBinary,
  writeJsonReport,
} from './acceptance-common.mjs';
import {
  clickClosedShadowVideoPanelAction,
  launchIsolatedChromium,
} from './cdp-browser.mjs';
import {
  analyzeMediaSyncWithFfmpeg,
  DEFAULT_MAX_AV_SYNC_DRIFT_MS,
  evaluateQa03FfprobeOutputs,
  runFfprobeOnFile,
} from './media-sync-verify.mjs';
import { validateQa03HlsManifest } from './origin-evidence.mjs';
import {
  readHkcuNmhRegistrationReadOnly,
  verifyInstalledNmhManifest,
} from './run-qa02.mjs';

import { getDefaultDownloadsDir, readSqliteEvidenceReadOnly } from './acceptance-common.mjs';

async function waitForCompletedQa03Output({ dbPath, fixtureUrl, downloadsDir, fileName, actionEpochMs, timeoutMs = 120_000 }) {
  const candidate = path.join(downloadsDir, fileName);
  const expectedDir = path.resolve(downloadsDir).toLowerCase();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = await readSqliteEvidenceReadOnly(dbPath);
    const matching = snapshot.evidence?.downloads?.filter((row) => row.url === fixtureUrl && row.fileName === fileName) ?? [];
    if (matching.length > 1) throw new Error('QA-03 multiple SQLite rows match the exact fixture and filename.');
    const row = matching[0];
    if (row && String(row.status).toLowerCase() === 'completed') {
      if (!row.saveDir || path.resolve(row.saveDir).toLowerCase() !== expectedDir ||
          (row.outputPath && path.resolve(row.outputPath).toLowerCase() !== candidate.toLowerCase())) {
        throw new Error('QA-03 exact completed row points outside the preflight-approved output.');
      }
      const file = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (file?.isFile() && !file.isSymbolicLink() && file.size > 0 && file.mtimeMs >= actionEpochMs) return candidate;
    }
    await sleep(400);
  }
  return null;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UIA_DRIVER_PS1 = path.join(__dirname, 'win-uia-driver.ps1');

const QA03_APP_PE_OPTIONS = Object.freeze({
  requireVersionInfo: false,
  requireAsInvoker: true,
  expectedOriginalFilename: 'VelocityDM.exe',
});

const QA03_NMH_PE_OPTIONS = Object.freeze({
  requireVersionInfo: false,
  requireAsInvoker: true,
  expectedOriginalFilename: 'velocity-nmh.exe',
});

/**
 * Verifies exact installed copies of VelocityDM.exe and velocity-nmh.exe inside
 * a QA-03 installer fallback directory BEFORE launching the installed binary.
 * Requires exact SHA-256 hash matches and clean PE identity through the
 * existing `verifyPinnedProductBinary` verifier; fails closed on missing,
 * symlinked, hash-mismatched, or invalid-PE installed copies.
 */
export function verifyQa03InstalledBinaries({
  installDir,
  expectedAppSha256,
  expectedNmhSha256,
  verifyBinaryFn = verifyPinnedProductBinary,
} = {}) {
  const failures = [];

  if (typeof installDir !== 'string' || installDir.trim().length === 0) {
    failures.push('QA-03 installer fallback directory path is missing.');
    return {
      ok: false,
      status: 'FAIL',
      installDir: null,
      installedAppPath: null,
      installedNmhPath: null,
      appVerified: false,
      nmhVerified: false,
      installedAppAudit: null,
      installedNmhAudit: null,
      failures,
    };
  }

  const resolvedInstallDir = path.resolve(installDir.trim());
  const dirStat = fs.lstatSync(resolvedInstallDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    failures.push(
      `QA-03 installed directory is missing, not a directory, or is a symbolic link: ${resolvedInstallDir}`,
    );
  }

  const normalizedAppSha = isValidSha256Hex(expectedAppSha256)
    ? expectedAppSha256.trim().toLowerCase()
    : null;
  const normalizedNmhSha = isValidSha256Hex(expectedNmhSha256)
    ? expectedNmhSha256.trim().toLowerCase()
    : null;

  if (!normalizedAppSha) {
    failures.push('Missing or malformed expected VelocityDM.exe SHA-256 pin for installed binary verification.');
  }
  if (!normalizedNmhSha) {
    failures.push('Missing or malformed expected velocity-nmh.exe SHA-256 pin for installed binary verification.');
  }

  const installedAppPath = path.join(resolvedInstallDir, 'VelocityDM.exe');
  const installedNmhPath = path.join(resolvedInstallDir, 'velocity-nmh.exe');

  if (failures.length > 0) {
    return {
      ok: false,
      status: 'FAIL',
      installDir: resolvedInstallDir,
      installedAppPath,
      installedNmhPath,
      appVerified: false,
      nmhVerified: false,
      installedAppAudit: null,
      installedNmhAudit: null,
      failures,
    };
  }

  const verifyInstalledCopy = (role, filePath, expectedSha256, peOptions) => {
    const copyFailures = [];
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) {
      copyFailures.push(`Installed ${path.basename(filePath)} (${role}) is missing: ${filePath}`);
      return { verified: false, audit: null, failures: copyFailures };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      copyFailures.push(`Installed ${path.basename(filePath)} (${role}) must be a regular non-symlink file: ${filePath}`);
      return { verified: false, audit: null, failures: copyFailures };
    }

    const audit = verifyBinaryFn({
      role,
      filePath,
      expectedSha256,
      requireHashPin: true,
      auditPe: true,
      peOptions,
    });

    if (Array.isArray(audit?.missingPrerequisites)) {
      copyFailures.push(...audit.missingPrerequisites);
    }
    if (Array.isArray(audit?.failures)) {
      copyFailures.push(...audit.failures);
    }

    const actualSha =
      typeof audit?.actualSha256 === 'string' ? audit.actualSha256.trim().toLowerCase() : null;
    if (actualSha !== expectedSha256) {
      const hasPinMismatch = copyFailures.some((f) => /SHA-256 pin mismatch/i.test(f));
      if (!hasPinMismatch) {
        copyFailures.push(
          `Installed ${path.basename(filePath)} (${role}) SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha ?? 'null'}.`,
        );
      }
    }

    if (audit?.peAudit?.passed !== true) {
      const hasPeFailure = copyFailures.some((f) => /PE|manifest|VersionInfo|UPX|entropy/i.test(f));
      if (!hasPeFailure) {
        copyFailures.push(
          `Installed ${path.basename(filePath)} (${role}) failed PE identity verification.`,
        );
      }
    }

    const verified =
      audit?.status === 'OK' &&
      audit?.peAudit?.passed === true &&
      actualSha === expectedSha256 &&
      copyFailures.length === 0;

    if (!verified && copyFailures.length === 0) {
      copyFailures.push(`Installed ${path.basename(filePath)} (${role}) failed verification.`);
    }

    return { verified, audit, failures: copyFailures };
  };

  const appRes = verifyInstalledCopy(
    'installed-app',
    installedAppPath,
    normalizedAppSha,
    QA03_APP_PE_OPTIONS,
  );
  const nmhRes = verifyInstalledCopy(
    'installed-nmh',
    installedNmhPath,
    normalizedNmhSha,
    QA03_NMH_PE_OPTIONS,
  );

  failures.push(...appRes.failures, ...nmhRes.failures);
  const ok = appRes.verified && nmhRes.verified && failures.length === 0;

  return {
    ok,
    status: ok ? 'OK' : 'FAIL',
    installDir: resolvedInstallDir,
    installedAppPath,
    installedNmhPath,
    appVerified: appRes.verified,
    nmhVerified: nmhRes.verified,
    installedAppAudit: appRes.audit,
    installedNmhAudit: nmhRes.audit,
    failures,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function resolveExecutableExists(explicitPath, fallbackCmd) {
  if (typeof explicitPath === 'string' && explicitPath.trim().length > 0) {
    const resolved = path.resolve(explicitPath.trim());
    return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : null;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [fallbackCmd], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

function mimeTypeForMediaFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.m3u8': return 'application/vnd.apple.mpegurl';
    case '.ts': return 'video/mp2t';
    case '.mp4':
    case '.m4s':
    case '.m4v': return 'video/mp4';
    case '.aac': return 'audio/aac';
    case '.mp3': return 'audio/mpeg';
    case '.vtt': return 'text/vtt';
    default: return 'application/octet-stream';
  }
}

/**
 * Starts a loopback-only HTTP server hosting the QA-03 synthetic HTML5 `<video>`
 * fixture page + the `qa03-original-media-v1/` HLS assets.
 */
export function startQa03LoopbackFixtureServer(mediaDir, manifestFileName = 'index.m3u8') {
  const rootDir = path.resolve(mediaDir);
  const manifestUrlPath = `/hls/${manifestFileName}`;

  const playerHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>VelocityDM QA-03 Synthetic HLS Fixture</title>
  <style>
    body { margin: 24px; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
    video { display: block; width: 640px; height: 360px; background: #000; border: 1px solid #334155; }
  </style>
</head>
<body>
  <h1>VelocityDM QA-03 Synthetic HLS Fixture (1080p + 720p, Non-DRM)</h1>
  <video id="qa03-video" width="640" height="360" controls muted playsinline>
    <source src="${manifestUrlPath}" type="application/vnd.apple.mpegurl" />
  </video>
  <script>
    (async () => {
      try {
        // Trigger a real HTTP GET for index.m3u8 so MV3 webRequest.onHeadersReceived
        // discovers the HLS stream candidate on this tab.
        await fetch(${JSON.stringify(manifestUrlPath)}, { cache: 'no-store' });
      } catch (_) {}
    })();
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/player.html') {
      const body = Buffer.from(playerHtml, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (reqUrl.pathname.startsWith('/hls/')) {
      const rel = decodeURIComponent(reqUrl.pathname.slice('/hls/'.length));
      const fullPath = path.resolve(rootDir, rel);
      // Prevent directory traversal outside mediaDir
      if (!fullPath.startsWith(rootDir + path.sep) && fullPath !== rootDir) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const stat = fs.statSync(fullPath);
      res.writeHead(200, {
        'Content-Type': mimeTypeForMediaFile(fullPath),
        'Content-Length': stat.size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        playerUrl: `http://127.0.0.1:${port}/player.html`,
        manifestUrl: `http://127.0.0.1:${port}${manifestUrlPath}`,
        close() {
          return new Promise((resClose, rejectClose) => {
          server.close((err) => err ? rejectClose(err) : resClose());
          // Only this run's owned loopback fixture sockets are terminated.
          server.closeAllConnections();
        });
        },
      });
    });
  });
}

async function waitForStableMediaFile(dirPath, extension, existingSet, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  const extLower = extension.toLowerCase();
  const lastSizeMap = new Map();

  while (Date.now() < deadline) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true }).filter((e) => e.isFile());
    for (const entry of entries) {
      if (existingSet.has(entry.name)) continue;
      if (!entry.name.toLowerCase().endsWith(extLower)) continue;
      const full = path.join(dirPath, entry.name);
      const size = fs.statSync(full).size;
      if (size > 0 && lastSizeMap.get(entry.name) === size) {
        return full;
      }
      lastSizeMap.set(entry.name, size);
    }
    await sleep(600);
  }
  return null;
}

/**
 * Executes QA-03 integrated product runtime acceptance.
 */
export async function runQa03(options = {}) {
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
    qa03ManifestPath = undefined,
    ffmpegExe = undefined,
    ffprobeExe = undefined,
    authorizedExternalUrl = undefined,
    externalMediaAuthorizationFile = undefined,
    requireExternalExtractor = false,
    appDbPath = undefined,
    browserUserDataDir = undefined,
    selectorsFile = undefined,
    outputDir = undefined,
    maxSyncDriftMs = DEFAULT_MAX_AV_SYNC_DRIFT_MS,
  } = options;

  const startedAtUtc = new Date().toISOString();
  const missingPrerequisites = [];
  const failures = [];
  const certifiedChecks = {
    pinnedAppVerified: false,
    pinnedNmhVerified: false,
    launchedBinariesVerified: false,
    wxtExtensionVerified: false,
    hlsFixtureValidatedNonDrm: false,
    ffmpegAndFfprobeAvailable: false,
    externalMediaPolicyValidated: false,
    dbAbsentBeforeStart: false,
    uiaPreflightPassed: false,
    extensionPanelClickedForMp4AndMp3: false,
    ffprobeMp4AndMp3Verified: false,
    avTestMarkerSyncVerified: false,
  };

  let selectors;
  try {
    selectors = loadSelectors(selectorsFile);
  } catch (err) {
    failures.push(`Invalid selectors configuration: ${err.message}`);
    selectors = loadSelectors();
  }

  // 1. Verify pinned shipping binaries
  const appAudit = verifyPinnedProductBinary({
    role: 'app',
    filePath: appExePath,
    expectedSha256: expectedAppSha256,
    hashFilePath: artifactHashesFile,
    requireHashPin: true,
    auditPe: true,
    peOptions: QA03_APP_PE_OPTIONS,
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
    peOptions: QA03_NMH_PE_OPTIONS,
  });
  missingPrerequisites.push(...nmhAudit.missingPrerequisites);
  failures.push(...nmhAudit.failures);
  certifiedChecks.pinnedNmhVerified = nmhAudit.status === 'OK';

  // 2. Verify actual built WXT MV3 extension
  const extAudit = verifyBuiltWxtChromiumExtension(extensionDir, repoRoot);
  missingPrerequisites.push(...extAudit.missingPrerequisites);
  failures.push(...extAudit.failures);
  certifiedChecks.wxtExtensionVerified = extAudit.status === 'OK';

  // 3. Verify QA-03 HLS manifest fixture (1080p + 720p, strictly non-DRM)
  const resolvedManifest = resolveDevtoolsAssetPath(
    qa03ManifestPath,
    devtoolsDir,
    path.join('qa03-original-media-v1', 'index.m3u8'),
  );
  let manifestAudit = null;
  if (!resolvedManifest || !fs.existsSync(resolvedManifest) || !fs.statSync(resolvedManifest).isFile()) {
    missingPrerequisites.push(
      `Missing QA-03 HLS fixture qa03-original-media-v1/index.m3u8 (${resolvedManifest ?? 'pass --qa03-manifest-path or --devtools-dir'}).`,
    );
  } else {
    manifestAudit = validateQa03HlsManifest(fs.readFileSync(resolvedManifest, 'utf8'));
    if (!manifestAudit.valid) {
      failures.push(...manifestAudit.failures);
    } else {
      certifiedChecks.hlsFixtureValidatedNonDrm = true;
    }
  }

  // 4. Verify external extractor authorization & DRM/protected-music blocklist
  const externalAuth = validateExternalMediaAuthorization({
    url: authorizedExternalUrl,
    authorizationFilePath: externalMediaAuthorizationFile,
    requireExternalExtractor,
  });
  missingPrerequisites.push(...externalAuth.missingPrerequisites);
  failures.push(...externalAuth.failures);
  certifiedChecks.externalMediaPolicyValidated =
    externalAuth.status === 'OK' || externalAuth.status === 'SKIPPED';

  // 5. Verify dedicated Chromium + FFmpeg + FFprobe availability
  if (typeof chromiumExe !== 'string' || chromiumExe.trim().length === 0 || !fs.existsSync(chromiumExe.trim())) {
    missingPrerequisites.push(`Missing dedicated Chromium executable (--chromium-exe): ${chromiumExe ?? '(not provided)'}.`);
  }

  const resolvedFfmpeg = resolveExecutableExists(ffmpegExe, 'ffmpeg');
  const resolvedFfprobe = resolveExecutableExists(ffprobeExe, 'ffprobe');
  if (!resolvedFfmpeg) {
    missingPrerequisites.push('Missing ffmpeg executable (pass --ffmpeg-exe or ensure ffmpeg is on PATH).');
  }
  if (!resolvedFfprobe) {
    missingPrerequisites.push('Missing ffprobe executable (pass --ffprobe-exe or ensure ffprobe is on PATH).');
  }
  certifiedChecks.ffmpegAndFfprobeAvailable = Boolean(resolvedFfmpeg && resolvedFfprobe);

  // 6. Verify isolated browser profile path if supplied
  if (browserUserDataDir) {
    try {
      assertIsolatedProfileDir(browserUserDataDir, '--browser-user-data-dir');
    } catch (err) {
      failures.push(err.message);
    }
  }

  // The shipping app is launched without a DB override. A caller-selected empty
  // path must never stand in for the actual database that the app will open.
  const resolvedDbPath = getDefaultAppDbPath();
  const requestedDbMismatch = appDbPath && path.resolve(appDbPath).toLowerCase() !== path.resolve(resolvedDbPath).toLowerCase();
  if (requestedDbMismatch) missingPrerequisites.push('QA-03 refuses a database override the shipping app cannot honor.');
  const dbGuard = checkAppDbAbsentBeforeStart(resolvedDbPath);
  if (!dbGuard.isolated) {
    missingPrerequisites.push(dbGuard.reason);
  } else if (!requestedDbMismatch) {
    certifiedChecks.dbAbsentBeforeStart = true;
  }

  // 8. Verify Windows UIA preflight
  let uiaPreflight = null;
  if (process.platform !== 'win32') {
    missingPrerequisites.push(`QA-03 requires Windows UI Automation on win32 (current platform: ${process.platform}).`);
  } else if (missingPrerequisites.length === 0 && failures.length === 0) {
    const pf = await runUiaDriver(['-Action', 'preflight']);
    uiaPreflight = pf.parsed;
    if (pf.exitCode === 2 || !pf.parsed?.ok) {
      missingPrerequisites.push(`Windows UIA preflight blocked: ${pf.parsed?.reason ?? 'non-interactive session'}.`);
    } else {
      certifiedChecks.uiaPreflightPassed = true;
    }
  }

  const downloadsDir = getDefaultDownloadsDir();
  if (!downloadsDir || !fs.existsSync(downloadsDir) || !fs.lstatSync(downloadsDir).isDirectory() || fs.lstatSync(downloadsDir).isSymbolicLink()) {
    missingPrerequisites.push('QA-03 cannot verify the production Downloads directory.');
  } else {
    for (const filename of ['hls.mp4', 'hls.mp3']) {
      if (fs.lstatSync(path.join(downloadsDir, filename), { throwIfNoEntry: false })) {
        missingPrerequisites.push(`QA-03 exact output already exists (${filename}); refusing to overwrite it.`);
      }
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
      caseId: 'QA-03',
      ...verdict,
      startedAtUtc,
      finishedAtUtc: new Date().toISOString(),
      appArtifact: appAudit,
      nmhArtifact: nmhAudit,
      extensionAudit: extAudit,
      manifestAudit,
      externalAuth,
      ffmpegExe: resolvedFfmpeg,
      ffprobeExe: resolvedFfprobe,
      appDbPath: resolvedDbPath,
      uiaPreflight,
      certifiedChecks,
    };
    writeJsonReport(outputDir, 'qa03-report.json', report);
    return report;
  }

  const runRoot = outputDir
    ? path.resolve(outputDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'velocitydm-qa03-'));
  fs.mkdirSync(runRoot, { recursive: true });

  const isolatedProfileDir = browserUserDataDir
    ? assertIsolatedProfileDir(browserUserDataDir, '--browser-user-data-dir')
    : path.join(runRoot, `chromium-profile-${Date.now()}`);
  const browserDownloadDir = path.join(runRoot, 'browser-downloads');
  const mediaOutputDir = path.join(runRoot, 'media-outputs');
  const webView2UserDataDir = path.join(runRoot, `webview2-profile-${Date.now()}`);
  const evidenceDir = path.join(runRoot, 'evidence');
  for (const d of [isolatedProfileDir, browserDownloadDir, mediaOutputDir, webView2UserDataDir, evidenceDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const resolvedSelectorsPath = path.join(runRoot, 'qa03-selectors.resolved.json');
  fs.writeFileSync(resolvedSelectorsPath, `${JSON.stringify(selectors, null, 2)}\n`, 'utf8');

  const fixtureServer = await startQa03LoopbackFixtureServer(
    path.dirname(resolvedManifest),
    path.basename(resolvedManifest),
  );

  let browserHandle = null;
  let appPid = null;
  let installedByThisRunDir = null;
  let installedBinariesAudit = null;
  let panelClickMp4 = null;
  let panelClickMp3 = null;
  let mp4Path = null;
  let mp3Path = null;
  let ffprobeEvaluation = null;
  let avSyncEvaluation = null;
  let externalRunEvidence = null;

  try {
    browserHandle = await launchIsolatedChromium({
      chromiumExe: chromiumExe.trim(),
      extensionDir: extAudit.chromeOutputDir,
      userDataDir: isolatedProfileDir,
      downloadDir: browserDownloadDir,
    });

    if (!browserHandle.extensionId) {
      failures.push('Loaded WXT MV3 extension ID could not be discovered from isolated Chromium.');
      throw new Error('EXT_ID_MISSING');
    }

    // Verify HKCU NMH registration (same strict non-clobber contract as QA-02)
    let hkcuReg = readHkcuNmhRegistrationReadOnly(browserId);
    if (!hkcuReg.exists) {
      if (installerExePath && fs.existsSync(installerExePath)) {
        const scopedDir = path.join(process.env.LOCALAPPDATA || runRoot, 'Programs', `VelocityDM-QA03-${Date.now()}`);
        if (fs.existsSync(scopedDir)) {
          certifiedChecks.pinnedAppVerified = false;
          certifiedChecks.pinnedNmhVerified = false;
          certifiedChecks.launchedBinariesVerified = false;
          failures.push(`Fresh QA-03 install target directory unexpectedly already exists: ${scopedDir}`);
          throw new Error('INSTALLED_BINARIES_FAILED');
        }
        execFileSync(
          path.resolve(installerExePath),
          ['/S', `/BROWSERS=${browserId}`, `/CHROMIUM_EXT_IDS=${browserHandle.extensionId}`, `/D=${scopedDir}`],
          { windowsHide: true, timeout: 60_000 },
        );
        installedByThisRunDir = scopedDir;
        hkcuReg = readHkcuNmhRegistrationReadOnly(browserId);

        // Verify exact installed copies (SHA-256 + PE identity) BEFORE launching VelocityDM.exe
        installedBinariesAudit = verifyQa03InstalledBinaries({
          installDir: installedByThisRunDir,
          expectedAppSha256: appAudit.expectedSha256,
          expectedNmhSha256: nmhAudit.expectedSha256,
        });
        if (!installedBinariesAudit.ok) {
          certifiedChecks.pinnedAppVerified = installedBinariesAudit.appVerified;
          certifiedChecks.pinnedNmhVerified = installedBinariesAudit.nmhVerified;
          certifiedChecks.launchedBinariesVerified = false;
          failures.push(...installedBinariesAudit.failures);
          throw new Error('INSTALLED_BINARIES_FAILED');
        }
      } else {
        missingPrerequisites.push(
          `HKCU Native Messaging Host registration (${hkcuReg.hkcuKey}) is absent. Install NMH via approved installer or pass --installer-exe.`,
        );
        throw new Error('NMH_BLOCKED');
      }
    }

    const nmhManifestCheck = verifyInstalledNmhManifest({
      manifestPath: hkcuReg.manifestPath,
      expectedNmhExePath: installedByThisRunDir
        ? installedBinariesAudit.installedNmhPath
        : nmhAudit.filePath,
      extensionId: browserHandle.extensionId,
    });
    if (!nmhManifestCheck.ok) {
      if (installedByThisRunDir) {
        certifiedChecks.launchedBinariesVerified = false;
        failures.push(
          `Fresh QA-03 installer HKCU NMH registration failed verification (${nmhManifestCheck.failures.join('; ')}).`,
        );
        throw new Error('INSTALLED_BINARIES_FAILED');
      }
      missingPrerequisites.push(
        `Pre-existing HKCU NMH registration does not match this dedicated test context (${nmhManifestCheck.failures.join('; ')}).`,
      );
      throw new Error('NMH_BLOCKED');
    }

    if (installedByThisRunDir) {
      if (!installedBinariesAudit?.ok) {
        certifiedChecks.pinnedAppVerified = false;
        certifiedChecks.pinnedNmhVerified = false;
        certifiedChecks.launchedBinariesVerified = false;
        failures.push(
          'Refusing to launch installed VelocityDM.exe without exact installed app/NMH SHA-256 and PE verification.',
        );
        throw new Error('INSTALLED_BINARIES_FAILED');
      }
      certifiedChecks.launchedBinariesVerified = true;
    } else {
      certifiedChecks.launchedBinariesVerified =
        appAudit.status === 'OK' && nmhAudit.status === 'OK';
    }

    // Launch exact verified shipping VelocityDM.exe
    const appBinaryToRun = installedByThisRunDir
      ? installedBinariesAudit.installedAppPath
      : appAudit.filePath;
    const appProc = spawn(appBinaryToRun, [], {
      env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: webView2UserDataDir },
      stdio: 'ignore',
      windowsHide: false,
    });
    appPid = appProc.pid;

    const winWait = await runUiaDriver([
      '-Action', 'wait-window',
      '-TargetPid', String(appPid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa03-app-wait',
    ]);
    if (winWait.exitCode !== 0 || !winWait.parsed?.ok) {
      failures.push(`VelocityDM main window did not appear: ${JSON.stringify(winWait.parsed)}`);
      throw new Error('APP_WINDOW_FAILED');
    }

    // Open synthetic HTML/HLS fixture page in isolated Chromium
    const page = await browserHandle.openPage(fixtureServer.playerUrl);
    // Both renditions use index.m3u8 as basename. Lock clicks to the master fixture's
    // independently known byte size instead of whichever rendition arrived first.
    const masterBytes = fs.statSync(resolvedManifest).size;
    const manifestSuffix = ` ${path.basename(resolvedManifest)} (${masterBytes} B)`;

    // =========================================================================
    // Action 1: Click real extension panel -> VelocityDM 1080p MP4
    // =========================================================================
    panelClickMp4 = await clickClosedShadowVideoPanelAction(page, {
      panelRegionName: 'VelocityDM Video Panel',
      actionButtonPrefix: 'Download:',
      actionButtonExactSuffix: manifestSuffix,
      timeoutMs: 15_000,
    });
    if (!panelClickMp4.clicked) {
      failures.push(`Actual extension Floating Video Panel action button not clickable for MP4 run: ${JSON.stringify(panelClickMp4)}`);
      throw new Error('PANEL_CLICK_FAILED');
    }

    const mp4ActionEpochMs = Date.now();
    const mp4UiRes = await runUiaDriver([
      '-Action', 'select-quality-and-start',
      '-TargetPid', String(appPid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-QualityAction', '1080p_mp4',
      '-Url', fixtureServer.manifestUrl,
      '-SaveDir', mediaOutputDir,
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa03-1080p-mp4',
    ]);
    if (mp4UiRes.exitCode !== 0 || !mp4UiRes.parsed?.ok) {
      failures.push(`VelocityDM 1080p MP4 quality action failed: ${JSON.stringify(mp4UiRes.parsed)}`);
      throw new Error('QUALITY_MP4_FAILED');
    }

    mp4Path = await waitForCompletedQa03Output({ dbPath: resolvedDbPath, fixtureUrl: fixtureServer.manifestUrl, downloadsDir, fileName: 'hls.mp4', actionEpochMs: mp4ActionEpochMs });
    if (!mp4Path) {
      failures.push(`1080p MP4 output was not proven by an exact completed SQLite row and a fresh matching file in Downloads.`);
      throw new Error('MP4_MISSING');
    }

    // =========================================================================
    // Action 2: Reload fixture -> Click real extension panel -> VelocityDM MP3
    // =========================================================================
    await page.navigate(fixtureServer.playerUrl);
    panelClickMp3 = await clickClosedShadowVideoPanelAction(page, {
      panelRegionName: 'VelocityDM Video Panel',
      actionButtonPrefix: 'Download:',
      actionButtonExactSuffix: manifestSuffix,
      timeoutMs: 15_000,
    });
    if (!panelClickMp3.clicked) {
      failures.push(`Actual extension Floating Video Panel action button not clickable for MP3 run: ${JSON.stringify(panelClickMp3)}`);
      throw new Error('PANEL_CLICK_FAILED');
    }

    certifiedChecks.extensionPanelClickedForMp4AndMp3 = panelClickMp4.clicked && panelClickMp3.clicked;

    const mp3ActionEpochMs = Date.now();
    const mp3UiRes = await runUiaDriver([
      '-Action', 'select-quality-and-start',
      '-TargetPid', String(appPid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-QualityAction', 'mp3',
      '-Url', fixtureServer.manifestUrl,
      '-SaveDir', mediaOutputDir,
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa03-mp3',
    ]);
    if (mp3UiRes.exitCode !== 0 || !mp3UiRes.parsed?.ok) {
      failures.push(`VelocityDM MP3 quality action failed: ${JSON.stringify(mp3UiRes.parsed)}`);
      throw new Error('QUALITY_MP3_FAILED');
    }

    mp3Path = await waitForCompletedQa03Output({ dbPath: resolvedDbPath, fixtureUrl: fixtureServer.manifestUrl, downloadsDir, fileName: 'hls.mp3', actionEpochMs: mp3ActionEpochMs });
    if (!mp3Path) {
      failures.push(`MP3 output was not proven by an exact completed SQLite row and a fresh matching file in Downloads.`);
      throw new Error('MP3_MISSING');
    }

    // =========================================================================
    // FFprobe both outputs & verify synchronized flash + test-tone A/V sync
    // =========================================================================
    const mp4Probe = await runFfprobeOnFile(resolvedFfprobe, mp4Path);
    const mp3Probe = await runFfprobeOnFile(resolvedFfprobe, mp3Path);
    writeJsonReport(runRoot, 'qa03-ffprobe-mp4.json', mp4Probe);
    writeJsonReport(runRoot, 'qa03-ffprobe-mp3.json', mp3Probe);

    ffprobeEvaluation = evaluateQa03FfprobeOutputs({ mp4Probe, mp3Probe, expectedHeight: 1080 });
    certifiedChecks.ffprobeMp4AndMp3Verified = ffprobeEvaluation.passed;
    failures.push(...ffprobeEvaluation.failures);

    avSyncEvaluation = await analyzeMediaSyncWithFfmpeg({
      ffmpegExe: resolvedFfmpeg,
      mp4Path,
      mp3Path,
      maxSyncDriftMs,
    });
    writeJsonReport(runRoot, 'qa03-av-sync.json', avSyncEvaluation);
    certifiedChecks.avTestMarkerSyncVerified = avSyncEvaluation.passed;
    failures.push(...avSyncEvaluation.failures);

    // =========================================================================
    // Optional: Authorized user-controlled non-DRM external extractor URL
    // =========================================================================
    if (externalAuth.enabled && externalAuth.status === 'OK') {
      const extOutDir = path.join(runRoot, 'external-media-outputs');
      fs.mkdirSync(extOutDir, { recursive: false });
      const allowedExternalDirs = [extOutDir, downloadsDir];
      const beforeNames = new Map(allowedExternalDirs.map((dir) => [path.resolve(dir).toLowerCase(), new Set(fs.readdirSync(dir).map((n) => n.toLowerCase()))]));
      const prior = await readSqliteEvidenceReadOnly(resolvedDbPath);
      if (!prior.evidence?.downloads || prior.evidence.downloads.some((r) => r.url === externalAuth.url)) {
        throw new Error('External QA requires a readable DB and no pre-existing rows for the exact URL.');
      }
      externalRunEvidence = { url: externalAuth.url, attestation: externalAuth.attestation, actions: [], passed: false };
      const outputs = {};
      for (const [ext, quality] of [['mp4', '1080p_mp4'], ['mp3', 'mp3']]) {
        const open = await runUiaDriver([
          '-Action', 'open-media-url', '-TargetPid', String(appPid), '-SelectorsJsonPath', resolvedSelectorsPath,
          '-Url', externalAuth.url, '-EvidenceDir', evidenceDir, '-EvidenceTag', `qa03-external-${ext}-open`,
        ]);
        if (open.exitCode !== 0 || open.parsed?.urlReadBackVerified !== true) {
          externalRunEvidence.actions.push({ ext, open: open.parsed });
          throw new Error(`External ${ext}: authorized URL was not verified in the real Add modal.`);
        }
        const actionEpochMs = Date.now();
        const selected = await runUiaDriver([
          '-Action', 'select-quality-and-start', '-TargetPid', String(appPid), '-SelectorsJsonPath', resolvedSelectorsPath,
          '-QualityAction', quality, '-Url', externalAuth.url, '-SaveDir', extOutDir, '-TimeoutMs', '30000', '-EvidenceDir', evidenceDir,
          '-EvidenceTag', `qa03-external-${ext}-quality`,
        ]);
        const action = { ext, open: open.parsed, uiResult: selected.parsed, actionEpochMs };
        externalRunEvidence.actions.push(action);
        if (selected.exitCode !== 0 || selected.parsed?.ok !== true) throw new Error(`External ${ext}: real quality selection and acceptance not verified.`);
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const snap = await readSqliteEvidenceReadOnly(resolvedDbPath);
          const rows = snap.evidence?.downloads?.filter((r) => r.url === externalAuth.url && typeof r.fileName === 'string' && path.extname(r.fileName).toLowerCase() === `.${ext}`) ?? [];
          if (rows.length > 1) throw new Error(`External ${ext}: multiple rows match authorized URL and output type.`);
          const row = rows[0];
          if (row && String(row.status).toLowerCase() === 'completed') {
            if (row.engineKind !== 'ytdlp') throw new Error(`External ${ext}: completed row did not use the ytdlp extractor.`);
            const qdir = row.saveDir && path.resolve(row.saveDir).toLowerCase();
            const names = beforeNames.get(qdir);
            if (!names || path.basename(row.fileName) !== row.fileName || names.has(row.fileName.toLowerCase())) throw new Error(`External ${ext}: output is not a fresh file in an approved directory.`);
            const candidate = path.join(row.saveDir, row.fileName);
            if (row.outputPath && path.resolve(row.outputPath).toLowerCase() !== candidate.toLowerCase()) throw new Error(`External ${ext}: inconsistent output path.`);
            const file = fs.lstatSync(candidate, { throwIfNoEntry: false });
            if (file?.isFile() && !file.isSymbolicLink() && file.size > 0 && file.mtimeMs >= actionEpochMs) {
              outputs[ext] = candidate;
              action.output = { path: candidate, bytes: file.size, sqliteCompleted: true, engineKind: row.engineKind };
              break;
            }
          }
          await sleep(400);
        }
        if (!outputs[ext]) throw new Error(`External ${ext}: no fresh completed SQLite row and output file were verified.`);
      }
      const extMp4Probe = await runFfprobeOnFile(resolvedFfprobe, outputs.mp4);
      const extMp3Probe = await runFfprobeOnFile(resolvedFfprobe, outputs.mp3);
      writeJsonReport(runRoot, 'qa03-external-ffprobe-mp4.json', extMp4Probe);
      writeJsonReport(runRoot, 'qa03-external-ffprobe-mp3.json', extMp3Probe);
      externalRunEvidence.ffprobeEvaluation = evaluateQa03FfprobeOutputs({ mp4Probe: extMp4Probe, mp3Probe: extMp3Probe, expectedHeight: 1080 });
      externalRunEvidence.passed = externalRunEvidence.ffprobeEvaluation.passed;
      if (!externalRunEvidence.passed) failures.push(...externalRunEvidence.ffprobeEvaluation.failures);
    }

    await page.close();
  } catch (err) {
    if (
      !['NMH_BLOCKED', 'INSTALLED_BINARIES_FAILED', 'EXT_ID_MISSING', 'APP_WINDOW_FAILED', 'PANEL_CLICK_FAILED', 'QUALITY_MP4_FAILED', 'QUALITY_MP3_FAILED', 'MP4_MISSING', 'MP3_MISSING'].includes(err.message)
    ) {
      failures.push(`QA-03 runtime error: ${err.message}`);
    }
  } finally {
    let appStopped = !appPid;
    if (appPid) {
      try {
        const stop = await runUiaDriver(['-Action', 'stop-pid', '-TargetPid', String(appPid)]);
        appStopped = stop.exitCode === 0 && stop.parsed?.ok === true;
      } catch { /* failure is retained in the report below */ }
      if (!appStopped) failures.push('QA-03 could not verify the exact app process stopped.');
    }
    if (browserHandle) {
      try { await browserHandle.close(); }
      catch { failures.push('QA-03 isolated browser cleanup failed.'); }
    }
    try { await fixtureServer.close(); }
    catch { failures.push('QA-03 owned loopback fixture cleanup failed.'); }
    if (installedByThisRunDir) {
      const uninst = path.join(installedByThisRunDir, 'uninstall.exe');
      const ownedUninst = fs.lstatSync(uninst, { throwIfNoEntry: false });
      if (!appStopped || !ownedUninst?.isFile() || ownedUninst.isSymbolicLink()) {
        failures.push('QA-03 could not safely uninstall the owned test instance.');
      } else {
        try {
          execFileSync(uninst, ['/S'], { windowsHide: true, timeout: 45_000 });
          const end = Date.now() + 10_000;
          while (Date.now() < end && readHkcuNmhRegistrationReadOnly(browserId).exists) await sleep(200);
          if (readHkcuNmhRegistrationReadOnly(browserId).exists) failures.push('QA-03 test Native Messaging registration remained after uninstall.');
        } catch { failures.push('QA-03 test uninstall or registry readback failed.'); }
      }
    }
  }

  const verdict = evaluateAcceptanceVerdict({
    missingPrerequisites,
    failures,
    certifiedChecks,
    requiredCertifiedChecks,
  });

  const report = {
    caseId: 'QA-03',
    ...verdict,
    startedAtUtc,
    finishedAtUtc: new Date().toISOString(),
    appArtifact: appAudit,
    nmhArtifact: nmhAudit,
    installedBinariesAudit,
    extensionAudit: extAudit,
    manifestAudit,
    externalAuth,
    panelClickMp4,
    panelClickMp3,
    mp4Path,
    mp3Path,
    ffprobeEvaluation,
    avSyncEvaluation,
    externalRunEvidence,
    certifiedChecks,
  };

  writeJsonReport(outputDir ?? runRoot, 'qa03-report.json', report);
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
      case '--qa03-manifest-path': opts.qa03ManifestPath = next(); break;
      case '--ffmpeg-exe': opts.ffmpegExe = next(); break;
      case '--ffprobe-exe': opts.ffprobeExe = next(); break;
      case '--authorized-external-url': opts.authorizedExternalUrl = next(); break;
      case '--external-media-authorization-file': opts.externalMediaAuthorizationFile = next(); break;
      case '--require-external-extractor': opts.requireExternalExtractor = true; break;
      case '--app-db-path': opts.appDbPath = next(); break;
      case '--browser-user-data-dir': opts.browserUserDataDir = next(); break;
      case '--selectors-file': opts.selectorsFile = next(); break;
      case '--output-dir': opts.outputDir = next(); break;
      case '--max-sync-drift-ms': opts.maxSyncDriftMs = Number(next()); break;
      default: throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  runQa03(parseCliArgs(process.argv.slice(2)))
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exitCode = report.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = EXIT_FAIL;
    });
}
