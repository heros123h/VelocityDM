/**
 * VelocityDM v1.0 Milestone D — Parameterized E2E Product Runtime Gate Entrypoint.
 *
 * Evaluates actual built VelocityDM product artifacts (VelocityDM.exe,
 * velocity-nmh.exe, per-user NSIS Setup.exe, optional sidecars yt-dlp.exe &
 * ffmpeg.exe) together with WXT extension artifacts and explicit stable
 * Chromium/Firefox ID inputs.
 *
 * Strict honesty & fail-closed rules:
 * - NEVER builds, launches, or substitutes fake artifacts to claim pass.
 * - Exits with code 2 (BLOCKED) if required actual product artifacts are missing.
 * - Exits with code 1 (FAIL) if any metadata, execution-level, packer, WXT, or
 *   manifest contract check fails.
 * - Exits with code 0 (PASS) ONLY when all actual product artifacts exist and
 *   every check passes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectWxtExtensionArtifacts,
  planPerUserInstall,
} from '../../installer/nmh-manifest.mjs';
import {
  auditPeFile,
  formatSha256Sums,
} from '../../installer/pe-metadata-audit.mjs';

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_BLOCKED = 2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

function resolveCandidateFile(explicitPath, artifactDir, patterns) {
  if (typeof explicitPath === 'string' && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath.trim());
  }
  if (typeof artifactDir !== 'string' || artifactDir.trim().length === 0) {
    return null;
  }
  const dir = path.resolve(artifactDir.trim());
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return null;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile());
  for (const regex of patterns) {
    const match = entries.find((e) => regex.test(e.name));
    if (match) {
      return path.join(dir, match.name);
    }
  }
  return null;
}

/**
 * Evaluates the full Milestone D product runtime gate.
 */
export function evaluateProductRuntimeGate(options = {}) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    artifactDir = undefined,
    appExePath = undefined,
    nmhExePath = undefined,
    installerExePath = undefined,
    ytDlpExePath = undefined,
    ffmpegExePath = undefined,
    expectedVersion = undefined,
    expectedProductName = 'VelocityDM',
    expectedCopyrightContains = 'MIT',
    browsers = undefined,
    chromiumExtensionIds = undefined,
    firefoxExtensionIds = undefined,
    installDir = 'C:\\Users\\VelocityDMUser\\AppData\\Local\\Programs\\VelocityDM',
    requireSidecars = false,
    outputDir = undefined,
  } = options;

  const extensionRoot = path.join(repoRoot, 'browser-extension');
  const wxtAudit = inspectWxtExtensionArtifacts(extensionRoot);
  const failures = [];
  const missingPrerequisites = [];

  if (!wxtAudit.ok) {
    for (const issue of wxtAudit.issues) {
      failures.push(`WXT artifact error: ${issue}`);
    }
  }

  // Optional manifest plan check when browser/ID inputs are provided
  let manifestPlanSummary = null;
  if (browsers !== undefined) {
    try {
      const chromeTemplateText = fs.readFileSync(
        path.join(repoRoot, 'installer', 'nmh-chrome.json.hbs'),
        'utf8',
      );
      const firefoxTemplateText = fs.readFileSync(
        path.join(repoRoot, 'installer', 'nmh-firefox.json.hbs'),
        'utf8',
      );
      const plan = planPerUserInstall({
        installDir,
        browsers,
        chromiumExtensionIds,
        firefoxExtensionIds,
        chromeTemplateText,
        firefoxTemplateText,
      });

      if (
        plan.browsers.includes('firefox') &&
        wxtAudit.firefoxGeckoId &&
        !plan.manifestFiles
          .find((m) => m.family === 'firefox')
          ?.parsed.allowed_extensions.includes(wxtAudit.firefoxGeckoId)
      ) {
        failures.push(
          `Firefox NMH allowed_extensions does not include WXT built gecko.id "${wxtAudit.firefoxGeckoId}".`,
        );
      }

      manifestPlanSummary = {
        scope: plan.scope,
        hostName: plan.hostName,
        browsers: plan.browsers,
        manifestCount: plan.manifestFiles.length,
        registryKeyCount: plan.registryWrites.length,
      };
    } catch (err) {
      failures.push(`Installer NMH manifest plan error: ${err.message}`);
    }
  }

  // Locate actual Core-supplied product binaries
  const resolvedApp = resolveCandidateFile(appExePath, artifactDir, [/^VelocityDM\.exe$/i]);
  const resolvedNmh = resolveCandidateFile(nmhExePath, artifactDir, [/^velocity-nmh\.exe$/i]);
  const resolvedInstaller = resolveCandidateFile(installerExePath, artifactDir, [
    /setup.*\.exe$/i,
    /installer.*\.exe$/i,
  ]);
  const resolvedYtDlp = resolveCandidateFile(ytDlpExePath, artifactDir, [/^yt-dlp.*\.exe$/i]);
  const resolvedFfmpeg = resolveCandidateFile(ffmpegExePath, artifactDir, [/^ffmpeg.*\.exe$/i]);

  if (!resolvedApp || !fs.existsSync(resolvedApp)) {
    missingPrerequisites.push(
      'Missing actual Core product binary: VelocityDM.exe (--app-exe or --artifact-dir).',
    );
  }
  if (!resolvedNmh || !fs.existsSync(resolvedNmh)) {
    missingPrerequisites.push(
      'Missing actual Core Native Messaging Host binary: velocity-nmh.exe (--nmh-exe or --artifact-dir).',
    );
  }
  if (!resolvedInstaller || !fs.existsSync(resolvedInstaller)) {
    missingPrerequisites.push(
      'Missing actual per-user NSIS installer binary (--installer-exe or --artifact-dir).',
    );
  }
  if (requireSidecars) {
    if (!resolvedYtDlp || !fs.existsSync(resolvedYtDlp)) {
      missingPrerequisites.push(
        'Missing actual Core sidecar binary: yt-dlp.exe (--ytdlp-exe or --artifact-dir).',
      );
    }
    if (!resolvedFfmpeg || !fs.existsSync(resolvedFfmpeg)) {
      missingPrerequisites.push(
        'Missing actual Core sidecar binary: ffmpeg.exe (--ffmpeg-exe or --artifact-dir).',
      );
    }
  }

  if (missingPrerequisites.length > 0) {
    const blockedReport = {
      status: 'BLOCKED',
      exitCode: EXIT_BLOCKED,
      passed: false,
      timestampUtc: new Date().toISOString(),
      wxtArtifacts: wxtAudit,
      manifestPlan: manifestPlanSummary,
      missingPrerequisites,
      failures,
      artifacts: [],
      nextStep:
        'Supply Core v1.0 product artifacts (VelocityDM.exe, velocity-nmh.exe, NSIS setup .exe, and sidecars) then re-run this gate and tests/e2e/verify-product-install.ps1 on scoped host .14.',
    };
    if (outputDir) {
      fs.mkdirSync(outputDir, { recursive: true });
      fs.writeFileSync(
        path.join(outputDir, 'product-gate-report.json'),
        `${JSON.stringify(blockedReport, null, 2)}\n`,
        'utf8',
      );
    }
    return blockedReport;
  }

  // Audit actual product PE binaries
  const artifactAudits = [
    auditPeFile(resolvedApp, {
      role: 'app',
      requireVersionInfo: true,
      requireAsInvoker: true,
      expectedProductName,
      expectedCopyrightContains,
      expectedVersion,
      expectedOriginalFilename: 'VelocityDM.exe',
    }),
    auditPeFile(resolvedNmh, {
      role: 'nmh',
      requireVersionInfo: true,
      requireAsInvoker: true,
      expectedProductName,
      expectedCopyrightContains,
      expectedVersion,
      expectedOriginalFilename: 'velocity-nmh.exe',
    }),
    auditPeFile(resolvedInstaller, {
      role: 'installer',
      requireVersionInfo: true,
      requireAsInvoker: true,
      expectedProductName,
      expectedCopyrightContains,
      expectedVersion,
    }),
  ];

  if (resolvedYtDlp && fs.existsSync(resolvedYtDlp)) {
    artifactAudits.push(
      auditPeFile(resolvedYtDlp, {
        role: 'sidecar-ytdlp',
        requireVersionInfo: false,
        requireAsInvoker: true,
        allowMissingManifest: true,
      }),
    );
  }
  if (resolvedFfmpeg && fs.existsSync(resolvedFfmpeg)) {
    artifactAudits.push(
      auditPeFile(resolvedFfmpeg, {
        role: 'sidecar-ffmpeg',
        requireVersionInfo: false,
        requireAsInvoker: true,
        allowMissingManifest: true,
      }),
    );
  }

  for (const audit of artifactAudits) {
    if (!audit.passed) {
      for (const f of audit.failures) {
        failures.push(`[${audit.artifactName}] ${f}`);
      }
    }
  }

  const passed = failures.length === 0;
  const report = {
    status: passed ? 'PASS' : 'FAIL',
    exitCode: passed ? EXIT_PASS : EXIT_FAIL,
    passed,
    timestampUtc: new Date().toISOString(),
    wxtArtifacts: wxtAudit,
    manifestPlan: manifestPlanSummary,
    missingPrerequisites: [],
    failures,
    artifacts: artifactAudits,
  };

  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(
      path.join(outputDir, 'product-gate-report.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(outputDir, 'SHA256SUMS.txt'),
      formatSha256Sums(artifactAudits),
      'utf8',
    );
  }

  return report;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag ${arg}`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--artifact-dir':
        opts.artifactDir = next();
        break;
      case '--app-exe':
        opts.appExePath = next();
        break;
      case '--nmh-exe':
        opts.nmhExePath = next();
        break;
      case '--installer-exe':
        opts.installerExePath = next();
        break;
      case '--ytdlp-exe':
        opts.ytDlpExePath = next();
        break;
      case '--ffmpeg-exe':
        opts.ffmpegExePath = next();
        break;
      case '--expected-version':
        opts.expectedVersion = next();
        break;
      case '--expected-product-name':
        opts.expectedProductName = next();
        break;
      case '--expected-copyright':
        opts.expectedCopyrightContains = next();
        break;
      case '--browsers':
        opts.browsers = next();
        break;
      case '--chromium-ext-ids':
        opts.chromiumExtensionIds = next();
        break;
      case '--firefox-ext-id':
        opts.firefoxExtensionIds = next();
        break;
      case '--install-dir':
        opts.installDir = next();
        break;
      case '--output-dir':
        opts.outputDir = next();
        break;
      case '--require-sidecars':
        opts.requireSidecars = true;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const report = evaluateProductRuntimeGate(cliOptions);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.exitCode;
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = EXIT_FAIL;
  }
}
