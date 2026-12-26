/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — Deterministic
 * Harness Regression & Fail-Closed Contract Test Suite (QA-01..QA-03).
 *
 * Runs with zero external dependencies via:
 *   node --test tests/e2e/runtime-acceptance.test.mjs
 *
 * Strictly deterministic & honest:
 * - NEVER fakes product binaries or placeholders to claim runtime PASS.
 * - Verifies explicit BLOCKED (exit 2) and FAIL (exit 1) contracts across
 *   binary SHA-256 pinning, DB isolation, personal profile refusal,
 *   parameterizable EN/VI selectors, QA-01 range concurrency / work stealing /
 *   persisted offset resume, QA-02 <250ms latency / cookie-leakage / fail-open,
 *   QA-03 HLS non-DRM / FFprobe / flash-vs-tone A/V sync DSP / external auth,
 *   read-only SQLite normalization, PowerShell 5.1 UIA script hygiene, and
 *   preservation of existing Milestone D / QA-04 entrypoints.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertIsolatedProfileDir,
  assertLoopbackUrl,
  checkAppDbAbsentBeforeStart,
  checkTargetFileAbsentBeforeStart,
  computeFileSha256Streaming,
  DEFAULT_SELECTORS,
  evaluateAcceptanceVerdict,
  EXIT_BLOCKED,
  EXIT_FAIL,
  EXIT_PASS,
  getDefaultDownloadsDir,
  isDrmOrProtectedMusicUrl,
  loadSelectors,
  matchesComboBoxOption,
  matchesDisplayedSizeText,
  matchesExactUiLabel,
  normalizeSqliteEvidenceTables,
  parseArtifactHashesContent,
  readSqliteEvidenceReadOnly,
  redactSensitiveEvidence,
  resolveAndValidateQa01OutputPath,
  resolveExpectedFixtureFileName,
  selectExactModalControl,
  validateExternalMediaAuthorization,
  validateReportedSaveDir,
  verifyBuiltWxtChromiumExtension,
  verifyPinnedProductBinary,
} from './acceptance-common.mjs';
import {
  compareAvSyncMarkers,
  detectFlashOnsetsFromLumaSeries,
  detectToneOnsetsFromPcmS16Le,
  evaluateQa03FfprobeOutputs,
  parseFfprobeJson,
  parseSignalstatsMetadataOutput,
} from './media-sync-verify.mjs';
import {
  analyzeQa01OriginEvents,
  analyzeQa02OriginEvents,
  evaluateQa02DialogLatency,
  evaluateQa02HandoffAndFailOpen,
  evaluateStopTolerance,
  parseNdjsonLine,
  QA01_DEFAULT_EXPECTED_BYTES,
  validateQa03HlsManifest,
} from './origin-evidence.mjs';
import { runAcceptanceSuite } from './run-acceptance-suite.mjs';
import { resolveSession2ResumeFileName, runQa01 } from './run-qa01.mjs';
import { runQa02, verifyInstalledNmhManifest } from './run-qa02.mjs';
import { runQa03, verifyQa03InstalledBinaries } from './run-qa03.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdm-e2e-unit-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdm-e2e-unit-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// 1. Fail-Closed Binary Hash Pinning, DB Isolation & Personal Profile Guards
// ===========================================================================
test('binary hash pinning blocks on missing binary/pin and fails on hash mismatch or non-PE fake', () => {
  withTempDir((tmp) => {
    // Missing binary -> BLOCKED
    const missing = verifyPinnedProductBinary({
      role: 'app',
      filePath: path.join(tmp, 'VelocityDM.exe'),
      expectedSha256: 'a'.repeat(64),
    });
    assert.equal(missing.status, 'BLOCKED');
    assert.ok(missing.missingPrerequisites.some((m) => m.includes('does not exist')));

    // Existing file without hash pin -> BLOCKED
    const fakePath = path.join(tmp, 'VelocityDM.exe');
    fs.writeFileSync(fakePath, Buffer.from('not-a-real-pe-stub'));
    const noPin = verifyPinnedProductBinary({
      role: 'app',
      filePath: fakePath,
      expectedSha256: undefined,
      requireHashPin: true,
    });
    assert.equal(noPin.status, 'BLOCKED');
    assert.ok(noPin.missingPrerequisites.some((m) => m.includes('Missing pinned SHA-256')));

    // Wrong hash pin -> FAIL
    const wrongHash = verifyPinnedProductBinary({
      role: 'app',
      filePath: fakePath,
      expectedSha256: '0'.repeat(64),
      auditPe: false,
    });
    assert.equal(wrongHash.status, 'FAIL');
    assert.ok(wrongHash.failures.some((f) => f.includes('SHA-256 pin mismatch')));

    // Exact hash pin on non-PE fake file with auditPe:true -> FAIL (rejects stubs)
    const actualSha = crypto.createHash('sha256').update('not-a-real-pe-stub').digest('hex');
    const nonPe = verifyPinnedProductBinary({
      role: 'app',
      filePath: fakePath,
      expectedSha256: actualSha,
      auditPe: true,
    });
    assert.equal(nonPe.status, 'FAIL');
    assert.ok(nonPe.failures.some((f) => f.includes('Invalid PE')));

    // SHA256SUMS.txt parsing supports both asterisk & space formats and JSON maps
    const parsedSums = parseArtifactHashesContent(
      `${actualSha} *VelocityDM.exe\n${'b'.repeat(64)}  velocity-nmh.exe\n`,
    );
    assert.equal(parsedSums.get('velocitydm.exe'), actualSha);
    assert.equal(parsedSums.get('velocity-nmh.exe'), 'b'.repeat(64));
  });
});

test('DB isolation guard blocks without touching pre-existing velocitydm.sqlite3 and rejects personal browser profiles', () => {
  withTempDir((tmp) => {
    const cleanDb = path.join(tmp, 'org.velocitydm.app', 'velocitydm.sqlite3');
    assert.equal(checkAppDbAbsentBeforeStart(cleanDb).isolated, true);

    fs.mkdirSync(path.dirname(cleanDb), { recursive: true });
    fs.writeFileSync(cleanDb, 'PREEXISTING-USER-DB');
    const blocked = checkAppDbAbsentBeforeStart(cleanDb);
    assert.equal(blocked.isolated, false);
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(fs.readFileSync(cleanDb, 'utf8'), 'PREEXISTING-USER-DB');
  });

  // Personal browser profiles must ALWAYS be refused
  for (const personalPath of [
    'C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data',
    'C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default',
    'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data',
    'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data',
    'C:\\Users\\Alice\\AppData\\Local\\CocCoc\\Browser\\User Data',
    'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\abc.default',
  ]) {
    assert.throws(
      () => assertIsolatedProfileDir(personalPath),
      /Refusing to use personal browser profile/,
      `Expected personal profile refusal for ${personalPath}`,
    );
  }

  // Unique temp isolated profile succeeds
  assert.ok(assertIsolatedProfileDir('C:\\Temp\\velocitydm-e2e-isolated-profile-123').includes('velocitydm-e2e-isolated-profile-123'));
});

test('built WXT MV3 extension artifact check passes against real repo build and loopback guard rejects non-loopback', () => {
  const ext = verifyBuiltWxtChromiumExtension(undefined, REPO_ROOT);
  assert.equal(ext.status, 'OK', `Unexpected WXT failures: ${ext.failures.join('; ')}`);
  assert.equal(ext.manifest.manifest_version, 3);
  assert.ok(ext.fileHashes['manifest.json']);
  assert.ok(ext.fileHashes['background.js']);

  assert.equal(assertLoopbackUrl('http://127.0.0.1:45123/file.bin').hostname, '127.0.0.1');
  assert.equal(assertLoopbackUrl('http://localhost:8080/test.zip').hostname, 'localhost');
  assert.throws(() => assertLoopbackUrl('https://example.com/file.bin'), /must be loopback/);
  assert.throws(() => assertLoopbackUrl('file:///C:/test.bin'), /must use http or https/);
});

// ===========================================================================
// 2. Parameterizable EN/VI Selectors & Central Fail-Closed Verdict Engine
// ===========================================================================
test('parameterizable EN/VI selectors load defaults and merge validated overrides', () => {
  const defaults = loadSelectors();
  assert.ok(defaults.addButton.includes('Add'));
  assert.ok(defaults.addButton.includes('Thêm'));
  assert.ok(defaults.urlInput.includes('Download address (URL)'));
  assert.ok(defaults.checkLinkButton.includes('Check link'));
  assert.ok(defaults.downloadNowButton.includes('Download now'));
  assert.ok(defaults.resumeButton.includes('Resume'));
  assert.ok(defaults.resumeButton.includes('Tiếp tục'));

  withTempDir((tmp) => {
    const overrideFile = path.join(tmp, 'custom-selectors.json');
    fs.writeFileSync(
      overrideFile,
      JSON.stringify({ addButton: ['+ Custom Add'], resumeButton: ['Tiếp tục tải'] }),
      'utf8',
    );
    const merged = loadSelectors(overrideFile);
    assert.deepEqual(merged.addButton, ['+ Custom Add']);
    assert.deepEqual(merged.resumeButton, ['Tiếp tục tải']);
    assert.deepEqual(merged.checkLinkButton, [...DEFAULT_SELECTORS.checkLinkButton]);

    const badFile = path.join(tmp, 'bad-selectors.json');
    fs.writeFileSync(badFile, JSON.stringify({ unknownControl: ['Foo'] }), 'utf8');
    assert.throws(() => loadSelectors(badFile), /Unknown selector key/);
  });
});

test('central verdict engine never returns PASS when prerequisites missing, failures present, or checks uncertified', () => {
  const blocked = evaluateAcceptanceVerdict({
    missingPrerequisites: ['Missing VelocityDM.exe'],
    failures: [],
    certifiedChecks: { a: false },
    requiredCertifiedChecks: ['a'],
  });
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.exitCode, EXIT_BLOCKED);
  assert.equal(blocked.passed, false);

  const uncertifiedFail = evaluateAcceptanceVerdict({
    missingPrerequisites: [],
    failures: [],
    certifiedChecks: { a: true, b: false },
    requiredCertifiedChecks: ['a', 'b'],
  });
  assert.equal(uncertifiedFail.status, 'FAIL');
  assert.equal(uncertifiedFail.exitCode, EXIT_FAIL);

  const emptyChecksFail = evaluateAcceptanceVerdict({
    missingPrerequisites: [],
    failures: [],
    certifiedChecks: {},
    requiredCertifiedChecks: [],
  });
  assert.equal(emptyChecksFail.status, 'FAIL');

  const pass = evaluateAcceptanceVerdict({
    missingPrerequisites: [],
    failures: [],
    certifiedChecks: { a: true, b: true },
    requiredCertifiedChecks: ['a', 'b'],
  });
  assert.equal(pass.status, 'PASS');
  assert.equal(pass.exitCode, EXIT_PASS);
  assert.equal(pass.passed, true);
});

// ===========================================================================
// 3. QA-01 Origin NDJSON Concurrency, Work Stealing, Stop Tolerance & Resume
// ===========================================================================
test('QA-01 origin analyzer proves 8 concurrent initial ranges, work stealing, and persisted offset resume', () => {
  const totalBytes = QA01_DEFAULT_EXPECTED_BYTES; // 512,000,000
  const baseSeg = 64_000_000;
  const sha = 'a'.repeat(64);

  const events = [
    parseNdjsonLine(JSON.stringify({
      event: 'ready',
      url: 'http://127.0.0.1:41001/payload.bin',
      sha256: sha,
      bytes: totalBytes,
      baseSegmentBytes: baseSeg,
    })),
  ];

  // Phase 1: 8 initial concurrent ranges [0..63999999], ..., [448000000..511999999]
  for (let i = 0; i < 8; i += 1) {
    const start = i * baseSeg;
    const end = (i + 1) * baseSeg - 1;
    events.push(parseNdjsonLine(JSON.stringify({
      event: 'request',
      start,
      end,
      active: i + 1,
      highestConcurrency: i + 1,
    })));
  }
  // Segment 0 finishes fast and steals the upper half of slow segment 7
  events.push(parseNdjsonLine(JSON.stringify({
    event: 'close',
    start: 0,
    end: 63_999_999,
    active: 7,
    highestConcurrency: 8,
  })));
  events.push(parseNdjsonLine(JSON.stringify({
    event: 'request',
    start: 480_000_000,
    end: 511_999_999,
    active: 8,
    highestConcurrency: 8,
  })));

  const phase1EndEventIndex = events.length - 1;

  // Checkpoint 1 persisted SQLite segments around ~45% progress
  const checkpoint1Segments = [
    { segmentIndex: 0, startByte: 0, currentByte: 64_000_000, endByte: 63_999_999, state: 'completed' },
    { segmentIndex: 1, startByte: 64_000_000, currentByte: 100_000_000, endByte: 127_999_999, state: 'paused' },
    { segmentIndex: 2, startByte: 128_000_000, currentByte: 165_000_000, endByte: 191_999_999, state: 'paused' },
    { segmentIndex: 3, startByte: 192_000_000, currentByte: 225_000_000, endByte: 255_999_999, state: 'paused' },
  ];

  // Phase 2: post-resume Range requests starting from persisted offsets
  events.push(parseNdjsonLine(JSON.stringify({
    event: 'request',
    start: 100_000_000,
    end: 127_999_999,
    active: 3,
    highestConcurrency: 8,
  })));
  events.push(parseNdjsonLine(JSON.stringify({
    event: 'request',
    start: 165_000_000,
    end: 191_999_999,
    active: 3,
    highestConcurrency: 8,
  })));

  const good = analyzeQa01OriginEvents(events, {
    phase1EndEventIndex,
    checkpoint1Segments,
  });
  assert.equal(good.passed, true, `Unexpected QA-01 analysis failures: ${good.failures.join('; ')}`);
  assert.equal(good.highestConcurrency, 8);
  assert.equal(good.initialRangeCount, 8);
  assert.equal(good.workStealingObserved, true);
  assert.equal(good.resumeFromPersistedOffsetsVerified, true);

  // Negative 1: Phase 2 restarts from byte 0 (violates persisted offsets) -> FAIL
  const badRestartEvents = [
    ...events.slice(0, phase1EndEventIndex + 1),
    parseNdjsonLine(JSON.stringify({ event: 'request', start: 0, end: 63_999_999, active: 1, highestConcurrency: 8 })),
  ];
  const badRestart = analyzeQa01OriginEvents(badRestartEvents, {
    phase1EndEventIndex,
    checkpoint1Segments,
  });
  assert.equal(badRestart.passed, false);
  assert.equal(badRestart.resumeFromPersistedOffsetsVerified, false);

  // Negative 2: No work stealing and concurrency < 8 -> FAIL
  const lowConcEvents = events.slice(0, 5);
  const lowConc = analyzeQa01OriginEvents(lowConcEvents);
  assert.equal(lowConc.passed, false);
  assert.equal(lowConc.workStealingObserved, false);
  assert.ok(lowConc.failures.some((f) => f.includes('highestConcurrency')));

  // Stop tolerance recording & boundary checks
  assert.equal(evaluateStopTolerance({ observedPercent: 45, targetPercent: 45, tolerancePercent: 10 }).withinTolerance, true);
  assert.equal(evaluateStopTolerance({ observedPercent: 35, targetPercent: 45, tolerancePercent: 10 }).withinTolerance, true);
  assert.equal(evaluateStopTolerance({ observedPercent: 55, targetPercent: 45, tolerancePercent: 10 }).withinTolerance, true);
  assert.equal(evaluateStopTolerance({ observedPercent: 12, targetPercent: 45, tolerancePercent: 10 }).withinTolerance, false);
  assert.equal(evaluateStopTolerance({ observedPercent: 80, targetPercent: 45, tolerancePercent: 10 }).withinTolerance, false);
});

// ===========================================================================
// 4. QA-02 Latency (<250ms), Origin Cookie-Leak Guard, Size Match & Fail-Open
// ===========================================================================
test('QA-02 enforces <250ms latency SLA, zero cookie leakage, size matching, and fail-open invariants', () => {
  // Latency SLA strictly < 250ms
  const fast = evaluateQa02DialogLatency({
    browserClickEpochMs: 1_700_000_000_000,
    dialogVisibleEpochMs: 1_700_000_000_142,
  });
  assert.equal(fast.passed, true);
  assert.equal(fast.clickToDialogMs, 142);

  const boundarySlow = evaluateQa02DialogLatency({
    browserClickEpochMs: 1_700_000_000_000,
    dialogVisibleEpochMs: 1_700_000_000_250,
  });
  assert.equal(boundarySlow.passed, false);

  const negativeTiming = evaluateQa02DialogLatency({
    browserClickEpochMs: 1_700_000_000_500,
    dialogVisibleEpochMs: 1_700_000_000_100,
  });
  assert.equal(negativeTiming.passed, false);

  const missingTiming = evaluateQa02DialogLatency({
    browserClickEpochMs: 1_700_000_000_000,
    dialogVisibleEpochMs: null,
  });
  assert.equal(missingTiming.passed, false);
  assert.equal(missingTiming.certified, false);

  // Origin NDJSON analysis: clean events pass, cookie leakage fails
  const cleanOriginEvents = [
    parseNdjsonLine(JSON.stringify({
      event: 'ready',
      url: 'http://127.0.0.1:42002/archive.zip',
      name: 'archive.zip',
      bytes: 10_485_760,
      sha256: 'b'.repeat(64),
    })),
    parseNdjsonLine(JSON.stringify({ event: 'authorized', timestampMs: 1_700_000_000_200 })),
    parseNdjsonLine(JSON.stringify({ event: 'closed', timestampMs: 1_700_000_000_850 })),
  ];
  const cleanAnalysis = analyzeQa02OriginEvents(cleanOriginEvents, {
    knownSyntheticCookieValues: ['SYNTH_SECRET_TOKEN_999'],
  });
  assert.equal(cleanAnalysis.passed, true, `Unexpected QA-02 origin errors: ${cleanAnalysis.failures.join('; ')}`);

  const leakedEvents = [
    ...cleanOriginEvents,
    parseNdjsonLine(JSON.stringify({ event: 'authorized', timestampMs: 1_700_000_000_900, note: 'SYNTH_SECRET_TOKEN_999' })),
  ];
  const leakAnalysis = analyzeQa02OriginEvents(leakedEvents, {
    knownSyntheticCookieValues: ['SYNTH_SECRET_TOKEN_999'],
  });
  assert.equal(leakAnalysis.passed, false);
  assert.ok(leakAnalysis.cookieLeakCount > 0);

  // Redaction utility scrubs cookie fields & known secrets
  const redacted = redactSensitiveEvidence(
    { headers: { Cookie: 'sid=topsecret', Referer: 'http://127.0.0.1/' }, msg: 'token=SYNTH_SECRET_TOKEN_999' },
    ['SYNTH_SECRET_TOKEN_999'],
  );
  assert.equal(redacted.headers.Cookie, '[REDACTED]');
  assert.equal(redacted.msg, 'token=[REDACTED]');

  // Independent size matcher
  assert.equal(matchesDisplayedSizeText('10.0 MB', 10_485_760), true);
  assert.equal(matchesDisplayedSizeText('10.49 MB', 10_485_760), true);
  assert.equal(matchesDisplayedSizeText('10485760 bytes', 10_485_760), true);
  assert.equal(matchesDisplayedSizeText('99.0 MB', 10_485_760), false);

  // Handoff + fail-open matrix
  assert.equal(
    evaluateQa02HandoffAndFailOpen({
      connectedHandoffAccepted: true,
      connectedRequestIdMatched: true,
      connectedBrowserDownloadCancelled: true,
      connectedAppDownloadSha256Matches: true,
      connectedNameMatches: true,
      connectedSizeMatches: true,
      disconnectedHostConfirmedOffline: true,
      disconnectedBrowserDownloadCompleted: true,
      disconnectedBrowserFileSha256Matches: true,
      disconnectedDialogAppeared: false,
    }).passed,
    true,
  );
  assert.equal(
    evaluateQa02HandoffAndFailOpen({
      connectedHandoffAccepted: true,
      connectedRequestIdMatched: true,
      connectedBrowserDownloadCancelled: true,
      connectedAppDownloadSha256Matches: true,
      connectedNameMatches: true,
      connectedSizeMatches: true,
      disconnectedHostConfirmedOffline: true,
      disconnectedBrowserDownloadCompleted: false,
      disconnectedBrowserFileSha256Matches: false,
      disconnectedDialogAppeared: false,
    }).passed,
    false,
  );

  // NMH manifest verifier rejects mismatched extension origin
  withTempDir((tmp) => {
    const manifestPath = path.join(tmp, 'org.velocitydm.nmh.chromium.json');
    const nmhPath = path.join(tmp, 'velocity-nmh.exe');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        name: 'org.velocitydm.nmh',
        description: 'VelocityDM Native Messaging Host',
        path: nmhPath,
        type: 'stdio',
        allowed_origins: ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/'],
      }),
    );
    assert.equal(
      verifyInstalledNmhManifest({
        manifestPath,
        expectedNmhExePath: nmhPath,
        extensionId: 'abcdefghijklmnopabcdefghijklmnop',
      }).ok,
      true,
    );
    assert.equal(
      verifyInstalledNmhManifest({
        manifestPath,
        expectedNmhExePath: nmhPath,
        extensionId: 'ponmlkjihgfedcbaponmlkjihgfedcba',
      }).ok,
      false,
    );
  });
});

// ===========================================================================
// 5. QA-03 HLS Non-DRM Validation, FFprobe, Flash/Tone Sync DSP & External Auth
// ===========================================================================
test('QA-03 validates non-DRM 1080p+720p HLS manifests and rejects DRM directives', () => {
  const validMaster = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
    '1080p/playlist.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
    '720p/playlist.m3u8',
  ].join('\n');
  const ok = validateQa03HlsManifest(validMaster);
  assert.equal(ok.valid, true);
  assert.equal(ok.has1080p, true);
  assert.equal(ok.has720p, true);

  const drmMaster = `${validMaster}\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://license.widevine.com/key"`;
  const drmRes = validateQa03HlsManifest(drmMaster);
  assert.equal(drmRes.valid, false);
  assert.ok(drmRes.failures.some((f) => f.includes('EXT-X-KEY')));
});

test('QA-03 FFprobe evaluator and flash-vs-tone A/V sync DSP pass on synced signals and fail on drift or empty markers', () => {
  const mp4Probe = parseFfprobeJson({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10.02', size: '4500000' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, duration: '10.00' },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '10.02' },
    ],
  });
  const mp3Probe = parseFfprobeJson({
    format: { format_name: 'mp3', duration: '10.05', size: '320000' },
    streams: [
      { index: 0, codec_type: 'audio', codec_name: 'mp3', sample_rate: '48000', channels: 2, duration: '10.05' },
    ],
  });
  assert.equal(evaluateQa03FfprobeOutputs({ mp4Probe, mp3Probe }).passed, true);

  // Reject 720p MP4 when 1080p required
  const mp4720 = parseFfprobeJson({
    format: { format_name: 'mp4', duration: '10.00', size: '2000000' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, duration: '10.00' },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '10.00' },
    ],
  });
  assert.equal(evaluateQa03FfprobeOutputs({ mp4Probe: mp4720, mp3Probe }).passed, false);

  // Synthesize FFmpeg signalstats luma series with flashes at 1.000s, 3.000s, 5.000s
  const signalLines = [];
  for (let frameIdx = 0; frameIdx < 180; frameIdx += 1) {
    const ptsSec = frameIdx / 30;
    const isFlash =
      (ptsSec >= 1.0 && ptsSec < 1.1) ||
      (ptsSec >= 3.0 && ptsSec < 3.1) ||
      (ptsSec >= 5.0 && ptsSec < 5.1);
    signalLines.push(`frame:${frameIdx} pts:${frameIdx * 1000} pts_time:${ptsSec.toFixed(4)}`);
    signalLines.push(`lavfi.signalstats.YAVG=${isFlash ? '235.0' : '18.5'}`);
  }
  const parsedFrames = parseSignalstatsMetadataOutput(signalLines.join('\n'));
  const flashes = detectFlashOnsetsFromLumaSeries(parsedFrames);
  assert.deepEqual(flashes.onsetMs, [1000, 3000, 5000]);

  // Synthesize 6 seconds of 48kHz 16-bit LE mono PCM with 1kHz sine bursts at +15ms offset (in sync)
  const sampleRate = 48_000;
  const buildTonePcm = (offsetMs) => {
    const buf = Buffer.alloc(sampleRate * 6 * 2);
    for (const baseMs of [1000, 3000, 5000]) {
      const startSample = Math.round(((baseMs + offsetMs) / 1000) * sampleRate);
      const durSamples = Math.round(0.1 * sampleRate);
      for (let i = 0; i < durSamples; i += 1) {
        const sample = Math.round(Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * 24000);
        buf.writeInt16LE(sample, (startSample + i) * 2);
      }
    }
    return buf;
  };

  const syncedTones = detectToneOnsetsFromPcmS16Le(buildTonePcm(15), sampleRate);
  const syncedResult = compareAvSyncMarkers(flashes.onsetMs, syncedTones.onsetMs, { maxSyncDriftMs: 80 });
  assert.equal(syncedResult.passed, true, `Unexpected sync failure: ${syncedResult.failures.join('; ')}`);
  assert.equal(syncedResult.matchedPairCount, 3);
  assert.ok(syncedResult.maxAbsSyncDriftMs <= 25);

  // Desynchronized (+180ms drift) MUST FAIL
  const driftedTones = detectToneOnsetsFromPcmS16Le(buildTonePcm(180), sampleRate);
  const driftedResult = compareAvSyncMarkers(flashes.onsetMs, driftedTones.onsetMs, { maxSyncDriftMs: 80 });
  assert.equal(driftedResult.passed, false);
  assert.ok(driftedResult.maxAbsSyncDriftMs >= 160);

  // Silent PCM (zero markers) MUST FAIL (never pass on empty markers)
  const silentTones = detectToneOnsetsFromPcmS16Le(Buffer.alloc(sampleRate * 2 * 2), sampleRate);
  assert.equal(compareAvSyncMarkers(flashes.onsetMs, silentTones.onsetMs).passed, false);
});

test('QA-03 external extractor policy blocks missing authorization and rejects DRM/protected music URLs', () => {
  // DRM & protected music URLs -> FAIL immediately
  for (const badUrl of [
    'https://open.spotify.com/track/12345',
    'https://music.apple.com/us/album/example/123',
    'https://www.netflix.com/watch/12345',
    'https://cdn.example.org/widevine/license/token',
  ]) {
    assert.equal(isDrmOrProtectedMusicUrl(badUrl), true);
    const res = validateExternalMediaAuthorization({ url: badUrl });
    assert.equal(res.status, 'FAIL');
  }

  // Required external extractor without URL -> BLOCKED
  const reqMissing = validateExternalMediaAuthorization({ requireExternalExtractor: true });
  assert.equal(reqMissing.status, 'BLOCKED');

  // Authorized URL without attestation file -> BLOCKED
  const noAttest = validateExternalMediaAuthorization({
    url: 'https://media.example.org/user-owned/clip.mp4',
  });
  assert.equal(noAttest.status, 'BLOCKED');

  // Valid non-DRM user-owned attestation -> OK
  withTempDir((tmp) => {
    const authFile = path.join(tmp, 'auth.json');
    const url = 'https://media.example.org/user-owned/clip.mp4';
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        authorizedBy: 'qa-operator',
        mediaOwner: 'VelocityDM Test Owner',
        url,
        nonDrmConfirmed: true,
        nonProtectedMusicConfirmed: true,
        timestampUtc: '2026-12-26T00:00:00Z',
      }),
    );
    const ok = validateExternalMediaAuthorization({ url, authorizationFilePath: authFile });
    assert.equal(ok.status, 'OK');
  });
});

// ===========================================================================
// 6. Read-Only SQLite Normalization & Non-Creating Missing DB Guard
// ===========================================================================
test('read-only SQLite reader refuses to create missing DB and normalizes multi-schema tables', async () => {
  await withTempDirAsync(async (tmp) => {
    const missingDb = path.join(tmp, 'does-not-exist.sqlite3');
    const res = await readSqliteEvidenceReadOnly(missingDb);
    assert.equal(res.ok, false);
    assert.equal(fs.existsSync(missingDb), false, 'Read-only SQLite must NEVER create missing DB files');

    // Streaming file SHA-256 verification
    const sampleFile = path.join(tmp, 'sample.bin');
    const content = Buffer.from('velocitydm-streaming-digest-test');
    fs.writeFileSync(sampleFile, content);
    const digest = await computeFileSha256Streaming(sampleFile);
    assert.equal(digest.sizeBytes, content.length);
    assert.equal(digest.sha256, crypto.createHash('sha256').update(content).digest('hex'));
  });

  const normalized = normalizeSqliteEvidenceTables({
    tables: {
      downloads: [
        {
          id: 'dl-1',
          url: 'http://127.0.0.1:41001/payload.bin',
          file_name: 'payload.bin',
          save_dir: 'C:\\Temp\\dl',
          status: 'paused',
          total_bytes: 512_000_000,
          downloaded_bytes: 230_000_000,
          resumable: 1,
        },
      ],
      download_segments: [
        {
          download_id: 'dl-1',
          segment_index: 0,
          start_byte: 0,
          current_byte: 64_000_000,
          end_byte: 63_999_999,
          state: 'completed',
        },
      ],
    },
  });
  assert.equal(normalized.downloads.length, 1);
  assert.equal(normalized.downloads[0].downloadedBytes, 230_000_000);
  assert.equal(normalized.segments.length, 1);
  assert.equal(normalized.segments[0].currentByte, 64_000_000);
});

// ===========================================================================
// 7. End-to-End BLOCKED Behavior When Real Artifacts Are Absent (Zero Fake PASS)
// ===========================================================================
test('runQa01, runQa02, runQa03, and runAcceptanceSuite return explicit BLOCKED (exit 2) when real artifacts are absent', async () => {
  await withTempDirAsync(async (tmp) => {
    const cleanDb = path.join(tmp, 'clean-db', 'velocitydm.sqlite3');

    const r1 = await runQa01({ appDbPath: cleanDb });
    assert.equal(r1.status, 'BLOCKED');
    assert.equal(r1.exitCode, EXIT_BLOCKED);
    assert.equal(r1.passed, false);

    const r2 = await runQa02({ appDbPath: cleanDb });
    assert.equal(r2.status, 'BLOCKED');
    assert.equal(r2.exitCode, EXIT_BLOCKED);
    assert.equal(r2.passed, false);

    const r3 = await runQa03({ appDbPath: cleanDb });
    assert.equal(r3.status, 'BLOCKED');
    assert.equal(r3.exitCode, EXIT_BLOCKED);
    assert.equal(r3.passed, false);

    const suite = await runAcceptanceSuite({
      cases: 'qa01,qa02,qa03,qa04',
      appDbPath: cleanDb,
      browsers: 'chrome,firefox',
      chromiumExtensionIds: 'abcdefghijklmnopabcdefghijklmnop',
      firefoxExtensionIds: 'velocitydm@velocitydm.org',
    });
    assert.equal(suite.status, 'BLOCKED');
    assert.equal(suite.exitCode, EXIT_BLOCKED);
    assert.equal(suite.passed, false);
    assert.equal(suite.results.qa01.status, 'BLOCKED');
    assert.equal(suite.results.qa02.status, 'BLOCKED');
    assert.equal(suite.results.qa03.status, 'BLOCKED');
    assert.equal(suite.results.qa04.status, 'BLOCKED');
  });
});

// ===========================================================================
// 8. PowerShell 5.1 UIA Driver Hygiene & Milestone D Entrypoint Preservation
// ===========================================================================
test('win-uia-driver.ps1 enforces PS 5.1 syntax, exact TargetPid stop guard, and preserves D installer E2E entrypoints', () => {
  const uiaSrc = fs.readFileSync(path.join(__dirname, 'win-uia-driver.ps1'), 'utf8');
  const codeOnly = uiaSrc
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

  // Must NEVER use global Stop-Process -Name (only exact -Id $TargetPid)
  assert.doesNotMatch(codeOnly, /Stop-Process\s+-Name\b/i);
  assert.match(codeOnly, /Stop-Process\s+-Id\s+\$TargetPid\b/);

  // Must NEVER mutate registry or Windows Defender / security settings
  assert.doesNotMatch(codeOnly, /Set-MpPreference|Add-MpPreference|Set-ItemProperty\s+.*HKCU|HKLM/i);

  // Must NOT contain PowerShell 7-only null-coalescing or bash && chaining in PowerShell code
  // (excluding embedded C# snippet inside @" ... "@)
  const withoutCSharp = codeOnly.replace(/@"[\s\S]*?"@/g, '');
  assert.doesNotMatch(withoutCSharp, /\?\?/);
  assert.doesNotMatch(withoutCSharp, /&&/);

  // Existing Milestone D / QA-04 E2E entrypoints remain present and intact
  for (const existingFile of [
    'installer-contract.test.mjs',
    'run-product-gate.mjs',
    'verify-product-install.ps1',
  ]) {
    assert.equal(fs.existsSync(path.join(__dirname, existingFile)), true, `Missing preserved Milestone D entrypoint: ${existingFile}`);
  }
});

// ===========================================================================
// 9. Production AddDownloadWindow Exact-Selector & Real Downloads Guard Regression
// ===========================================================================
test('production AddDownloadWindow exact selectors exclude dashboard Add download and enforce exact EN/VI control types', () => {
  const defaults = loadSelectors();

  // Exact production AddDownloadWindow labels (EN + VI)
  assert.deepEqual(defaults.urlInput, ['Download address (URL)', 'Địa chỉ tải xuống (URL)']);
  assert.ok(defaults.checkLinkButton.includes('Check link'));
  assert.ok(defaults.checkLinkButton.includes('Kiểm tra liên kết'));
  assert.deepEqual(defaults.whenAddedSelect, ['When added', 'Khi thêm']);
  assert.deepEqual(defaults.whenAddedStartOption, ['Start now', 'Tải ngay']);
  assert.deepEqual(defaults.connectionsSelect, ['Connections', 'Số kết nối']);
  assert.deepEqual(defaults.connectionsOption8, ['8']);
  assert.deepEqual(defaults.modalSubmitButton, ['Add to download list', 'Thêm vào danh sách tải']);
  assert.deepEqual(defaults.saveToMetadataLabel, ['Save to', 'Lưu vào']);

  // Dashboard open-modal triggers MUST NEVER appear in modalSubmitButton, downloadNowButton, or addDialogTitleOrMarker
  for (const forbiddenDashLabel of ['Add download', 'Thêm tải xuống', 'Add', 'Thêm']) {
    assert.ok(defaults.excludedModalSubmitLabels.includes(forbiddenDashLabel));
    assert.equal(matchesExactUiLabel(forbiddenDashLabel, defaults.modalSubmitButton), false);
    assert.equal(matchesExactUiLabel(forbiddenDashLabel, defaults.downloadNowButton), false);
    assert.equal(matchesExactUiLabel(forbiddenDashLabel, defaults.addDialogTitleOrMarker), false);
  }

  // Simulated UIA tree reproducing the real QA-01 run where dashboard "Add download" is visible alongside modal
  const productionTree = [
    { name: 'Add download', controlType: 'ControlType.Button', inModal: false, isEnabled: true, runtimeId: '1.100' },
    { name: 'Download address (URL)', controlType: 'ControlType.Text', inModal: true, isEnabled: true, runtimeId: '1.201' },
    { name: 'Download address (URL)', controlType: 'ControlType.Edit', inModal: true, isEnabled: true, isReadOnly: false, runtimeId: '1.202' },
    { name: 'Check link', controlType: 'ControlType.Button', inModal: true, isEnabled: true, runtimeId: '1.203' },
    { name: 'When added', controlType: 'ControlType.Text', inModal: true, isEnabled: true, runtimeId: '1.204' },
    { name: 'When added', controlType: 'ControlType.ComboBox', inModal: true, isEnabled: true, runtimeId: '1.205' },
    { name: 'Connections', controlType: 'ControlType.Text', inModal: true, isEnabled: true, runtimeId: '1.206' },
    { name: 'Connections', controlType: 'ControlType.ComboBox', inModal: true, isEnabled: true, runtimeId: '1.207' },
    { name: 'Save to', controlType: 'ControlType.Text', inModal: true, isEnabled: true, isReadOnly: true, runtimeId: '1.208' },
    { name: 'C:\\Users\\QaUser\\Downloads', controlType: 'ControlType.Text', inModal: true, isEnabled: true, isReadOnly: true, runtimeId: '1.209' },
    { name: 'Add to download list', controlType: 'ControlType.Button', inModal: true, isEnabled: true, runtimeId: '1.210' },
  ];

  // 1. URL input resolves uniquely to writable ControlType.Edit inside modal (never ControlType.Text label)
  const urlMatch = selectExactModalControl(productionTree, {
    labels: defaults.urlInput,
    requiredControlTypes: ['ControlType.Edit'],
    requireModalScope: true,
    requireEnabled: true,
    requireWritableEdit: true,
  });
  assert.equal(urlMatch.ok, true);
  assert.equal(urlMatch.match.runtimeId, '1.202');

  // 2. When added & Connections resolve uniquely to ControlType.ComboBox (never Text labels)
  const whenMatch = selectExactModalControl(productionTree, {
    labels: defaults.whenAddedSelect,
    requiredControlTypes: ['ControlType.ComboBox'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(whenMatch.ok, true);
  assert.equal(whenMatch.match.runtimeId, '1.205');

  const connMatch = selectExactModalControl(productionTree, {
    labels: defaults.connectionsSelect,
    requiredControlTypes: ['ControlType.ComboBox'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(connMatch.ok, true);
  assert.equal(connMatch.match.runtimeId, '1.207');

  // 3. Save to is read-only dt/dd metadata (ControlType.Text), NEVER a writable Edit control
  const saveEditMatch = selectExactModalControl(productionTree, {
    labels: defaults.saveDirInput,
    requiredControlTypes: ['ControlType.Edit'],
    requireModalScope: true,
    requireEnabled: true,
    requireWritableEdit: true,
  });
  assert.equal(saveEditMatch.ok, false);
  assert.ok(saveEditMatch.excluded.some((e) => e.name === 'Save to' && e.reason === 'control_type_mismatch'));

  // 4. Real modal submit matches ONLY "Add to download list" and NEVER dashboard "Add download"
  const submitMatch = selectExactModalControl(productionTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['1.100'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(submitMatch.ok, true);
  assert.equal(submitMatch.match.name, 'Add to download list');
  assert.equal(submitMatch.match.runtimeId, '1.210');

  // 5. If real modal submit is absent or disabled (e.g. before When added selected), NEVER fall back to dashboard "Add download"
  const treeWithoutSubmit = productionTree.map((c) =>
    c.runtimeId === '1.210' ? { ...c, isEnabled: false } : c,
  );
  const blockedSubmit = selectExactModalControl(treeWithoutSubmit, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['1.100'],
    requireModalScope: false,
    requireEnabled: true,
  });
  assert.equal(blockedSubmit.ok, false);
  assert.equal(blockedSubmit.match, null);

  // Even if someone passes dashboard label in labels, excludedLabels + excludedRuntimeIds block it
  const excludedDashAttempt = selectExactModalControl(treeWithoutSubmit, {
    labels: ['Add download', 'Add to download list'],
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['1.100'],
    requireModalScope: false,
    requireEnabled: true,
  });
  assert.equal(excludedDashAttempt.ok, false);
  assert.ok(excludedDashAttempt.excluded.some((e) => e.name === 'Add download' && e.reason === 'excluded_label'));

  // 6. Vietnamese locale AddDownloadWindow resolves uniquely too
  const viTree = [
    { name: 'Thêm tải xuống', controlType: 'ControlType.Button', inModal: false, isEnabled: true, runtimeId: '2.100' },
    { name: 'Địa chỉ tải xuống (URL)', controlType: 'ControlType.Edit', inModal: true, isEnabled: true, isReadOnly: false, runtimeId: '2.201' },
    { name: 'Kiểm tra liên kết', controlType: 'ControlType.Button', inModal: true, isEnabled: true, runtimeId: '2.202' },
    { name: 'Khi thêm', controlType: 'ControlType.ComboBox', inModal: true, isEnabled: true, runtimeId: '2.203' },
    { name: 'Số kết nối', controlType: 'ControlType.ComboBox', inModal: true, isEnabled: true, runtimeId: '2.204' },
    { name: 'Thêm vào danh sách tải', controlType: 'ControlType.Button', inModal: true, isEnabled: true, runtimeId: '2.205' },
  ];
  assert.equal(
    selectExactModalControl(viTree, {
      labels: defaults.modalSubmitButton,
      requiredControlTypes: ['ControlType.Button'],
      excludedLabels: defaults.excludedModalSubmitLabels,
      excludedRuntimeIds: ['2.100'],
      requireModalScope: true,
      requireEnabled: true,
    }).match?.name,
    'Thêm vào danh sách tải',
  );

  // 7. Ambiguous duplicate enabled buttons fail closed rather than guessing
  const duplicateTree = [
    ...productionTree,
    { name: 'Add to download list', controlType: 'ControlType.Button', inModal: true, isEnabled: true, runtimeId: '1.999' },
  ];
  const dupRes = selectExactModalControl(duplicateTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.reason, /Ambiguous/);

  // 8. ComboBox option matching for When added (EN/VI, no default) and Connections=8
  assert.equal(matchesComboBoxOption('Start now', defaults.whenAddedStartOption), true);
  assert.equal(matchesComboBoxOption('Tải ngay', defaults.whenAddedStartOption), true);
  assert.equal(matchesComboBoxOption('', defaults.whenAddedStartOption), false);
  assert.equal(matchesComboBoxOption('Add to queue', defaults.whenAddedStartOption), false);

  assert.equal(matchesComboBoxOption('8', defaults.connectionsOption8, '8'), true);
  assert.equal(matchesComboBoxOption('8 connections', defaults.connectionsOption8, '8'), true);
  assert.equal(matchesComboBoxOption('8 kết nối', defaults.connectionsOption8, '8'), true);
  assert.equal(matchesComboBoxOption('18', defaults.connectionsOption8, '8'), false);
  assert.equal(matchesComboBoxOption('80', defaults.connectionsOption8, '8'), false);
  assert.equal(matchesComboBoxOption('4', defaults.connectionsOption8, '8'), false);
  assert.equal(matchesComboBoxOption('', defaults.connectionsOption8, '8'), false);

  // 9. Verify win-uia-driver.ps1 mirrors exact production selectors, modal scoping, reacquisition, ComboBox assertion, and sanitized evidence
  const uiaSrc = fs.readFileSync(path.join(__dirname, 'win-uia-driver.ps1'), 'utf8');
  assert.match(uiaSrc, /whenAddedSelect\s*=\s*@\(\s*"When added"\s*,\s*"Khi thêm"\s*\)/);
  assert.match(uiaSrc, /whenAddedStartOption\s*=\s*@\(\s*"Start now"\s*,\s*"Tải ngay"\s*\)/);
  assert.match(uiaSrc, /connectionsSelect\s*=\s*@\(\s*"Connections"\s*,\s*"Số kết nối"\s*\)/);
  assert.match(uiaSrc, /modalSubmitButton\s*=\s*@\(\s*"Add to download list"\s*,\s*"Thêm vào danh sách tải"\s*\)/);
  assert.match(uiaSrc, /function\s+Resolve-AddModalScope\b/);
  assert.match(uiaSrc, /function\s+Find-ExactControlsInScope\b/);
  assert.match(uiaSrc, /function\s+Select-AndVerifyModalComboBox\b/);
  assert.match(uiaSrc, /function\s+Get-ModalSaveToMetadata\b/);
  assert.match(uiaSrc, /function\s+Sanitize-EvidenceText\b/);
  assert.match(uiaSrc, /modalClosedAfterSubmit/);
});

test('QA-01 default Downloads staging guard blocks on pre-existing fixture target without touching user files and validates DB saveDir + output', () => {
  withTempDir((tmp) => {
    const fakeProfile = path.join(tmp, 'UserProfile');
    const downloadsDir = getDefaultDownloadsDir(fakeProfile);
    assert.equal(downloadsDir, path.join(fakeProfile, 'Downloads'));
    fs.mkdirSync(downloadsDir, { recursive: true });

    // Unrelated pre-existing user file in Downloads MUST NOT block or be touched
    const userDoc = path.join(downloadsDir, 'important-user-file.pdf');
    fs.writeFileSync(userDoc, 'KEEP-USER-FILE-INTACT', 'utf8');

    // Exact fixture filename extraction from origin ready event
    assert.equal(
      resolveExpectedFixtureFileName({ url: 'http://127.0.0.1:41001/qa01-512mb.bin' }),
      'qa01-512mb.bin',
    );
    assert.equal(
      resolveExpectedFixtureFileName({ name: '../traversal.bin', url: 'http://127.0.0.1:41001/safe.bin' }),
      'safe.bin',
    );
    assert.equal(resolveExpectedFixtureFileName({ fileName: '../bad.bin' }), null);

    // Clean target absent -> OK
    const cleanCheck = checkTargetFileAbsentBeforeStart({
      targetDir: downloadsDir,
      fileName: 'qa01-512mb.bin',
    });
    assert.equal(cleanCheck.absent, true);
    assert.equal(cleanCheck.status, 'OK');

    // Pre-existing exact fixture file -> BLOCKED without reading, overwriting, or removing it
    const existingTarget = path.join(downloadsDir, 'qa01-512mb.bin');
    fs.writeFileSync(existingTarget, 'PREEXISTING-TARGET-DO-NOT-TOUCH', 'utf8');
    const blockedTarget = checkTargetFileAbsentBeforeStart({
      targetDir: downloadsDir,
      fileName: 'qa01-512mb.bin',
    });
    assert.equal(blockedTarget.absent, false);
    assert.equal(blockedTarget.status, 'BLOCKED');
    assert.equal(fs.readFileSync(existingTarget, 'utf8'), 'PREEXISTING-TARGET-DO-NOT-TOUCH');
    assert.equal(fs.readFileSync(userDoc, 'utf8'), 'KEEP-USER-FILE-INTACT');

    // Reported Save to validation approves real default Downloads & blocks unapproved user paths
    const desktopDir = path.join(fakeProfile, 'Desktop');
    assert.equal(
      validateReportedSaveDir({ reportedSaveTo: downloadsDir, approvedSaveDirs: [downloadsDir] }).approved,
      true,
    );
    assert.equal(
      validateReportedSaveDir({ reportedSaveTo: 'Downloads', approvedSaveDirs: [downloadsDir] }).approved,
      true,
    );
    const unapprovedSave = validateReportedSaveDir({
      reportedSaveTo: desktopDir,
      approvedSaveDirs: [downloadsDir],
    });
    assert.equal(unapprovedSave.approved, false);
    assert.equal(unapprovedSave.status, 'BLOCKED');

    // DB saveDir + exact reported output path validation
    const validOut = resolveAndValidateQa01OutputPath({
      downloadRow: {
        saveDir: downloadsDir,
        fileName: 'qa01-512mb.bin',
        outputPath: path.join(downloadsDir, 'qa01-512mb.bin'),
      },
      reportedSaveTo: downloadsDir,
      expectedFileName: 'qa01-512mb.bin',
      approvedSaveDirs: [downloadsDir],
    });
    assert.equal(validOut.ok, true);
    assert.equal(validOut.status, 'OK');
    assert.equal(validOut.outputPath, path.join(downloadsDir, 'qa01-512mb.bin'));

    // DB saveDir outside approved Downloads -> BLOCKED (never read/write unapproved user path)
    const unapprovedDbOut = resolveAndValidateQa01OutputPath({
      downloadRow: {
        saveDir: desktopDir,
        fileName: 'qa01-512mb.bin',
        outputPath: path.join(desktopDir, 'qa01-512mb.bin'),
      },
      reportedSaveTo: downloadsDir,
      expectedFileName: 'qa01-512mb.bin',
      approvedSaveDirs: [downloadsDir],
    });
    assert.equal(unapprovedDbOut.ok, false);
    assert.equal(unapprovedDbOut.status, 'BLOCKED');

    // Mismatched output filename -> FAIL
    const wrongFileOut = resolveAndValidateQa01OutputPath({
      downloadRow: {
        saveDir: downloadsDir,
        fileName: 'important-user-file.pdf',
        outputPath: userDoc,
      },
      reportedSaveTo: downloadsDir,
      expectedFileName: 'qa01-512mb.bin',
      approvedSaveDirs: [downloadsDir],
    });
    assert.equal(wrongFileOut.ok, false);
    assert.equal(wrongFileOut.status, 'FAIL');

    // DB saveDir disagrees with AddDownloadWindow Save to -> FAIL
    const extraApproved = path.join(tmp, 'extra-approved');
    const mismatchSaveOut = resolveAndValidateQa01OutputPath({
      downloadRow: {
        saveDir: extraApproved,
        fileName: 'qa01-512mb.bin',
        outputPath: path.join(extraApproved, 'qa01-512mb.bin'),
      },
      reportedSaveTo: downloadsDir,
      expectedFileName: 'qa01-512mb.bin',
      approvedSaveDirs: [downloadsDir, extraApproved],
    });
    assert.equal(mismatchSaveOut.ok, false);
    assert.equal(mismatchSaveOut.status, 'FAIL');
  });
});

// ===========================================================================
// 10. QA-01 Post-Probe Ordering & Offscreen Modal Submit Bring-Into-View Regression
// ===========================================================================
test('win-uia-driver.ps1 enforces QA-01 post-probe offscreen submit identity before Start now and scoped bring-into-view before invoke', () => {
  const uiaSrc = fs.readFileSync(path.join(__dirname, 'win-uia-driver.ps1'), 'utf8');

  // Extract add-download action block strictly
  const addStart = uiaSrc.indexOf('if ($Action -in @("add-download", "open-media-url"))');
  const readStatusStart = uiaSrc.indexOf('if ($Action -eq "read-status")');
  assert.ok(addStart > 0 && readStatusStart > addStart, 'Expected add-download action block in win-uia-driver.ps1');
  const addBlock = uiaSrc.slice(addStart, readStatusStart);

  // 1. Deterministic step ordering in add-download:
  //    post-probe readiness (accepting offscreen submit identity in dedicated modal)
  //    -> select When added (Start now)
  //    -> ensure Connections (8)
  //    -> bring submit button into view inside dedicated modal
  //    -> confirm visible + enabled on final reacquisition
  //    -> invoke real modal submit button
  const idxProbeIdentity = addBlock.indexOf('$sIdentityRes = Find-ExactControlsInScope');
  const idxStablePolls = addBlock.indexOf('if ($stableProbePolls -ge 2)');
  const idxSelectWhen = addBlock.indexOf('Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds $dashboardAddRids -SelectLabels $Selectors.whenAddedSelect');
  const idxSelectConn = addBlock.indexOf('Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds $dashboardAddRids -SelectLabels $Selectors.connectionsSelect');
  const idxBringIntoView = addBlock.indexOf('Bring-ModalControlIntoView -WindowElement $MainWin');
  const idxFinalReacquire = addBlock.indexOf('$subFinalRes = Find-ExactControlsInScope');
  const idxFinalVisCheck = addBlock.indexOf('$finalVis = Test-ControlVisibleInModal');
  const idxInvokeSubmit = addBlock.indexOf('$mSubmit = Invoke-UiaElement -WindowElement $MainWin -Element $submitBtnMatch.Element');

  assert.ok(idxProbeIdentity > 0, 'Missing post-probe submit identity lookup');
  assert.ok(idxStablePolls > idxProbeIdentity, 'Post-probe readiness must require stable poll count');
  assert.ok(idxSelectWhen > idxStablePolls, 'When added (Start now) must be selected AFTER stable post-probe readiness');
  assert.ok(idxSelectConn > idxSelectWhen, 'Connections (8) must be ensured AFTER When added (Start now)');
  assert.ok(idxBringIntoView > idxSelectConn, 'Bring-ModalControlIntoView must run AFTER choosing Start now and ensuring Connections=8');
  assert.ok(idxFinalReacquire > idxBringIntoView, 'Final visible/enabled submit reacquisition must run AFTER Bring-ModalControlIntoView');
  assert.ok(idxFinalVisCheck > idxFinalReacquire, 'Final modal viewport visibility check must run AFTER final reacquisition');
  assert.ok(idxInvokeSubmit > idxFinalVisCheck, 'Invoking real modal submit must occur ONLY AFTER confirming visible and enabled');

  // 2. Post-probe readiness accepts off-screen & not-yet-enabled submit identity strictly inside dedicated modal (never dashboard)
  const postProbeSlice = addBlock.slice(idxProbeIdentity, idxSelectWhen);
  assert.match(postProbeSlice, /-ExcludedLabels\s+\$Selectors\.excludedModalSubmitLabels/);
  assert.match(postProbeSlice, /-ExcludedRuntimeIds\s+\$dashboardAddRids/);
  assert.match(postProbeSlice, /-RequireEnabled\s+\$false/);
  assert.match(postProbeSlice, /-AllowOffscreen\s+\$true/);
  assert.match(postProbeSlice, /\$modal\.IsDedicatedModalContainer/);

  // 3. Final pre-submit reacquisition requires on-screen (-AllowOffscreen $false) and enabled (-RequireEnabled $true)
  const finalSubmitSlice = addBlock.slice(idxFinalReacquire, idxInvokeSubmit);
  assert.match(finalSubmitSlice, /-RequireEnabled\s+\$true\s+-AllowOffscreen\s+\$false/);
  assert.match(finalSubmitSlice, /refusing to click hidden button/i);

  // 4. Bring-ModalControlIntoView follows exact strategy priority, never clicks hidden buttons, and emits exact diagnostics
  const bringFnStart = uiaSrc.indexOf('function Bring-ModalControlIntoView');
  const resolveFnStart = uiaSrc.indexOf('function Resolve-AddModalScope');
  assert.ok(bringFnStart > 0 && resolveFnStart > bringFnStart, 'Expected Bring-ModalControlIntoView function');
  const bringFn = uiaSrc.slice(bringFnStart, resolveFnStart);

  const idxScrollItem = bringFn.indexOf('ScrollItemPattern');
  const idxScrollPattern = bringFn.indexOf('ModalScrollPattern');
  const idxSetFocus = bringFn.indexOf('SetFocus');
  const idxBoundedWheel = bringFn.indexOf('BoundedModalWheelScroll');

  assert.ok(idxScrollItem > 0, 'Bring-ModalControlIntoView must support UIA ScrollItemPattern first');
  assert.ok(idxScrollPattern > idxScrollItem, 'Scoped modal ScrollPattern must follow ScrollItemPattern');
  assert.ok(idxSetFocus > idxScrollPattern, 'Safe SetFocus must follow UIA scroll patterns');
  assert.ok(idxBoundedWheel > idxSetFocus, 'Bounded modal wheel scroll must be last fallback');
  assert.match(bringFn, /ScrollIntoView\(\)/);
  assert.match(bringFn, /scrollingUnsupported/);
  assert.match(bringFn, /Get-UiaElementDiagnosticData/);
  assert.match(bringFn, /modalAncestorChain/);
  assert.match(bringFn, /submitControlData/);
  // Bring-ModalControlIntoView must NEVER click or invoke controls
  assert.doesNotMatch(bringFn, /Click-ElementCenter|Invoke-UiaElement|MOUSEEVENTF_LEFTDOWN/);

  // 5. Other QA actions preserve fallback/result behavior (QA-02 confirm-add-dialog, QA-03 select-quality-and-start)
  const confirmStart = uiaSrc.indexOf('if ($Action -eq "confirm-add-dialog")');
  const watchStart = uiaSrc.indexOf('if ($Action -eq "watch-add-dialog")');
  const selectQualStart = uiaSrc.indexOf('if ($Action -eq "select-quality-and-start")');
  assert.ok(confirmStart > 0 && watchStart > confirmStart && selectQualStart > watchStart);
  const confirmBlock = uiaSrc.slice(confirmStart, watchStart);
  assert.match(confirmBlock, /\$Selectors\.modalSubmitButton/);
  assert.match(confirmBlock, /\$Selectors\.downloadNowButton/);
  assert.match(confirmBlock, /clickedSubmitButton\s*=\s*\$dlBtnName/);
  const selectQualBlock = uiaSrc.slice(selectQualStart);
  assert.match(selectQualBlock, /\$Selectors\.modalSubmitButton/);
  assert.match(selectQualBlock, /\$Selectors\.downloadNowButton/);
  assert.match(selectQualBlock, /clickedSubmitButton\s*=\s*\$dlBtnName/);

  // 6. Deterministic Run-06 state regression: pre-selection offscreen/disabled modal submit is recognized as modal identity
  //    (never dashboard button) and ONLY becomes commit-eligible after Start now + bring-into-view
  const defaults = loadSelectors();
  const run06PostProbeTree = [
    { name: 'Add download', controlType: 'ControlType.Button', inModal: false, isEnabled: true, isOffscreen: false, runtimeId: '6.100' },
    { name: 'When added', controlType: 'ControlType.ComboBox', inModal: true, isEnabled: true, isOffscreen: false, runtimeId: '6.201' },
    { name: 'Connections', controlType: 'ControlType.ComboBox', inModal: true, isEnabled: true, isOffscreen: false, runtimeId: '6.202' },
    { name: 'Save to', controlType: 'ControlType.Text', inModal: true, isEnabled: true, isOffscreen: false, isReadOnly: true, runtimeId: '6.203' },
    { name: 'Add to download list', controlType: 'ControlType.Button', inModal: true, isEnabled: false, isOffscreen: true, runtimeId: '6.204' },
  ];

  // Before Start now: commit-ready (enabled) submit MUST NOT match anything (and NEVER falls back to dashboard Add download)
  const preSelectCommit = selectExactModalControl(run06PostProbeTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(preSelectCommit.ok, false);
  assert.equal(preSelectCommit.match, null);

  // Default behavior (without allowOffscreenIdentity) MUST still reject offscreen submit even when requireEnabled=false
  const defaultPostProbeRejected = selectExactModalControl(run06PostProbeTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: true,
    requireEnabled: false,
  });
  assert.equal(defaultPostProbeRejected.ok, false);
  assert.equal(defaultPostProbeRejected.match, null);
  assert.ok(defaultPostProbeRejected.excluded.some((e) => e.name === 'Add to download list' && e.reason === 'offscreen'));

  // Post-probe identity check (explicit identity-only offscreen option, requireModalScope=true, requireEnabled=false)
  // matches exact modal submit identity, never dashboard
  const postProbeIdentity = selectExactModalControl(run06PostProbeTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: true,
    requireEnabled: false,
    allowOffscreenIdentity: true,
  });
  assert.equal(postProbeIdentity.ok, true);
  assert.equal(postProbeIdentity.match.runtimeId, '6.204');

  // After selecting Start now, before bring-into-view: enabled-but-offscreen submit MUST still fail commit check
  const enabledOffscreenTree = run06PostProbeTree.map((c) =>
    c.runtimeId === '6.204' ? { ...c, isEnabled: true, isOffscreen: true } : c,
  );
  const preScrollEnabledCommit = selectExactModalControl(enabledOffscreenTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(preScrollEnabledCommit.ok, false);
  assert.equal(preScrollEnabledCommit.match, null);
  assert.ok(preScrollEnabledCommit.excluded.some((e) => e.name === 'Add to download list' && e.reason === 'offscreen'));

  // Disallowed option combinations fail closed (allowOffscreenIdentity requires requireModalScope=true and requireEnabled=false)
  const disallowedCommitOffscreen = selectExactModalControl(enabledOffscreenTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: true,
    requireEnabled: true,
    allowOffscreenIdentity: true,
  });
  assert.equal(disallowedCommitOffscreen.ok, false);
  assert.equal(disallowedCommitOffscreen.match, null);

  const disallowedUnscopedOffscreen = selectExactModalControl(run06PostProbeTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: false,
    requireEnabled: false,
    allowOffscreenIdentity: true,
  });
  assert.equal(disallowedUnscopedOffscreen.ok, false);
  assert.equal(disallowedUnscopedOffscreen.match, null);

  // After selecting Start now + bringing submit button into view: commit-ready submit resolves uniquely
  const postScrollVisibleTree = run06PostProbeTree.map((c) =>
    c.runtimeId === '6.204' ? { ...c, isEnabled: true, isOffscreen: false } : c,
  );
  const postScrollCommit = selectExactModalControl(postScrollVisibleTree, {
    labels: defaults.modalSubmitButton,
    requiredControlTypes: ['ControlType.Button'],
    excludedLabels: defaults.excludedModalSubmitLabels,
    excludedRuntimeIds: ['6.100'],
    requireModalScope: true,
    requireEnabled: true,
  });
  assert.equal(postScrollCommit.ok, true);
  assert.equal(postScrollCommit.match.runtimeId, '6.204');
  assert.equal(postScrollCommit.match.isOffscreen, false);
});

// ===========================================================================
// 11. QA-01 Session 2 Resume: exact filename selection before enabled Resume (Run 09 regression)
// ===========================================================================
test('QA-01 Session 2 Resume passes verified -ExpectedFileName and driver selects exact filename button before uniquely enabled Resume', () => {
  // run-qa01 never guesses the Session 2 filename
  const ok = resolveSession2ResumeFileName({
    expectedFixtureFileName: 'qa01-512mb.bin',
    downloadRow: { fileName: 'qa01-512mb.bin' },
    outputCheck: { ok: true, fileName: 'qa01-512mb.bin' },
  });
  assert.deepEqual([ok.ok, ok.fileName, ok.source], [true, 'qa01-512mb.bin', 'checkpoint1-sqlite-row']);

  const fromTarget = resolveSession2ResumeFileName({
    expectedFixtureFileName: 'qa01-512mb.bin',
    downloadRow: { fileName: null },
    outputCheck: { ok: true, fileName: 'qa01-512mb.bin' },
  });
  assert.deepEqual([fromTarget.ok, fromTarget.source], [true, 'verified-fixture-target']);

  assert.equal(
    resolveSession2ResumeFileName({
      expectedFixtureFileName: 'qa01-512mb.bin',
      downloadRow: { fileName: 'important-user-file.pdf' },
      outputCheck: { ok: true, fileName: 'qa01-512mb.bin' },
    }).ok,
    false,
  );
  assert.equal(
    resolveSession2ResumeFileName({
      expectedFixtureFileName: 'qa01-512mb.bin',
      downloadRow: {},
      outputCheck: { ok: false, fileName: 'qa01-512mb.bin' },
    }).ok,
    false,
  );
  assert.equal(resolveSession2ResumeFileName({ expectedFixtureFileName: '', downloadRow: { fileName: 'x.bin' } }).ok, false);

  const qa01Src = fs.readFileSync(path.join(__dirname, 'run-qa01.mjs'), 'utf8');
  const resumeCallStart = qa01Src.indexOf("'-Action', 'resume-download'");
  assert.ok(resumeCallStart > 0, 'Expected resume-download driver invocation in run-qa01.mjs');
  const resumeCall = qa01Src.slice(resumeCallStart, qa01Src.indexOf(']);', resumeCallStart));
  assert.match(resumeCall, /'-ExpectedFileName',\s*session2ResumeFileName\.fileName/);

  // win-uia-driver.ps1 resume-download arm
  const uiaSrc = fs.readFileSync(path.join(__dirname, 'win-uia-driver.ps1'), 'utf8');
  const blockStart = uiaSrc.indexOf('if ($Action -eq "resume-download")');
  const blockEnd = uiaSrc.indexOf('# ACTION: confirm-add-dialog', blockStart);
  assert.ok(blockStart > 0 && blockEnd > blockStart, 'Expected resume-download action block');
  const block = uiaSrc
    .slice(blockStart, blockEnd)
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

  // Run 09 root causes removed: no substring/disabled fallback, no arbitrary row click, no IPC
  assert.doesNotMatch(block, /Wait-ForMatchingDescendant/);
  assert.doesNotMatch(block, /ControlType\]::ListItem|ControlType\]::DataItem|rows\.Item\(0\)/);
  assert.doesNotMatch(block, /\binvoke\(|__TAURI__|\bipc\b/i);

  // Exact target PID window, exact filename button, bounded unique-enabled wait, reacquire, evidence
  assert.match(block, /\$mainWinPid -ne \$TargetPid/);
  assert.match(block, /-ExpectedFileName was not supplied; refusing to select any row/);
  assert.match(block, /Select-ExactFileNameButton/);
  assert.match(block, /refusing to click a disabled row/);
  assert.match(block, /\$resumeBudgetMs/);
  assert.match(block, /\$ec -eq 1/);
  assert.match(block, /catch \[System\.Windows\.Automation\.ElementNotEnabledException\]/);
  assert.match(block, /catch \[System\.Windows\.Automation\.ElementNotAvailableException\]/);
  assert.match(block, /resume_stale/);
  assert.match(block, /transitions = @\(\$resumeTransitions\)/);
  assert.match(block, /uiStateAfter/);

  // Filename selection helper: Button-only exact match in target PID tree; UIA/keyboard, never coordinates
  assert.match(uiaSrc, /-Labels @\(\$FileName\) -RequiredControlTypes @\("ControlType\.Button"\)/);
  const selStart = uiaSrc.indexOf('function Select-ExactFileNameButton');
  const selEnd = uiaSrc.indexOf('\n}', selStart);
  const selFn = uiaSrc.slice(selStart, selEnd);
  assert.ok(selStart > 0);
  assert.doesNotMatch(selFn, /Click-ElementCenter|mouse_event/);
  assert.match(selFn, /TogglePattern/);
  assert.match(selFn, /HasKeyboardFocus/);
});


test('QA-03 external media enters the verified URL before quality submit and requires completed outputs, not UI acknowledgement', () => {
  const driver = fs.readFileSync(path.join(__dirname, 'win-uia-driver.ps1'), 'utf8');
  const start = driver.indexOf('if ($Action -eq "open-media-url")');
  const stop = driver.indexOf('# 3. Reacquire modal & click exact', start);
  assert.ok(start >= 0 && stop > start);
  const open = driver.slice(start, stop);
  assert.match(open, /IsDedicatedModalContainer/);
  assert.match(open, /-ceq \$Url/);
  assert.match(open, /urlReadBackVerified=\$true/);
  assert.doesNotMatch(open, /Invoke-UiaElement/);
  const source = fs.readFileSync(path.join(__dirname, 'run-qa03.mjs'), 'utf8');
  const ext = source.slice(source.indexOf('if (externalAuth.enabled && externalAuth.status'), source.indexOf('await page.close();',source.indexOf('if (externalAuth.enabled && externalAuth.status')));
  for (const token of ['open-media-url', 'select-quality-and-start', 'readSqliteEvidenceReadOnly', 'row.engineKind', 'ytdlp', "=== 'completed'", "r.url === externalAuth.url", 'names.has(row.fileName.toLowerCase())', 'file.mtimeMs >= actionEpochMs', 'runFfprobeOnFile', 'externalRunEvidence.ffprobeEvaluation.passed']) assert.ok(ext.includes(token), token);
  assert.doesNotMatch(ext, /'-Action', 'add-download'/);
});

// ===========================================================================
// 12. QA-03 Installer Fallback: Exact Installed App/NMH Hash & PE Identity Gate
// ===========================================================================
function buildUnitTestPe32Plus({
  textFillByte = 0x90,
  manifestXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>',
} = {}) {
  const peOffset = 0x80;
  const optHeaderSize = 240;
  const textBytes = Buffer.alloc(1024, textFillByte);
  const manifestBuf = Buffer.from(manifestXml, 'utf8');
  const rsrcRva = 0x4000;
  const rsrcSize = Math.max(512, Math.ceil((96 + manifestBuf.length) / 512) * 512);
  const rsrcBytes = Buffer.alloc(rsrcSize);

  // Root resource directory (1 ID entry: RT_MANIFEST = 24 -> level-2 dir at offset 24)
  rsrcBytes.writeUInt16LE(0, 12);
  rsrcBytes.writeUInt16LE(1, 14);
  rsrcBytes.writeUInt32LE(24, 16);
  rsrcBytes.writeUInt32LE((0x80000000 | 24) >>> 0, 20);

  // Level-2 directory at offset 24 -> level-3 dir at offset 48
  rsrcBytes.writeUInt16LE(1, 24 + 14);
  rsrcBytes.writeUInt32LE(1, 24 + 16);
  rsrcBytes.writeUInt32LE((0x80000000 | 48) >>> 0, 24 + 20);

  // Level-3 directory at offset 48 -> DataEntry at offset 72
  rsrcBytes.writeUInt16LE(1, 48 + 14);
  rsrcBytes.writeUInt32LE(1033, 48 + 16);
  rsrcBytes.writeUInt32LE(72, 48 + 20);

  // DataEntry at offset 72 -> manifest bytes at offset 96
  rsrcBytes.writeUInt32LE(rsrcRva + 96, 72);
  rsrcBytes.writeUInt32LE(manifestBuf.length, 76);
  manifestBuf.copy(rsrcBytes, 96);

  const sectionSpecs = [
    { name: '.text', virtualAddress: 0x1000, rawBytes: textBytes, characteristics: 0x60000020 },
    { name: '.rsrc', virtualAddress: rsrcRva, rawBytes: rsrcBytes, characteristics: 0x40000040 },
  ];

  const firstRawOffset = 0x200;
  let cursor = firstRawOffset;
  const offsets = [];
  for (const spec of sectionSpecs) {
    offsets.push(cursor);
    cursor += Math.ceil(spec.rawBytes.length / 512) * 512;
  }

  const buf = Buffer.alloc(cursor);
  buf.writeUInt16LE(0x5a4d, 0); // MZ
  buf.writeUInt32LE(peOffset, 0x3c);
  buf.writeUInt32LE(0x00004550, peOffset); // PE\0\0

  const coffOffset = peOffset + 4;
  buf.writeUInt16LE(0x8664, coffOffset); // x64
  buf.writeUInt16LE(sectionSpecs.length, coffOffset + 2);
  buf.writeUInt16LE(optHeaderSize, coffOffset + 16);
  buf.writeUInt16LE(0x0022, coffOffset + 18);

  const optOffset = coffOffset + 20;
  buf.writeUInt16LE(0x020b, optOffset); // PE32+
  buf.writeUInt32LE(16, optOffset + 108);
  const dataDirOffset = optOffset + 112;
  buf.writeUInt32LE(rsrcRva, dataDirOffset + 2 * 8);
  buf.writeUInt32LE(rsrcBytes.length, dataDirOffset + 2 * 8 + 4);

  const secTableOffset = optOffset + optHeaderSize;
  for (let i = 0; i < sectionSpecs.length; i += 1) {
    const spec = sectionSpecs[i];
    const off = secTableOffset + i * 40;
    Buffer.from(spec.name, 'ascii').copy(buf, off);
    buf.writeUInt32LE(spec.rawBytes.length, off + 8);
    buf.writeUInt32LE(spec.virtualAddress, off + 12);
    buf.writeUInt32LE(spec.rawBytes.length, off + 16);
    buf.writeUInt32LE(offsets[i], off + 20);
    buf.writeUInt32LE(spec.characteristics >>> 0, off + 36);
    spec.rawBytes.copy(buf, offsets[i]);
  }
  return buf;
}

test('QA-03 installer fallback verifies exact installed app/NMH hashes and PE identity before launch and mismatched installed bytes cannot certify', () => {
  withTempDir((tmp) => {
    const installDir = path.join(tmp, 'VelocityDM-QA03-unit');
    fs.mkdirSync(installDir, { recursive: true });

    const expectedAppPe = buildUnitTestPe32Plus({ textFillByte: 0x90 });
    const expectedNmhPe = buildUnitTestPe32Plus({ textFillByte: 0xcc });
    const expectedAppSha = crypto.createHash('sha256').update(expectedAppPe).digest('hex');
    const expectedNmhSha = crypto.createHash('sha256').update(expectedNmhPe).digest('hex');

    const installedAppPath = path.join(installDir, 'VelocityDM.exe');
    const installedNmhPath = path.join(installDir, 'velocity-nmh.exe');

    // 1. Exact matching installed copies (valid asInvoker PE32+ + exact SHA-256) pass pre-launch verification
    fs.writeFileSync(installedAppPath, expectedAppPe);
    fs.writeFileSync(installedNmhPath, expectedNmhPe);

    const exact = verifyQa03InstalledBinaries({
      installDir,
      expectedAppSha256: expectedAppSha,
      expectedNmhSha256: expectedNmhSha,
    });
    assert.equal(exact.ok, true, `Unexpected installed binary failures: ${exact.failures.join('; ')}`);
    assert.equal(exact.status, 'OK');
    assert.equal(exact.appVerified, true);
    assert.equal(exact.nmhVerified, true);
    assert.equal(exact.installedAppAudit?.peAudit?.passed, true);
    assert.equal(exact.installedNmhAudit?.peAudit?.passed, true);

    const requiredChecks = [
      'pinnedAppVerified',
      'pinnedNmhVerified',
      'launchedBinariesVerified',
    ];

    // 2. Mismatched installed VelocityDM.exe bytes (even a valid PE32+) MUST fail and cannot certify
    const tamperedAppPe = buildUnitTestPe32Plus({ textFillByte: 0x91 });
    fs.writeFileSync(installedAppPath, tamperedAppPe);
    const badApp = verifyQa03InstalledBinaries({
      installDir,
      expectedAppSha256: expectedAppSha,
      expectedNmhSha256: expectedNmhSha,
    });
    assert.equal(badApp.ok, false);
    assert.equal(badApp.status, 'FAIL');
    assert.equal(badApp.appVerified, false);
    assert.equal(badApp.nmhVerified, true);
    assert.ok(badApp.failures.some((f) => /SHA-256 pin mismatch/i.test(f)));

    const badAppVerdict = evaluateAcceptanceVerdict({
      missingPrerequisites: [],
      failures: badApp.failures,
      certifiedChecks: {
        pinnedAppVerified: badApp.appVerified,
        pinnedNmhVerified: badApp.nmhVerified,
        launchedBinariesVerified: badApp.ok,
      },
      requiredCertifiedChecks: requiredChecks,
    });
    assert.equal(badAppVerdict.status, 'FAIL');
    assert.equal(badAppVerdict.exitCode, EXIT_FAIL);
    assert.equal(badAppVerdict.passed, false);

    // 3. Mismatched installed velocity-nmh.exe bytes MUST fail and cannot certify
    fs.writeFileSync(installedAppPath, expectedAppPe);
    const tamperedNmhPe = buildUnitTestPe32Plus({ textFillByte: 0xcd });
    fs.writeFileSync(installedNmhPath, tamperedNmhPe);
    const badNmh = verifyQa03InstalledBinaries({
      installDir,
      expectedAppSha256: expectedAppSha,
      expectedNmhSha256: expectedNmhSha,
    });
    assert.equal(badNmh.ok, false);
    assert.equal(badNmh.status, 'FAIL');
    assert.equal(badNmh.appVerified, true);
    assert.equal(badNmh.nmhVerified, false);
    assert.ok(badNmh.failures.some((f) => /SHA-256 pin mismatch/i.test(f)));

    const badNmhVerdict = evaluateAcceptanceVerdict({
      missingPrerequisites: [],
      failures: badNmh.failures,
      certifiedChecks: {
        pinnedAppVerified: badNmh.appVerified,
        pinnedNmhVerified: badNmh.nmhVerified,
        launchedBinariesVerified: badNmh.ok,
      },
      requiredCertifiedChecks: requiredChecks,
    });
    assert.equal(badNmhVerdict.status, 'FAIL');
    assert.equal(badNmhVerdict.exitCode, EXIT_FAIL);
    assert.equal(badNmhVerdict.passed, false);

    // 4. Invalid PE identity (non-PE bytes or requireAdministrator manifest) MUST fail even if hash matches
    const nonPeBytes = Buffer.from('not-a-valid-pe-installed-copy');
    const nonPeSha = crypto.createHash('sha256').update(nonPeBytes).digest('hex');
    fs.writeFileSync(installedAppPath, nonPeBytes);
    fs.writeFileSync(installedNmhPath, expectedNmhPe);
    const badNonPe = verifyQa03InstalledBinaries({
      installDir,
      expectedAppSha256: nonPeSha,
      expectedNmhSha256: expectedNmhSha,
    });
    assert.equal(badNonPe.ok, false);
    assert.equal(badNonPe.status, 'FAIL');
    assert.equal(badNonPe.appVerified, false);
    assert.ok(badNonPe.failures.some((f) => /Invalid PE/i.test(f)));

    const elevatedPe = buildUnitTestPe32Plus({
      textFillByte: 0x90,
      manifestXml:
        '<assembly><trustInfo><security><requestedPrivileges><requestedExecutionLevel level="requireAdministrator" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>',
    });
    const elevatedSha = crypto.createHash('sha256').update(elevatedPe).digest('hex');
    fs.writeFileSync(installedAppPath, elevatedPe);
    const badElevated = verifyQa03InstalledBinaries({
      installDir,
      expectedAppSha256: elevatedSha,
      expectedNmhSha256: expectedNmhSha,
    });
    assert.equal(badElevated.ok, false);
    assert.equal(badElevated.status, 'FAIL');
    assert.equal(badElevated.appVerified, false);
    assert.ok(badElevated.failures.some((f) => /requireAdministrator/i.test(f)));

    // 5. Missing installed binary fails closed (status FAIL, never OK or BLOCKED)
    fs.writeFileSync(installedAppPath, expectedAppPe);
    fs.unlinkSync(installedNmhPath);
    const missingNmh = verifyQa03InstalledBinaries({
      installDir,
      expectedAppSha256: expectedAppSha,
      expectedNmhSha256: expectedNmhSha,
    });
    assert.equal(missingNmh.ok, false);
    assert.equal(missingNmh.status, 'FAIL');
    assert.equal(missingNmh.nmhVerified, false);
  });

  // 6. Verify run-qa03.mjs executes installed binary verification AFTER installer fallback and BEFORE spawn
  const qa03Src = fs.readFileSync(path.join(__dirname, 'run-qa03.mjs'), 'utf8');
  const idxInstallDirSet = qa03Src.indexOf('installedByThisRunDir = scopedDir;');
  const idxVerifyInstalled = qa03Src.indexOf('installedBinariesAudit = verifyQa03InstalledBinaries({');
  const idxThrowFailed = qa03Src.indexOf("throw new Error('INSTALLED_BINARIES_FAILED');", idxVerifyInstalled);
  const idxSpawnApp = qa03Src.indexOf('const appProc = spawn(appBinaryToRun, []');

  assert.ok(idxInstallDirSet > 0, 'Expected installer fallback assignment in run-qa03.mjs');
  assert.ok(idxVerifyInstalled > idxInstallDirSet, 'verifyQa03InstalledBinaries must run after installer fallback');
  assert.ok(idxThrowFailed > idxVerifyInstalled, 'Failed installed binary verification must abort before launch');
  assert.ok(idxSpawnApp > idxThrowFailed, 'spawn(appBinaryToRun) must only occur AFTER installed binary verification passes');
  assert.match(qa03Src, /launchedBinariesVerified:\s*false/);
  assert.match(qa03Src, /installedBinariesAudit\.installedAppPath/);
  assert.match(qa03Src, /installedBinariesAudit\.installedNmhPath/);
});


test('QA-03 uses the shipping database for isolation checks and rejects unsupported database override', () => {
  const s = fs.readFileSync(path.join(__dirname, 'run-qa03.mjs'), 'utf8');
  assert.match(s, /const resolvedDbPath = getDefaultAppDbPath\(\)/);
  assert.match(s, /requestedDbMismatch\) missingPrerequisites\.push/);
  assert.match(s, /checkAppDbAbsentBeforeStart\(resolvedDbPath\)/);
  assert.doesNotMatch(s, /const resolvedDbPath = appDbPath \?/);
});
