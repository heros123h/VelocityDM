/**
 * VelocityDM v1.0 Unified Integrated Acceptance Suite Entrypoint (QA-01..QA-04).
 *
 * Orchestrates any requested subset of QA-01, QA-02, QA-03, and existing QA-04
 * (`run-product-gate.mjs`) without modifying or breaking installer E2E entrypoints.
 *
 * Exit code contract:
 *   0 = PASS    (Every requested case passed with certified evidence)
 *   1 = FAIL    (At least one requested case failed)
 *   2 = BLOCKED (Zero failures, at least one requested case blocked on missing prerequisites)
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_REPO_ROOT,
  EXIT_BLOCKED,
  EXIT_FAIL,
  EXIT_PASS,
  writeJsonReport,
} from './acceptance-common.mjs';
import { evaluateProductRuntimeGate } from './run-product-gate.mjs';
import { runQa01 } from './run-qa01.mjs';
import { runQa02 } from './run-qa02.mjs';
import { runQa03 } from './run-qa03.mjs';

const __filename = fileURLToPath(import.meta.url);
const SUPPORTED_CASES = ['qa01', 'qa02', 'qa03', 'qa04'];

export function parseRequestedCases(raw = 'qa01,qa02,qa03') {
  const list = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) {
    throw new Error(`--cases must specify at least one of: ${SUPPORTED_CASES.join(', ')}.`);
  }
  const deduped = [];
  for (const c of list) {
    if (!SUPPORTED_CASES.includes(c)) {
      throw new Error(`Unsupported acceptance case "${c}". Supported: ${SUPPORTED_CASES.join(', ')}.`);
    }
    if (!deduped.includes(c)) {
      deduped.push(c);
    }
  }
  return deduped;
}

export async function runAcceptanceSuite(options = {}) {
  const {
    cases = 'qa01,qa02,qa03',
    outputDir = undefined,
    repoRoot = DEFAULT_REPO_ROOT,
  } = options;

  const requestedCases = parseRequestedCases(cases);
  const startedAtUtc = new Date().toISOString();
  const results = {};

  for (const caseKey of requestedCases) {
    const caseOutDir = outputDir ? path.join(path.resolve(outputDir), caseKey) : undefined;
    if (caseKey === 'qa01') {
      results.qa01 = await runQa01({ ...options, repoRoot, outputDir: caseOutDir });
    } else if (caseKey === 'qa02') {
      results.qa02 = await runQa02({ ...options, repoRoot, outputDir: caseOutDir });
    } else if (caseKey === 'qa03') {
      results.qa03 = await runQa03({ ...options, repoRoot, outputDir: caseOutDir });
    } else if (caseKey === 'qa04') {
      results.qa04 = evaluateProductRuntimeGate({
        repoRoot,
        artifactDir: options.artifactDir,
        appExePath: options.appExePath,
        nmhExePath: options.nmhExePath,
        installerExePath: options.installerExePath,
        ytDlpExePath: options.ytDlpExePath,
        ffmpegExePath: options.ffmpegExe,
        expectedVersion: options.expectedVersion,
        browsers: options.browsers,
        chromiumExtensionIds: options.chromiumExtensionIds,
        firefoxExtensionIds: options.firefoxExtensionIds,
        requireSidecars: Boolean(options.requireSidecars),
        outputDir: caseOutDir,
      });
    }
  }

  const statuses = Object.values(results).map((r) => r.status);
  let status;
  let exitCode;
  if (statuses.includes('FAIL')) {
    status = 'FAIL';
    exitCode = EXIT_FAIL;
  } else if (statuses.includes('BLOCKED')) {
    status = 'BLOCKED';
    exitCode = EXIT_BLOCKED;
  } else if (statuses.length > 0 && statuses.every((s) => s === 'PASS')) {
    status = 'PASS';
    exitCode = EXIT_PASS;
  } else {
    status = 'FAIL';
    exitCode = EXIT_FAIL;
  }

  const summary = {
    suite: 'VelocityDM-Integrated-Runtime-Acceptance',
    status,
    exitCode,
    passed: status === 'PASS',
    requestedCases,
    startedAtUtc,
    finishedAtUtc: new Date().toISOString(),
    results,
  };

  writeJsonReport(outputDir, 'acceptance-suite-report.json', summary);
  return summary;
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
      case '--cases': opts.cases = next(); break;
      case '--artifact-dir': opts.artifactDir = next(); break;
      case '--app-exe': opts.appExePath = next(); break;
      case '--expected-app-sha256': opts.expectedAppSha256 = next(); break;
      case '--nmh-exe': opts.nmhExePath = next(); break;
      case '--expected-nmh-sha256': opts.expectedNmhSha256 = next(); break;
      case '--installer-exe': opts.installerExePath = next(); break;
      case '--artifact-hashes-file': opts.artifactHashesFile = next(); break;
      case '--extension-dir': opts.extensionDir = next(); break;
      case '--chromium-exe': opts.chromiumExe = next(); break;
      case '--browser': opts.browserId = next().toLowerCase(); break;
      case '--browsers': opts.browsers = next(); break;
      case '--chromium-ext-ids': opts.chromiumExtensionIds = next(); break;
      case '--firefox-ext-id': opts.firefoxExtensionIds = next(); break;
      case '--expected-version': opts.expectedVersion = next(); break;
      case '--devtools-dir': opts.devtoolsDir = next(); break;
      case '--qa01-origin-path': opts.qa01OriginPath = next(); break;
      case '--qa02-origin-path': opts.qa02OriginPath = next(); break;
      case '--qa03-manifest-path': opts.qa03ManifestPath = next(); break;
      case '--ffmpeg-exe': opts.ffmpegExe = next(); break;
      case '--ffprobe-exe': opts.ffprobeExe = next(); break;
      case '--ytdlp-exe': opts.ytDlpExePath = next(); break;
      case '--authorized-external-url': opts.authorizedExternalUrl = next(); break;
      case '--external-media-authorization-file': opts.externalMediaAuthorizationFile = next(); break;
      case '--require-external-extractor': opts.requireExternalExtractor = true; break;
      case '--require-sidecars': opts.requireSidecars = true; break;
      case '--app-db-path': opts.appDbPath = next(); break;
      case '--browser-user-data-dir': opts.browserUserDataDir = next(); break;
      case '--selectors-file': opts.selectorsFile = next(); break;
      case '--output-dir': opts.outputDir = next(); break;
      case '--stop-target-percent': opts.stopTargetPercent = Number(next()); break;
      case '--stop-tolerance-percent': opts.stopTolerancePercent = Number(next()); break;
      case '--max-dialog-latency-ms': opts.maxDialogLatencyMs = Number(next()); break;
      case '--max-sync-drift-ms': opts.maxSyncDriftMs = Number(next()); break;
      case '--python-exe': opts.pythonExe = next(); break;
      default: throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  runAcceptanceSuite(parseCliArgs(process.argv.slice(2)))
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exitCode = report.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = EXIT_FAIL;
    });
}
