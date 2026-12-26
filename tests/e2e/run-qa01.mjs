/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — QA-01 Runner.
 *
 * Drives the actual shipping VelocityDM.exe Fluent app with real Windows UI
 * Automation against `VelocityDM-devtools/qa01-origin-v1/origin.mjs`
 * (loopback dynamic 512,000,000 bytes):
 *  1. Verifies pinned VelocityDM.exe SHA-256 + PE hygiene, absent/isolated
 *     `%LOCALAPPDATA%\org.velocitydm.app\velocitydm.sqlite3`, unique temp
 *     WebView2 user-data folder, and interactive Windows UIA preflight.
 *  2. Starts `qa01-origin-v1/origin.mjs`, parses NDJSON `ready` & `request`/`close`
 *     events (`start`, `end`, `active`, `highestConcurrency`).
 *  3. Drives real Windows UI (`Add download` -> modal `Download address (URL)`
 *     -> `Check link` -> `When added`=`Start now` -> `Connections`=`8` ->
 *     `Add to download list`, treating `Save to` as read-only metadata),
 *     observes 8 concurrent initial ranges and progress.
 *  4. Stops ONLY the exact started VelocityDM.exe PID around 45% (recording
 *     exact observed percent and tolerance window).
 *  5. Collects read-only SQLite evidence (`mode=ro`, never mutating DB) proving
 *     persisted per-segment byte offsets.
 *  6. Reopens the exact same VelocityDM.exe against the SAME app DB, inspects
 *     UI segments, clicks `Resume` in GUI, and proves resume from persisted
 *     byte offsets + work stealing + final SHA-256 & 512,000,000-byte size.
 *
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkAppDbAbsentBeforeStart,
  checkTargetFileAbsentBeforeStart,
  computeFileSha256Streaming,
  DEFAULT_REPO_ROOT,
  evaluateAcceptanceVerdict,
  EXIT_FAIL,
  getDefaultAppDbPath,
  getDefaultDownloadsDir,
  loadSelectors,
  matchesComboBoxOption,
  matchesExactUiLabel,
  readSqliteEvidenceReadOnly,
  resolveAndValidateQa01OutputPath,
  resolveDevtoolsAssetPath,
  resolveExpectedFixtureFileName,
  validateReportedSaveDir,
  verifyPinnedProductBinary,
  writeJsonReport,
} from './acceptance-common.mjs';
import {
  analyzeQa01OriginEvents,
  evaluateStopTolerance,
  parseNdjsonLine,
  QA01_DEFAULT_EXPECTED_BYTES,
  QA01_MIN_INITIAL_CONCURRENCY,
} from './origin-evidence.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UIA_DRIVER_PS1 = path.join(__dirname, 'win-uia-driver.ps1');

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
            error: err?.message ?? 'Invalid JSON from win-uia-driver.ps1',
          };
        }
        resolve({ exitCode, parsed, stderr: String(stderr ?? '') });
      },
    );
  });
}

/**
 * Resolves the exact filename the Session 2 UIA driver must select in the real
 * DownloadList before clicking Resume. Never guesses: the name must come from
 * the Checkpoint 1 SQLite row whose fileName equals the verified synthetic
 * fixture filename, or (when the row has no fileName) from the Checkpoint 1
 * output validation that already verified the exact fixture target.
 */
export function resolveSession2ResumeFileName({ expectedFixtureFileName, downloadRow, outputCheck } = {}) {
  const expected = typeof expectedFixtureFileName === 'string' ? expectedFixtureFileName.trim() : '';
  if (!expected) {
    return { ok: false, fileName: null, source: null, reason: 'No verified synthetic fixture filename from origin ready event.' };
  }
  const rowName = typeof downloadRow?.fileName === 'string' ? downloadRow.fileName.trim() : '';
  if (rowName) {
    if (rowName.toLowerCase() !== expected.toLowerCase()) {
      return {
        ok: false,
        fileName: null,
        source: null,
        reason: `Checkpoint 1 SQLite row fileName "${rowName}" does not match verified fixture filename "${expected}".`,
      };
    }
    return { ok: true, fileName: rowName, source: 'checkpoint1-sqlite-row', reason: null };
  }
  const verifiedName = typeof outputCheck?.fileName === 'string' ? outputCheck.fileName.trim() : '';
  if (outputCheck?.ok === true && verifiedName && verifiedName.toLowerCase() === expected.toLowerCase()) {
    return { ok: true, fileName: verifiedName, source: 'verified-fixture-target', reason: null };
  }
  return {
    ok: false,
    fileName: null,
    source: null,
    reason: `Neither the Checkpoint 1 SQLite row nor the verified fixture target confirmed filename "${expected}".`,
  };
}

export const QA01_ORIGIN_READY_TIMEOUT_MS = 60_000;
const QA01_ORIGIN_MAX_STDERR_BYTES = 64 * 1024;
const QA01_ORIGIN_REPORT_STDERR_EXCERPT_CHARS = 4_096;
const QA01_ORIGIN_ERROR_STDERR_PREVIEW_CHARS = 500;
const QA01_ORIGIN_EARLY_EXIT_FLUSH_MS = 100;
const QA01_ORIGIN_STOP_FORCE_KILL_MS = 1_000;
const QA01_ORIGIN_STOP_TIMEOUT_MS = 2_500;
const QA01_ORIGIN_STREAM_CLOSE_TIMEOUT_MS = 2_000;

function formatStderrPreview(text, maxChars = QA01_ORIGIN_ERROR_STDERR_PREVIEW_CHARS) {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  const compact = text.replace(/\r?\n/g, ' | ').trim();
  if (compact.length <= maxChars) {
    return compact;
  }
  return `${compact.slice(0, maxChars)}...[truncated]`;
}

function closeWriteStream(stream, timeoutMs = QA01_ORIGIN_STREAM_CLOSE_TIMEOUT_MS) {
  if (!stream || stream.closed || stream.destroyed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('close', finish);
      stream.off('error', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        stream.destroy();
      } catch {
        // ignore
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
    stream.once('close', finish);
    stream.once('error', finish);
    try {
      stream.end();
    } catch {
      finish();
    }
  });
}

export function startOriginProducer(originScriptPath, nodeExe = process.execPath, logOptions = null) {
  const ndjsonLogPath =
    typeof logOptions === 'string'
      ? logOptions
      : typeof logOptions?.ndjsonLogPath === 'string'
        ? logOptions.ndjsonLogPath
        : null;
  const stderrLogPath =
    logOptions && typeof logOptions === 'object' && typeof logOptions.stderrLogPath === 'string'
      ? logOptions.stderrLogPath
      : null;

  const startedAtMs = Date.now();
  const startedAtUtc = new Date(startedAtMs).toISOString();

  const proc = spawn(nodeExe, [originScriptPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const pid = typeof proc.pid === 'number' ? proc.pid : null;
  const events = [];
  const stderrLines = [];
  const stderrChunks = [];
  let totalStderrBytes = 0;
  let capturedStderrBytes = 0;
  let stderrTruncated = false;
  let stderrStream = null;
  let stderrStreamFailed = false;
  let stderrPersisted = false;

  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  // Prevent unhandled rejections if spawn fails or child exits before waitForReady() is awaited.
  readyPromise.catch(() => {});

  let readySettled = false;
  let readyReceived = false;
  let readyAtUtc = null;
  let readyTimedOut = false;
  let readyTimeoutLimitMs = QA01_ORIGIN_READY_TIMEOUT_MS;
  let aliveAtReadyTimeout = false;
  let startupElapsedMs = null;

  let exitedEarly = false;
  let exitedUnexpectedly = false;
  let terminatedByHarness = false;
  let stopping = false;
  let closed = false;
  let exitCode = null;
  let signalCode = null;
  let exitedAtUtc = null;
  let spawnError = null;

  let waitTimer = null;
  let earlyExitTimer = null;
  let stopPromise = null;
  const closeWaiters = [];

  const clearWaitTimer = () => {
    if (waitTimer) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  };

  const clearEarlyExitTimer = () => {
    if (earlyExitTimer) {
      clearTimeout(earlyExitTimer);
      earlyExitTimer = null;
    }
  };

  const notifyClosed = () => {
    while (closeWaiters.length > 0) {
      const fn = closeWaiters.shift();
      fn();
    }
  };

  const getStderrText = () => {
    if (stderrChunks.length === 0) {
      return '';
    }
    return Buffer.concat(stderrChunks).toString('utf8');
  };

  const openStderrStreamIfNeeded = () => {
    if (!stderrLogPath || stderrStream || stderrStreamFailed) {
      return stderrStream;
    }
    try {
      stderrStream = fs.createWriteStream(stderrLogPath, { flags: 'w' });
      stderrStream.on('error', () => {
        stderrStreamFailed = true;
        stderrPersisted = false;
      });
      stderrPersisted = true;
    } catch {
      stderrStreamFailed = true;
      stderrStream = null;
      stderrPersisted = false;
    }
    return stderrStream;
  };

  const ensureStderrPersisted = () => {
    if (!stderrLogPath || (stderrPersisted && !stderrStreamFailed)) {
      return;
    }
    try {
      const suffix = stderrTruncated
        ? `\n[qa01-origin stderr truncated after ${QA01_ORIGIN_MAX_STDERR_BYTES} bytes]\n`
        : '';
      fs.writeFileSync(stderrLogPath, `${getStderrText()}${suffix}`, 'utf8');
      stderrPersisted = true;
      stderrStreamFailed = false;
    } catch {
      // ignore teardown write failure
    }
  };

  let logStreamFailed = false;
  let logStream = null;
  if (ndjsonLogPath) {
    try {
      logStream = fs.createWriteStream(ndjsonLogPath, { flags: 'a' });
      logStream.on('error', () => {
        logStreamFailed = true;
      });
    } catch {
      logStreamFailed = true;
      logStream = null;
    }
  }

  const rl = proc.stdout ? readline.createInterface({ input: proc.stdout }) : null;

  if (rl) {
    rl.on('line', (line) => {
      if (logStream && !logStreamFailed) {
        logStream.write(`${line}\n`);
      }
      try {
        const evt = parseNdjsonLine(line);
        if (!evt) return;
        events.push(evt);
        if (!readySettled && evt._eventType === 'ready') {
          readySettled = true;
          readyReceived = true;
          readyAtUtc = new Date().toISOString();
          startupElapsedMs = Date.now() - startedAtMs;
          clearEarlyExitTimer();
          readyResolve(evt);
        }
      } catch {
        // ignore non-JSON diagnostic lines
      }
    });
  }

  if (proc.stderr) {
    proc.stderr.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length === 0) return;
      totalStderrBytes += buf.length;

      if (capturedStderrBytes < QA01_ORIGIN_MAX_STDERR_BYTES) {
        const remaining = QA01_ORIGIN_MAX_STDERR_BYTES - capturedStderrBytes;
        const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
        stderrChunks.push(slice);
        capturedStderrBytes += slice.length;
        if (stderrLines.length < 50) {
          stderrLines.push(slice.toString('utf8'));
        }
        const stream = openStderrStreamIfNeeded();
        if (stream && !stderrStreamFailed) {
          stream.write(slice);
        }
        if (buf.length > remaining) {
          stderrTruncated = true;
          if (stream && !stderrStreamFailed) {
            stream.write(`\n[qa01-origin stderr truncated after ${QA01_ORIGIN_MAX_STDERR_BYTES} bytes]\n`);
          }
        }
      } else if (!stderrTruncated) {
        stderrTruncated = true;
        const stream = openStderrStreamIfNeeded();
        if (stream && !stderrStreamFailed) {
          stream.write(`\n[qa01-origin stderr truncated after ${QA01_ORIGIN_MAX_STDERR_BYTES} bytes]\n`);
        }
      }
    });
  }

  const rejectEarlyExit = () => {
    clearEarlyExitTimer();
    if (readySettled) {
      return;
    }
    readySettled = true;
    exitedEarly = true;
    startupElapsedMs = Date.now() - startedAtMs;
    const stderrPreview = formatStderrPreview(getStderrText());
    const exitDesc = `pid=${pid ?? 'none'}, exitCode=${exitCode ?? 'null'}, signal=${signalCode ?? 'null'}`;
    const stderrPart = stderrPreview ? `; stderr=${stderrPreview}` : '; stderr=(empty)';
    const logPart = stderrLogPath ? `; stderrLog=${stderrLogPath}` : '';
    readyReject(new Error(`qa01-origin exited before ready NDJSON (${exitDesc}${stderrPart}${logPart})`));
  };

  proc.on('error', (err) => {
    spawnError = {
      message: err?.message ?? String(err),
      code: err?.code ?? null,
      errno: err?.errno ?? null,
      syscall: err?.syscall ?? null,
    };
    exitedAtUtc = exitedAtUtc ?? new Date().toISOString();
    clearEarlyExitTimer();
    if (!readySettled) {
      readySettled = true;
      exitedEarly = true;
      startupElapsedMs = Date.now() - startedAtMs;
      const logPart = stderrLogPath ? `; stderrLog=${stderrLogPath}` : '';
      readyReject(
        new Error(
          `qa01-origin failed to start (pid=${pid ?? 'none'}, code=${spawnError.code ?? 'unknown'}): ${spawnError.message}${logPart}`,
        ),
      );
    }
    notifyClosed();
  });

  proc.on('exit', (code, signal) => {
    exitCode = code;
    signalCode = signal;
    exitedAtUtc = exitedAtUtc ?? new Date().toISOString();
    if (readyReceived && !stopping && !terminatedByHarness) {
      exitedUnexpectedly = true;
    }
    if (!readySettled) {
      if (closed) {
        rejectEarlyExit();
      } else if (!earlyExitTimer) {
        earlyExitTimer = setTimeout(rejectEarlyExit, QA01_ORIGIN_EARLY_EXIT_FLUSH_MS);
        earlyExitTimer.unref?.();
      }
    }
  });

  proc.on('close', (code, signal) => {
    closed = true;
    if (exitCode === null && code !== null) {
      exitCode = code;
    }
    if (signalCode === null && signal !== null) {
      signalCode = signal;
    }
    exitedAtUtc = exitedAtUtc ?? new Date().toISOString();
    if (readyReceived && !stopping && !terminatedByHarness) {
      exitedUnexpectedly = true;
    }
    if (!readySettled) {
      rejectEarlyExit();
    }
    notifyClosed();
  });

  return {
    proc,
    events,
    stderrLines,
    waitForReady(timeoutMs = QA01_ORIGIN_READY_TIMEOUT_MS) {
      const effectiveTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? Math.min(Math.round(timeoutMs), QA01_ORIGIN_READY_TIMEOUT_MS)
          : QA01_ORIGIN_READY_TIMEOUT_MS;
      readyTimeoutLimitMs = effectiveTimeoutMs;

      return new Promise((resolve, reject) => {
        let done = false;

        const onResolve = (evt) => {
          if (done) return;
          done = true;
          clearWaitTimer();
          resolve(evt);
        };

        const onReject = (err) => {
          if (done) return;
          done = true;
          clearWaitTimer();
          reject(err);
        };

        clearWaitTimer();
        waitTimer = setTimeout(() => {
          if (done) return;
          done = true;
          waitTimer = null;
          readyTimedOut = true;
          aliveAtReadyTimeout = exitCode === null && signalCode === null && !spawnError;
          startupElapsedMs = Date.now() - startedAtMs;
          if (!readySettled) {
            readySettled = true;
            clearEarlyExitTimer();
          }
          const stderrPreview = formatStderrPreview(getStderrText());
          const stateDesc = `pid=${pid ?? 'none'}, alive=${aliveAtReadyTimeout}, exitCode=${exitCode ?? 'null'}, signal=${signalCode ?? 'null'}, events=${events.length}`;
          const stderrPart = stderrPreview ? `; stderr=${stderrPreview}` : '; stderr=(empty)';
          const logPart = stderrLogPath ? `; stderrLog=${stderrLogPath}` : '';
          reject(
            new Error(
              `Timed out waiting for qa01-origin ready NDJSON after ${effectiveTimeoutMs}ms (${stateDesc}${stderrPart}${logPart})`,
            ),
          );
        }, effectiveTimeoutMs);

        readyPromise.then(onResolve, onReject);
      });
    },
    getDiagnostics() {
      const fullStderr = getStderrText();
      const stderrExcerpt =
        fullStderr.length > QA01_ORIGIN_REPORT_STDERR_EXCERPT_CHARS
          ? `${fullStderr.slice(0, QA01_ORIGIN_REPORT_STDERR_EXCERPT_CHARS)}...[truncated]`
          : fullStderr;
      return {
        pid,
        startedAtUtc,
        readyAtUtc,
        exitedAtUtc,
        startupElapsedMs,
        readyTimeoutMs: readyTimeoutLimitMs,
        readyReceived,
        readyTimedOut,
        aliveAtReadyTimeout,
        exitedEarly,
        exitedUnexpectedly,
        terminatedByHarness,
        exitCode,
        signalCode,
        spawnError,
        eventCount: events.length,
        ndjsonLogPath,
        stderrLogPath: stderrPersisted ? stderrLogPath : null,
        stderrBytes: totalStderrBytes,
        stderrCapturedBytes: capturedStderrBytes,
        stderrMaxBytes: QA01_ORIGIN_MAX_STDERR_BYTES,
        stderrTruncated,
        stderrExcerpt,
      };
    },
    stop({ persistStderr = false } = {}) {
      if (stopPromise) {
        if (persistStderr) {
          return stopPromise.then(() => ensureStderrPersisted());
        }
        return stopPromise;
      }
      stopping = true;
      clearWaitTimer();
      clearEarlyExitTimer();

      stopPromise = (async () => {
        if (!closed && !spawnError) {
          const stillAlive = exitCode === null && signalCode === null;
          if (stillAlive) {
            terminatedByHarness = true;
            try {
              proc.kill();
            } catch {
              // ignore
            }
          }

          await new Promise((resolve) => {
            if (closed || spawnError) {
              resolve();
              return;
            }
            let settled = false;
            let forceKillTimer = null;
            let giveUpTimer = null;
            const finish = () => {
              if (settled) return;
              settled = true;
              if (forceKillTimer) {
                clearTimeout(forceKillTimer);
                forceKillTimer = null;
              }
              if (giveUpTimer) {
                clearTimeout(giveUpTimer);
                giveUpTimer = null;
              }
              resolve();
            };
            closeWaiters.push(finish);
            if (stillAlive) {
              forceKillTimer = setTimeout(() => {
                if (!closed && exitCode === null && signalCode === null) {
                  try {
                    proc.kill('SIGKILL');
                  } catch {
                    // ignore
                  }
                }
              }, QA01_ORIGIN_STOP_FORCE_KILL_MS);
              forceKillTimer.unref?.();
            }
            giveUpTimer = setTimeout(finish, QA01_ORIGIN_STOP_TIMEOUT_MS);
            giveUpTimer.unref?.();
          });
        }

        if (!readySettled) {
          readySettled = true;
          readyReject(new Error(`qa01-origin stopped before ready NDJSON (pid=${pid ?? 'none'})`));
        }

        if (rl) {
          try {
            rl.close();
          } catch {
            // ignore
          }
        }
        try {
          proc.stdout?.destroy();
        } catch {
          // ignore
        }
        try {
          proc.stderr?.destroy();
        } catch {
          // ignore
        }

        await closeWriteStream(logStream);
        await closeWriteStream(stderrStream);

        if (persistStderr) {
          ensureStderrPersisted();
        }
      })();

      return stopPromise;
    },
  };
}

/**
 * Executes QA-01 integrated product runtime acceptance.
 */
export async function runQa01(options = {}) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    appExePath = undefined,
    expectedAppSha256 = undefined,
    artifactHashesFile = undefined,
    devtoolsDir = undefined,
    qa01OriginPath = undefined,
    appDbPath = undefined,
    defaultDownloadsDir = undefined,
    saveDir = undefined,
    selectorsFile = undefined,
    outputDir = undefined,
    expectedBytes = QA01_DEFAULT_EXPECTED_BYTES,
    minInitialConcurrency = QA01_MIN_INITIAL_CONCURRENCY,
    stopTargetPercent = 45,
    stopTolerancePercent = 10,
    originReadyTimeoutMs = QA01_ORIGIN_READY_TIMEOUT_MS,
    downloadTimeoutMs = 300_000,
    pythonExe = 'python',
    nodeExe = process.execPath,
  } = options;

  const startedAtUtc = new Date().toISOString();
  const missingPrerequisites = [];
  const failures = [];
  const certifiedChecks = {
    pinnedAppVerified: false,
    dbAbsentBeforeStart: false,
    uiaPreflightPassed: false,
    originReadyVerified: false,
    targetOutputAbsentBeforeStart: false,
    eightConcurrentRangesObserved: false,
    stoppedAroundTargetWithinTolerance: false,
    sqliteCheckpoint1PersistedOffsets: false,
    resumedInGuiFromPersistedOffsets: false,
    workStealingObserved: false,
    uiSegmentsObserved: false,
    finalFileSizeAndSha256Matched: false,
  };

  // 1. Validate selectors override file if supplied
  let selectors;
  try {
    selectors = loadSelectors(selectorsFile);
  } catch (err) {
    failures.push(`Invalid selectors configuration: ${err.message}`);
    selectors = loadSelectors();
  }

  // 2. Verify pinned actual shipping VelocityDM.exe
  const appAudit = verifyPinnedProductBinary({
    role: 'app',
    filePath: appExePath,
    expectedSha256: expectedAppSha256,
    hashFilePath: artifactHashesFile,
    requireHashPin: true,
    auditPe: true,
    peOptions: {
      requireVersionInfo: false,
      requireAsInvoker: true,
      expectedOriginalFilename: 'VelocityDM.exe',
    },
  });
  missingPrerequisites.push(...appAudit.missingPrerequisites);
  failures.push(...appAudit.failures);
  certifiedChecks.pinnedAppVerified = appAudit.status === 'OK';

  // 3. Verify qa01-origin-v1/origin.mjs path
  const resolvedOrigin = resolveDevtoolsAssetPath(
    qa01OriginPath,
    devtoolsDir,
    path.join('qa01-origin-v1', 'origin.mjs'),
  );
  if (!resolvedOrigin || !fs.existsSync(resolvedOrigin) || !fs.statSync(resolvedOrigin).isFile()) {
    missingPrerequisites.push(
      `Missing QA-01 origin producer script qa01-origin-v1/origin.mjs (${resolvedOrigin ?? 'pass --qa01-origin-path or --devtools-dir'}).`,
    );
  }

  // 4. Verify actual app DB is ABSENT before starting (never touch existing user DB)
  const resolvedDbPath = appDbPath ? path.resolve(appDbPath) : getDefaultAppDbPath();
  const dbGuard = checkAppDbAbsentBeforeStart(resolvedDbPath);
  if (!dbGuard.isolated) {
    missingPrerequisites.push(dbGuard.reason);
  } else {
    certifiedChecks.dbAbsentBeforeStart = true;
  }

  // 5. Verify Windows platform + interactive UIA preflight
  let uiaPreflight = null;
  if (process.platform !== 'win32') {
    missingPrerequisites.push(`QA-01 requires Windows UI Automation on win32 (current platform: ${process.platform}).`);
  } else if (missingPrerequisites.length === 0 && failures.length === 0) {
    const pf = await runUiaDriver(['-Action', 'preflight']);
    uiaPreflight = pf.parsed;
    if (pf.exitCode === 2 || !pf.parsed?.ok) {
      missingPrerequisites.push(
        `Windows UI Automation preflight blocked: ${pf.parsed?.reason ?? 'non-interactive session'}.`,
      );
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
      caseId: 'QA-01',
      ...verdict,
      startedAtUtc,
      finishedAtUtc: new Date().toISOString(),
      appArtifact: appAudit,
      originPath: resolvedOrigin,
      appDbPath: resolvedDbPath,
      uiaPreflight,
      certifiedChecks,
    };
    writeJsonReport(outputDir, 'qa01-report.json', report);
    return report;
  }

  // Prepare isolated run workdir (unique WebView2 user-data dir + selectors snapshot + evidence dir).
  // Shipping App A writes to the real default Downloads folder (read-only Save to metadata);
  // never read, overwrite, or remove pre-existing files in user directories.
  const runRoot = outputDir
    ? path.resolve(outputDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'velocitydm-qa01-'));
  fs.mkdirSync(runRoot, { recursive: true });
  const webView2UserDataDir = path.join(runRoot, `webview2-profile-${Date.now()}`);
  const evidenceDir = path.join(runRoot, 'evidence');
  fs.mkdirSync(webView2UserDataDir, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });

  const resolvedDefaultDownloadsDir = defaultDownloadsDir
    ? path.resolve(defaultDownloadsDir)
    : getDefaultDownloadsDir();
  const explicitSaveDir = typeof saveDir === 'string' && saveDir.trim().length > 0
    ? path.resolve(saveDir.trim())
    : null;
  const approvedSaveDirs = [
    ...(resolvedDefaultDownloadsDir ? [resolvedDefaultDownloadsDir] : []),
    ...(explicitSaveDir ? [explicitSaveDir] : []),
  ];

  const resolvedSelectorsPath = path.join(runRoot, 'qa01-selectors.resolved.json');
  fs.writeFileSync(resolvedSelectorsPath, `${JSON.stringify(selectors, null, 2)}\n`, 'utf8');

  const ndjsonLogPath = path.join(runRoot, 'qa01-origin-events.ndjson');
  const stderrLogPath = path.join(runRoot, 'qa01-origin-stderr.log');
  const origin = startOriginProducer(resolvedOrigin, nodeExe, {
    ndjsonLogPath,
    stderrLogPath,
  });

  let session1Pid = null;
  let session2Pid = null;
  let readyEvent = null;
  let expectedFixtureFileName = null;
  let session2ResumeFileName = null;
  let targetGuard = null;
  let reportedSaveTo = null;
  let outputValidation = null;
  let stopToleranceEvidence = null;
  let sqliteCheckpoint1 = null;
  let sqliteCheckpoint2 = null;
  let originAnalysis = null;
  let uiaAddResult = null;
  let uiaResumeResult = null;
  let uiSegmentSnapshots = [];
  let finalFileEvidence = null;

  const stopAppPidIfRunning = async (pid) => {
    if (!pid) return;
    await runUiaDriver(['-Action', 'stop-pid', '-TargetPid', String(pid)]);
  };

  try {
    // Step 1: Wait for origin ready event & verify exact synthetic fixture target is absent before launch
    readyEvent = await origin.waitForReady(originReadyTimeoutMs);
    certifiedChecks.originReadyVerified = true;

    expectedFixtureFileName = resolveExpectedFixtureFileName(readyEvent);
    if (!expectedFixtureFileName) {
      failures.push(`QA-01 origin ready event did not supply a valid synthetic fixture filename: ${JSON.stringify(readyEvent)}`);
      throw new Error('ORIGIN_FILENAME_FAILED');
    }

    if (approvedSaveDirs.length === 0) {
      missingPrerequisites.push(
        'Unable to resolve default Downloads folder (USERPROFILE unavailable and --default-downloads-dir not set). Refusing to write to unapproved user paths.',
      );
      throw new Error('TARGET_DIR_BLOCKED');
    }

    for (const dirToCheck of approvedSaveDirs) {
      const checkRes = checkTargetFileAbsentBeforeStart({
        targetDir: dirToCheck,
        fileName: expectedFixtureFileName,
      });
      targetGuard = checkRes;
      if (!checkRes.absent) {
        missingPrerequisites.push(checkRes.reason);
        throw new Error('TARGET_FILE_BLOCKED');
      }
    }
    certifiedChecks.targetOutputAbsentBeforeStart = true;

    // Step 2: Launch exact shipping VelocityDM.exe (Session 1) with isolated WebView2 profile
    const appEnv = {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: webView2UserDataDir,
    };
    const appProc1 = spawn(appAudit.filePath, [], {
      env: appEnv,
      stdio: 'ignore',
      windowsHide: false,
    });
    session1Pid = appProc1.pid;

    const winWait1 = await runUiaDriver([
      '-Action', 'wait-window',
      '-TargetPid', String(session1Pid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa01-s1-wait',
    ]);
    if (winWait1.exitCode !== 0 || !winWait1.parsed?.ok) {
      failures.push(`Session 1 VelocityDM main window did not appear: ${JSON.stringify(winWait1.parsed)}`);
      throw new Error('SESSION1_WINDOW_FAILED');
    }

    // Step 3: Drive real production AddDownloadWindow UI to add & start 512MB download
    const addDriverArgs = [
      '-Action', 'add-download',
      '-TargetPid', String(session1Pid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-Url', readyEvent.url,
      '-AllowedSaveDirs', approvedSaveDirs.join(path.delimiter),
      '-ExpectedFileName', expectedFixtureFileName,
      '-ConnectionsValue', String(minInitialConcurrency),
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa01-s1-add',
    ];
    if (explicitSaveDir) {
      addDriverArgs.push('-SaveDir', explicitSaveDir);
    }

    uiaAddResult = await runUiaDriver(addDriverArgs);
    if (uiaAddResult.exitCode === 2 || uiaAddResult.parsed?.status === 'BLOCKED') {
      missingPrerequisites.push(
        uiaAddResult.parsed?.reason ??
          `Session 1 UI add-download blocked on unapproved save directory or pre-existing target file: ${JSON.stringify(uiaAddResult.parsed)}`,
      );
      throw new Error('SESSION1_ADD_BLOCKED');
    }
    if (uiaAddResult.exitCode !== 0 || !uiaAddResult.parsed?.ok) {
      failures.push(`Session 1 UI add-download failed: ${JSON.stringify(uiaAddResult.parsed)}`);
      throw new Error('SESSION1_ADD_FAILED');
    }

    // Defense-in-depth assertions on UIA AddDownloadWindow result (never accept unrelated dashboard click)
    const addParsed = uiaAddResult.parsed;
    reportedSaveTo = typeof addParsed.reportedSaveTo === 'string' && addParsed.reportedSaveTo.trim().length > 0
      ? addParsed.reportedSaveTo.trim()
      : null;

    if (
      !matchesExactUiLabel(addParsed.clickedSubmitButton, selectors.modalSubmitButton) ||
      matchesExactUiLabel(addParsed.clickedSubmitButton, selectors.excludedModalSubmitLabels)
    ) {
      failures.push(
        `Session 1 UI add-download clicked unexpected button "${addParsed.clickedSubmitButton ?? ''}" instead of modal submit button (${selectors.modalSubmitButton.join(' / ')}).`,
      );
      throw new Error('SESSION1_ADD_FAILED');
    }
    if (!matchesComboBoxOption(addParsed.whenAddedSelected, selectors.whenAddedStartOption)) {
      failures.push(
        `Session 1 UI add-download did not verify When added option (${selectors.whenAddedStartOption.join(' / ')}); observed "${addParsed.whenAddedSelected ?? ''}".`,
      );
      throw new Error('SESSION1_ADD_FAILED');
    }
    if (
      !matchesComboBoxOption(
        addParsed.connectionsSelected,
        selectors.connectionsOption8,
        String(minInitialConcurrency),
      )
    ) {
      failures.push(
        `Session 1 UI add-download did not verify Connections=${minInitialConcurrency}; observed "${addParsed.connectionsSelected ?? ''}".`,
      );
      throw new Error('SESSION1_ADD_FAILED');
    }
    if (addParsed.modalClosedAfterSubmit !== true) {
      failures.push('Session 1 UI add-download did not verify AddDownloadWindow closed after submit.');
      throw new Error('SESSION1_ADD_FAILED');
    }
    if (reportedSaveTo) {
      const saveDirCheck = validateReportedSaveDir({ reportedSaveTo, approvedSaveDirs });
      if (!saveDirCheck.approved) {
        missingPrerequisites.push(saveDirCheck.reason);
        throw new Error('SESSION1_SAVEDIR_BLOCKED');
      }
    }

    // Step 4: Observe progress and stop exact started PID around 45%
    const phase1Deadline = Date.now() + downloadTimeoutMs;
    let observedStopPercent = null;
    while (Date.now() < phase1Deadline) {
      const statusRes = await runUiaDriver([
        '-Action', 'read-status',
        '-TargetPid', String(session1Pid),
        '-SelectorsJsonPath', resolvedSelectorsPath,
        '-TimeoutMs', '5000',
      ]);
      const uiPct = typeof statusRes.parsed?.maxPercent === 'number' ? statusRes.parsed.maxPercent : null;
      if (Array.isArray(statusRes.parsed?.segmentTexts) && statusRes.parsed.segmentTexts.length > 0) {
        uiSegmentSnapshots.push({
          phase: 1,
          timestampMs: Date.now(),
          segmentTexts: statusRes.parsed.segmentTexts,
        });
      }

      // Cross-check progress from read-only SQLite if DB exists yet
      let dbPct = null;
      if (fs.existsSync(resolvedDbPath)) {
        const snap = await readSqliteEvidenceReadOnly(resolvedDbPath, { pythonExe });
        const row = snap.evidence?.downloads?.find((d) => d.url === readyEvent.url) ?? snap.evidence?.downloads?.[0];
        if (row && typeof row.downloadedBytes === 'number' && expectedBytes > 0) {
          dbPct = Number(((row.downloadedBytes / expectedBytes) * 100).toFixed(2));
        }
      }

      const bestPct = dbPct ?? uiPct;
      if (bestPct !== null && bestPct >= stopTargetPercent - Math.min(3, stopTolerancePercent)) {
        observedStopPercent = bestPct;
        break;
      }
      await sleep(300);
    }

    // Stop exact Session 1 PID immediately
    const stopRes = await runUiaDriver(['-Action', 'stop-pid', '-TargetPid', String(session1Pid)]);
    if (stopRes.exitCode !== 0 || !stopRes.parsed?.ok) {
      failures.push(`Failed to stop exact Session 1 PID ${session1Pid}: ${JSON.stringify(stopRes.parsed)}`);
      throw new Error('SESSION1_STOP_FAILED');
    }
    session1Pid = null;
    await sleep(600);

    const phase1EndEventIndex = origin.events.length - 1;

    // Step 5: Read-only SQLite evidence after stop (Checkpoint 1)
    sqliteCheckpoint1 = await readSqliteEvidenceReadOnly(resolvedDbPath, { pythonExe });
    writeJsonReport(runRoot, 'qa01-sqlite-checkpoint1.json', sqliteCheckpoint1);

    if (!sqliteCheckpoint1.ok || !sqliteCheckpoint1.evidence) {
      failures.push(`Read-only SQLite Checkpoint 1 failed: ${sqliteCheckpoint1.error}`);
      throw new Error('CHECKPOINT1_SQLITE_FAILED');
    }

    const cp1Download =
      sqliteCheckpoint1.evidence.downloads.find((d) => d.url === readyEvent.url) ??
      sqliteCheckpoint1.evidence.downloads[0] ??
      null;
    const cp1Segments = cp1Download?.id
      ? sqliteCheckpoint1.evidence.segments.filter((s) => s.downloadId === cp1Download.id || s.downloadId === null)
      : sqliteCheckpoint1.evidence.segments;

    if (!cp1Download) {
      failures.push('Checkpoint 1 read-only SQLite contained no download row for QA-01 URL.');
      throw new Error('CHECKPOINT1_NO_DOWNLOAD');
    }

    // Verify DB saveDir & exact fixture output path against approved download folders
    const cp1OutputCheck = resolveAndValidateQa01OutputPath({
      downloadRow: cp1Download,
      reportedSaveTo,
      expectedFileName: expectedFixtureFileName,
      approvedSaveDirs,
    });
    if (cp1OutputCheck.status === 'BLOCKED') {
      missingPrerequisites.push(cp1OutputCheck.reason);
      throw new Error('CHECKPOINT1_SAVEDIR_BLOCKED');
    }
    if (!cp1OutputCheck.ok) {
      failures.push(`Checkpoint 1 DB saveDir/output validation failed: ${cp1OutputCheck.reason}`);
    }

    const cp1ActualPct =
      typeof cp1Download.downloadedBytes === 'number' && expectedBytes > 0
        ? Number(((cp1Download.downloadedBytes / expectedBytes) * 100).toFixed(2))
        : observedStopPercent;

    stopToleranceEvidence = evaluateStopTolerance({
      observedPercent: cp1ActualPct,
      targetPercent: stopTargetPercent,
      tolerancePercent: stopTolerancePercent,
    });
    certifiedChecks.stoppedAroundTargetWithinTolerance = stopToleranceEvidence.withinTolerance;
    if (!stopToleranceEvidence.withinTolerance) {
      failures.push(
        `App stop percentage ${cp1ActualPct}% was outside recorded tolerance [${stopToleranceEvidence.minAllowedPercent}%, ${stopToleranceEvidence.maxAllowedPercent}%] around ${stopTargetPercent}%.`,
      );
    }

    const progressedSegs = cp1Segments.filter((s) => s.currentByte > s.startByte);
    certifiedChecks.sqliteCheckpoint1PersistedOffsets =
      progressedSegs.length > 0 &&
      typeof cp1Download.downloadedBytes === 'number' &&
      cp1Download.downloadedBytes > 0 &&
      cp1Download.downloadedBytes < expectedBytes;
    if (!certifiedChecks.sqliteCheckpoint1PersistedOffsets) {
      failures.push(
        `Checkpoint 1 SQLite did not prove persisted partial byte offsets (downloadedBytes=${cp1Download.downloadedBytes}, progressedSegments=${progressedSegs.length}).`,
      );
    }

    // Exact DownloadList filename the driver must select if Resume is initially disabled (no guessing)
    session2ResumeFileName = resolveSession2ResumeFileName({
      expectedFixtureFileName,
      downloadRow: cp1Download,
      outputCheck: cp1OutputCheck,
    });
    if (!session2ResumeFileName.ok) {
      failures.push(`Session 2 Resume target filename could not be verified: ${session2ResumeFileName.reason}`);
      throw new Error('SESSION2_RESUME_FILENAME_FAILED');
    }

    // Step 6: Reopen exact VelocityDM.exe (Session 2) against SAME DB and click Resume in GUI
    const appProc2 = spawn(appAudit.filePath, [], {
      env: appEnv,
      stdio: 'ignore',
      windowsHide: false,
    });
    session2Pid = appProc2.pid;

    const winWait2 = await runUiaDriver([
      '-Action', 'wait-window',
      '-TargetPid', String(session2Pid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-TimeoutMs', '25000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa01-s2-wait',
    ]);
    if (winWait2.exitCode !== 0 || !winWait2.parsed?.ok) {
      failures.push(`Session 2 VelocityDM main window did not appear: ${JSON.stringify(winWait2.parsed)}`);
      throw new Error('SESSION2_WINDOW_FAILED');
    }

    await sleep(800);
    uiaResumeResult = await runUiaDriver([
      '-Action', 'resume-download',
      '-TargetPid', String(session2Pid),
      '-SelectorsJsonPath', resolvedSelectorsPath,
      '-ExpectedFileName', session2ResumeFileName.fileName,
      '-TimeoutMs', '20000',
      '-EvidenceDir', evidenceDir,
      '-EvidenceTag', 'qa01-s2-resume',
    ]);
    if (uiaResumeResult.exitCode !== 0 || !uiaResumeResult.parsed?.ok) {
      failures.push(`Session 2 GUI Resume failed: ${JSON.stringify(uiaResumeResult.parsed)}`);
      throw new Error('SESSION2_RESUME_FAILED');
    }
    if (Array.isArray(uiaResumeResult.parsed?.segmentTexts) && uiaResumeResult.parsed.segmentTexts.length > 0) {
      uiSegmentSnapshots.push({
        phase: 2,
        timestampMs: Date.now(),
        segmentTexts: uiaResumeResult.parsed.segmentTexts,
      });
    }

    // Step 7: Wait for completion in Session 2 while collecting UI segment evidence
    const phase2Deadline = Date.now() + downloadTimeoutMs;
    let completedRow = null;
    while (Date.now() < phase2Deadline) {
      const statusRes = await runUiaDriver([
        '-Action', 'read-status',
        '-TargetPid', String(session2Pid),
        '-SelectorsJsonPath', resolvedSelectorsPath,
        '-TimeoutMs', '5000',
      ]);
      if (Array.isArray(statusRes.parsed?.segmentTexts) && statusRes.parsed.segmentTexts.length > 0) {
        uiSegmentSnapshots.push({
          phase: 2,
          timestampMs: Date.now(),
          segmentTexts: statusRes.parsed.segmentTexts,
        });
      }

      const snap = await readSqliteEvidenceReadOnly(resolvedDbPath, { pythonExe });
      const row = snap.evidence?.downloads?.find((d) => d.url === readyEvent.url) ?? snap.evidence?.downloads?.[0];
      if (row && String(row.status).toLowerCase() === 'completed') {
        completedRow = row;
        sqliteCheckpoint2 = snap;
        break;
      }
      if (row && String(row.status).toLowerCase() === 'failed') {
        failures.push(`QA-01 download transitioned to status=failed: ${JSON.stringify(row)}`);
        break;
      }
      await sleep(500);
    }

    if (!completedRow) {
      failures.push(`QA-01 download did not reach status=completed within ${downloadTimeoutMs} ms.`);
    }
    if (sqliteCheckpoint2) {
      writeJsonReport(runRoot, 'qa01-sqlite-checkpoint2.json', sqliteCheckpoint2);
    }

    certifiedChecks.uiSegmentsObserved = uiSegmentSnapshots.length > 0;
    if (!certifiedChecks.uiSegmentsObserved) {
      failures.push('No UI segment indicators were observed via Windows UI Automation during Session 1 or Session 2.');
    }

    // Step 8: Analyze complete origin NDJSON evidence (8 concurrent ranges, work stealing, resume offsets)
    originAnalysis = analyzeQa01OriginEvents(origin.events, {
      expectedBytes,
      minInitialConcurrency,
      phase1EndEventIndex,
      checkpoint1Segments: cp1Segments,
    });
    certifiedChecks.eightConcurrentRangesObserved =
      originAnalysis.highestConcurrency >= minInitialConcurrency &&
      originAnalysis.initialRangeCount >= minInitialConcurrency;
    certifiedChecks.workStealingObserved = originAnalysis.workStealingObserved;
    certifiedChecks.resumedInGuiFromPersistedOffsets = originAnalysis.resumeFromPersistedOffsetsVerified;
    failures.push(...originAnalysis.failures);

    // Step 9: Verify DB saveDir + exact reported output path, size (512,000,000 bytes) & SHA-256
    outputValidation = resolveAndValidateQa01OutputPath({
      downloadRow: completedRow ?? cp1Download,
      reportedSaveTo,
      expectedFileName: expectedFixtureFileName,
      approvedSaveDirs,
    });
    if (outputValidation.status === 'BLOCKED') {
      missingPrerequisites.push(outputValidation.reason);
      throw new Error('FINAL_OUTPUT_BLOCKED');
    }
    if (!outputValidation.ok) {
      failures.push(`QA-01 output path validation failed: ${outputValidation.reason}`);
    } else if (!fs.existsSync(outputValidation.outputPath)) {
      failures.push(
        `QA-01 completed output file not found on disk at exact verified path: ${outputValidation.outputPath}.`,
      );
    } else {
      const digest = await computeFileSha256Streaming(outputValidation.outputPath);
      const sizeMatch = digest.sizeBytes === expectedBytes;
      const hashMatch = digest.sha256.toLowerCase() === String(readyEvent.sha256).toLowerCase();
      finalFileEvidence = {
        filePath: outputValidation.outputPath,
        saveDir: outputValidation.saveDir,
        fileName: outputValidation.fileName,
        expectedBytes,
        actualBytes: digest.sizeBytes,
        sizeMatch,
        expectedSha256: String(readyEvent.sha256).toLowerCase(),
        actualSha256: digest.sha256.toLowerCase(),
        hashMatch,
      };
      certifiedChecks.finalFileSizeAndSha256Matched = sizeMatch && hashMatch;
      if (!sizeMatch) {
        failures.push(`QA-01 final file size mismatch: expected ${expectedBytes}, got ${digest.sizeBytes}.`);
      }
      if (!hashMatch) {
        failures.push(`QA-01 final file SHA-256 mismatch: expected ${readyEvent.sha256}, got ${digest.sha256}.`);
      }
    }
  } catch (err) {
    if (
      !String(err.message).endsWith('_FAILED') &&
      !String(err.message).endsWith('_BLOCKED') &&
      !String(err.message).startsWith('CHECKPOINT1_')
    ) {
      failures.push(`QA-01 runtime error: ${err.message}`);
    }
  } finally {
    await stopAppPidIfRunning(session1Pid);
    await stopAppPidIfRunning(session2Pid);
    await origin.stop({
      persistStderr: failures.length > 0 || !certifiedChecks.originReadyVerified,
    });
  }

  const verdict = evaluateAcceptanceVerdict({
    missingPrerequisites,
    failures,
    certifiedChecks,
    requiredCertifiedChecks,
  });

  const report = {
    caseId: 'QA-01',
    ...verdict,
    startedAtUtc,
    finishedAtUtc: new Date().toISOString(),
    appArtifact: appAudit,
    originPath: resolvedOrigin,
    originProcess: origin.getDiagnostics(),
    appDbPath: resolvedDbPath,
    webView2UserDataDir,
    defaultDownloadsDir: resolvedDefaultDownloadsDir,
    approvedSaveDirs,
    expectedFixtureFileName,
    session2ResumeFileName,
    targetGuard,
    reportedSaveTo,
    outputValidation,
    stopToleranceEvidence,
    uiaAddResult: uiaAddResult?.parsed ?? null,
    uiaResumeResult: uiaResumeResult?.parsed ?? null,
    uiSegmentSnapshots: uiSegmentSnapshots.slice(0, 20),
    originAnalysis,
    finalFileEvidence,
    certifiedChecks,
  };

  writeJsonReport(outputDir ?? runRoot, 'qa01-report.json', report);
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
      case '--artifact-hashes-file': opts.artifactHashesFile = next(); break;
      case '--devtools-dir': opts.devtoolsDir = next(); break;
      case '--qa01-origin-path': opts.qa01OriginPath = next(); break;
      case '--app-db-path': opts.appDbPath = next(); break;
      case '--default-downloads-dir': opts.defaultDownloadsDir = next(); break;
      case '--save-dir': opts.saveDir = next(); break;
      case '--selectors-file': opts.selectorsFile = next(); break;
      case '--output-dir': opts.outputDir = next(); break;
      case '--expected-bytes': opts.expectedBytes = Number(next()); break;
      case '--stop-target-percent': opts.stopTargetPercent = Number(next()); break;
      case '--stop-tolerance-percent': opts.stopTolerancePercent = Number(next()); break;
      case '--download-timeout-ms': opts.downloadTimeoutMs = Number(next()); break;
      case '--python-exe': opts.pythonExe = next(); break;
      default: throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  runQa01(parseCliArgs(process.argv.slice(2)))
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exitCode = report.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = EXIT_FAIL;
    });
}
