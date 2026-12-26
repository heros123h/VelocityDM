/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — Origin Evidence &
 * HLS Manifest Analyzers.
 *
 * Pure deterministic parsers & evaluators for VelocityDM-devtools producers:
 * - QA-01: qa01-origin-v1/origin.mjs (512,000,000 bytes dynamic loopback origin)
 *   NDJSON: ready {url, sha256, bytes, baseSegmentBytes} + request/close
 *   {start, end, active, highestConcurrency}.
 * - QA-02: qa02-origin-v2/origin.py (cookie-gated loopback ZIP origin)
 *   NDJSON: ready {url, name, bytes, sha256} + authorized/closed with ms timestamps
 *   and strict zero-cookie-leakage enforcement.
 * - QA-03: qa03-original-media-v1/index.m3u8 (1080p + 720p non-DRM HLS fixture).
 */

import { assertLoopbackUrl, isValidSha256Hex } from './acceptance-common.mjs';

export const QA01_DEFAULT_EXPECTED_BYTES = 512_000_000;
export const QA01_MIN_INITIAL_CONCURRENCY = 8;
export const QA02_MAX_DIALOG_LATENCY_MS = 250;

/**
 * Parses a single NDJSON line and normalizes its event kind (`event`, `type`, or `kind`).
 */
export function parseNdjsonLine(line) {
  if (typeof line !== 'string') {
    return null;
  }
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`NDJSON line is not a JSON object: ${trimmed.slice(0, 120)}`);
  }
  const eventType = String(parsed.event ?? parsed.type ?? parsed.kind ?? '').trim().toLowerCase();
  return {
    ...parsed,
    _eventType: eventType,
    _rawLine: trimmed,
  };
}

export function extractEventTimestampMs(evt) {
  for (const key of ['timestampMs', 'tsMs', 'timeMs', 'epochMs', 'ms', 'ts', 'timestamp']) {
    const val = evt?.[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      // Distinguish epoch seconds vs epoch ms when plausible
      return val < 1e11 ? Math.round(val * 1000) : Math.round(val);
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const asNum = Number(val);
      if (Number.isFinite(asNum) && asNum > 0) {
        return asNum < 1e11 ? Math.round(asNum * 1000) : Math.round(asNum);
      }
      const parsedDate = Date.parse(val);
      if (Number.isFinite(parsedDate) && parsedDate > 0) {
        return parsedDate;
      }
    }
  }
  return null;
}

/**
 * Evaluates whether an observed stop percentage falls within the recorded
 * tolerance around the target stop percentage (e.g. 45% ± 10%).
 */
export function evaluateStopTolerance({
  observedPercent,
  targetPercent = 45,
  tolerancePercent = 10,
}) {
  const minAllowed = targetPercent - tolerancePercent;
  const maxAllowed = targetPercent + tolerancePercent;
  const valid =
    typeof observedPercent === 'number' &&
    Number.isFinite(observedPercent) &&
    observedPercent >= minAllowed &&
    observedPercent <= maxAllowed;

  return {
    observedPercent,
    targetPercent,
    tolerancePercent,
    minAllowedPercent: minAllowed,
    maxAllowedPercent: maxAllowed,
    withinTolerance: valid,
  };
}

/**
 * Analyzes QA-01 origin NDJSON events to prove:
 * 1. Valid `ready` announcement with loopback URL, exact 512,000,000 bytes,
 *    valid SHA-256, and positive `baseSegmentBytes`.
 * 2. At least 8 concurrent initial range requests (`highestConcurrency >= 8`
 *    and >= 8 distinct initial byte ranges).
 * 3. Work stealing observed from origin range geometry (a later request splits
 *    the unconsumed tail of an earlier range: `child.start > parent.start &&
 *    child.start <= parent.end && child.end <= parent.end`, excluding exact
 *    resume continuations after the app restart boundary).
 * 4. Phase 2 (post-resume) range requests resume from persisted checkpoint1
 *    byte offsets rather than restarting already-downloaded ranges from byte 0.
 */
export function analyzeQa01OriginEvents(events, options = {}) {
  const {
    expectedBytes = QA01_DEFAULT_EXPECTED_BYTES,
    minInitialConcurrency = QA01_MIN_INITIAL_CONCURRENCY,
    phase1EndEventIndex = undefined,
    checkpoint1Segments = undefined,
    resumeOffsetToleranceBytes = 1_048_576, // allow up to 1 MiB re-read overlap on abrupt process stop flush boundary
  } = options;

  const failures = [];
  const normalized = (Array.isArray(events) ? events : []).map((evt, idx) => ({
    ...evt,
    _eventType: String(evt._eventType ?? evt.event ?? evt.type ?? evt.kind ?? '').trim().toLowerCase(),
    _index: idx,
  }));

  const readyEvent = normalized.find((e) => e._eventType === 'ready') ?? null;
  if (!readyEvent) {
    return {
      passed: false,
      ready: null,
      highestConcurrency: 0,
      initialRangeCount: 0,
      totalRangeRequests: 0,
      workStealingObserved: false,
      workStealingEvidence: [],
      resumeFromPersistedOffsetsVerified: false,
      resumeOffsetEvidence: null,
      failures: ['QA-01 origin did not emit a "ready" NDJSON event.'],
    };
  }

  try {
    assertLoopbackUrl(readyEvent.url, 'QA-01 origin ready.url');
  } catch (err) {
    failures.push(err.message);
  }

  const totalBytes = Number(readyEvent.bytes);
  const baseSegmentBytes = Number(readyEvent.baseSegmentBytes);
  const expectedSha256 = typeof readyEvent.sha256 === 'string' ? readyEvent.sha256.trim().toLowerCase() : '';

  if (!Number.isSafeInteger(totalBytes) || totalBytes !== expectedBytes) {
    failures.push(`QA-01 origin ready.bytes=${readyEvent.bytes}, expected ${expectedBytes}.`);
  }
  if (!Number.isSafeInteger(baseSegmentBytes) || baseSegmentBytes <= 0) {
    failures.push(`QA-01 origin ready.baseSegmentBytes must be a positive integer, got ${readyEvent.baseSegmentBytes}.`);
  }
  if (!isValidSha256Hex(expectedSha256)) {
    failures.push(`QA-01 origin ready.sha256 is invalid: "${readyEvent.sha256 ?? ''}".`);
  }

  const requestEvents = [];
  const closeEvents = [];
  let highestConcurrency = 0;

  for (const evt of normalized) {
    const active = Number(evt.active);
    const reportedHighest = Number(evt.highestConcurrency);
    if (Number.isFinite(active) && active > highestConcurrency) {
      highestConcurrency = active;
    }
    if (Number.isFinite(reportedHighest) && reportedHighest > highestConcurrency) {
      highestConcurrency = reportedHighest;
    }

    const start = Number(evt.start);
    const end = Number(evt.end);
    const hasValidRange =
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      end >= start;

    if (evt._eventType === 'request' && hasValidRange) {
      requestEvents.push({
        index: evt._index,
        start,
        end,
        length: end - start + 1,
        active: Number.isFinite(active) ? active : null,
        highestConcurrency: Number.isFinite(reportedHighest) ? reportedHighest : null,
        phase:
          typeof phase1EndEventIndex === 'number' && evt._index > phase1EndEventIndex
            ? 2
            : 1,
      });
    } else if (evt._eventType === 'close' && hasValidRange) {
      closeEvents.push({
        index: evt._index,
        start,
        end,
        active: Number.isFinite(active) ? active : null,
        highestConcurrency: Number.isFinite(reportedHighest) ? reportedHighest : null,
      });
    }
  }

  if (highestConcurrency < minInitialConcurrency) {
    failures.push(
      `QA-01 origin observed highestConcurrency=${highestConcurrency}, required >= ${minInitialConcurrency} concurrent ranges.`,
    );
  }

  // Determine initial distinct base-segment ranges from phase 1 only
  const phase1Requests = requestEvents.filter((r) => r.phase === 1);
  const distinctInitialStarts = new Set();
  const initialRanges = [];

  if (
    Number.isSafeInteger(baseSegmentBytes) &&
    baseSegmentBytes > 0 &&
    Number.isSafeInteger(totalBytes) &&
    totalBytes > 0
  ) {
    for (const req of phase1Requests) {
      const expectedEnd = Math.min(totalBytes - 1, req.start + baseSegmentBytes - 1);
      if (req.start % baseSegmentBytes !== 0 || req.end !== expectedEnd) {
        continue;
      }
      if (!distinctInitialStarts.has(req.start)) {
        distinctInitialStarts.add(req.start);
        initialRanges.push(req);
      }
    }
  }

  if (initialRanges.length < minInitialConcurrency) {
    failures.push(
      `QA-01 origin observed only ${initialRanges.length} distinct initial byte ranges, required >= ${minInitialConcurrency}.`,
    );
  }

  // Detect work stealing: a request within the same run phase whose range [start, end]
  // strictly splits an earlier range's [p.start, p.end] (i.e. starts strictly inside
  // the parent range and ends at or before the parent end, NOT starting at parent.start).
  const workStealingEvidence = [];
  for (let i = 1; i < requestEvents.length; i += 1) {
    const child = requestEvents[i];
    for (let j = 0; j < i; j += 1) {
      const parent = requestEvents[j];
      // Must be in the same active download phase (not a post-restart resume of a paused segment)
      if (child.phase !== parent.phase) {
        continue;
      }
      const isStrictSubRangeSplit =
        child.start > parent.start &&
        child.start <= parent.end &&
        child.end <= parent.end;
      if (isStrictSubRangeSplit) {
        workStealingEvidence.push({
          phase: child.phase,
          parentEventIndex: parent.index,
          parentRange: [parent.start, parent.end],
          stolenEventIndex: child.index,
          stolenRange: [child.start, child.end],
          stolenBytes: child.end - child.start + 1,
        });
        break;
      }
    }
  }

  const workStealingObserved = workStealingEvidence.length > 0;
  if (!workStealingObserved) {
    failures.push(
      'QA-01 origin did not record any work-stealing sub-range split (expected a faster worker to split/steal the remaining tail of an earlier range within the same phase).',
    );
  }

  // Phase 2 resume-from-persisted-byte-offsets proof
  let resumeFromPersistedOffsetsVerified = false;
  let resumeOffsetEvidence = null;

  if (typeof phase1EndEventIndex === 'number' && Array.isArray(checkpoint1Segments)) {
    const rawPhase2Requests = requestEvents.filter((r) => r.phase === 2);
    // The app makes a single 0-0 capability probe before issuing resume payload requests.
    // Exempt it only when the origin independently records its immediate one-byte completion.
    const first = rawPhase2Requests[0];
    const firstEvent = first && normalized.find((evt) => evt._index === first.index);
    const following = first && normalized.find((evt) => evt._index === first.index + 1);
    const probe = rawPhase2Requests.length > 1 && first?.start === 0 && first.end === 0 &&
      firstEvent?.range === true && firstEvent.active === 0 && Number.isSafeInteger(firstEvent.id) &&
      following?._eventType === 'close' && following.id === firstEvent.id &&
      following.start === 0 && following.end === 0 && following.sent === 1 &&
      following.active === 0 && following.finished === true
      ? { eventIndex: first.index, closeEventIndex: following._index, requestId: firstEvent.id }
      : null;
    const phase2Requests = probe ? rawPhase2Requests.slice(1) : rawPhase2Requests;
    const progressedSegments = checkpoint1Segments.filter(
      (s) =>
        Number.isSafeInteger(s.startByte) &&
        Number.isSafeInteger(s.currentByte) &&
        Number.isSafeInteger(s.endByte) &&
        s.currentByte > s.startByte,
    );

    const incompleteProgressed = progressedSegments.filter((s) => s.currentByte <= s.endByte);
    const restartViolations = [];
    const matchedResumes = [];

    if (progressedSegments.length === 0) {
      failures.push('QA-01 checkpoint1 SQLite evidence had zero segments with persisted progress (currentByte > startByte).');
    } else if (phase2Requests.length === 0) {
      failures.push('QA-01 observed zero HTTP Range requests in Phase 2 after GUI Resume.');
    } else {
      for (const req of phase2Requests) {
        // Check if this Phase 2 request restarts from startByte of an already significantly progressed segment
        const violatedSeg = progressedSegments.find((seg) => {
          const persistedProgress = seg.currentByte - seg.startByte;
          return (
            persistedProgress > resumeOffsetToleranceBytes &&
            req.start >= seg.startByte &&
            req.start < seg.currentByte - resumeOffsetToleranceBytes
          );
        });
        if (violatedSeg) {
          restartViolations.push({
            eventIndex: req.index,
            requestedRange: [req.start, req.end],
            persistedSegment: {
              segmentIndex: violatedSeg.segmentIndex,
              startByte: violatedSeg.startByte,
              currentByte: violatedSeg.currentByte,
              endByte: violatedSeg.endByte,
            },
          });
        }

        // Check if this Phase 2 request aligns with a persisted incomplete segment's currentByte
        const matchedSeg = incompleteProgressed.find(
          (seg) =>
            req.start >= Math.max(seg.startByte, seg.currentByte - resumeOffsetToleranceBytes) &&
            req.start <= seg.endByte &&
            req.end <= seg.endByte,
        );
        if (matchedSeg) {
          matchedResumes.push({
            eventIndex: req.index,
            requestedRange: [req.start, req.end],
            persistedSegmentIndex: matchedSeg.segmentIndex,
            persistedCurrentByte: matchedSeg.currentByte,
            offsetDeltaBytes: req.start - matchedSeg.currentByte,
          });
        }
      }

      if (restartViolations.length > 0) {
        failures.push(
          `QA-01 Phase 2 restarted ${restartViolations.length} already-persisted range(s) before their persisted SQLite byte offsets.`,
        );
      }
      if (matchedResumes.length === 0) {
        failures.push(
          'QA-01 Phase 2 did not issue any Range requests aligned with checkpoint1 persisted SQLite segment byte offsets.',
        );
      }

      resumeFromPersistedOffsetsVerified =
        restartViolations.length === 0 && matchedResumes.length > 0;
    }

    resumeOffsetEvidence = {
      phase2RequestCount: rawPhase2Requests.length,
      phase2PayloadRequestCount: phase2Requests.length,
      capabilityProbe: probe,
      progressedSegmentCount: progressedSegments.length,
      matchedResumes,
      restartViolations,
    };
  }

  return {
    passed: failures.length === 0,
    ready: {
      url: readyEvent.url,
      sha256: expectedSha256,
      bytes: totalBytes,
      baseSegmentBytes,
    },
    highestConcurrency,
    initialRangeCount: initialRanges.length,
    initialRanges: initialRanges.slice(0, 16),
    totalRangeRequests: requestEvents.length,
    totalCloseEvents: closeEvents.length,
    workStealingObserved,
    workStealingEvidence,
    resumeFromPersistedOffsetsVerified,
    resumeOffsetEvidence,
    failures,
  };
}

/**
 * Evaluates QA-02 browser-click to visible VelocityDM Add dialog latency (< 250 ms).
 * Fail-closed on missing, non-finite, negative, or >= maxLatencyMs values.
 */
export function evaluateQa02DialogLatency({
  browserClickEpochMs,
  browserDownloadCreatedEpochMs = undefined,
  dialogVisibleEpochMs,
  maxLatencyMs = QA02_MAX_DIALOG_LATENCY_MS,
}) {
  const failures = [];
  const hasClick = typeof browserClickEpochMs === 'number' && Number.isFinite(browserClickEpochMs) && browserClickEpochMs > 0;
  const hasDialog = typeof dialogVisibleEpochMs === 'number' && Number.isFinite(dialogVisibleEpochMs) && dialogVisibleEpochMs > 0;

  if (!hasClick) {
    failures.push('Missing certified browser click millisecond timestamp.');
  }
  if (!hasDialog) {
    failures.push('Missing certified visible VelocityDM Add dialog millisecond timestamp.');
  }

  if (failures.length > 0) {
    return {
      certified: false,
      passed: false,
      clickToDialogMs: null,
      downloadCreatedToDialogMs: null,
      maxLatencyMs,
      failures,
    };
  }

  const clickToDialogMs = dialogVisibleEpochMs - browserClickEpochMs;
  const hasDownloadCreated =
    typeof browserDownloadCreatedEpochMs === 'number' &&
    Number.isFinite(browserDownloadCreatedEpochMs) &&
    browserDownloadCreatedEpochMs > 0;
  const downloadCreatedToDialogMs = hasDownloadCreated
    ? dialogVisibleEpochMs - browserDownloadCreatedEpochMs
    : null;

  if (clickToDialogMs < 0) {
    failures.push(
      `Invalid negative click-to-dialog latency (${clickToDialogMs} ms): Add dialog timestamp precedes browser click timestamp.`,
    );
  } else if (clickToDialogMs >= maxLatencyMs) {
    failures.push(
      `Browser-click to visible Add dialog latency was ${clickToDialogMs} ms, exceeding strict < ${maxLatencyMs} ms SLA.`,
    );
  }

  return {
    certified: true,
    passed: failures.length === 0,
    browserClickEpochMs,
    browserDownloadCreatedEpochMs: hasDownloadCreated ? browserDownloadCreatedEpochMs : null,
    dialogVisibleEpochMs,
    clickToDialogMs,
    downloadCreatedToDialogMs,
    maxLatencyMs,
    failures,
  };
}

/**
 * Analyzes QA-02 origin NDJSON events (`ready`, `authorized`, `closed`) and
 * enforces strict zero-cookie-leakage across all emitted NDJSON lines.
 */
export function analyzeQa02OriginEvents(events, options = {}) {
  const { knownSyntheticCookieValues = [] } = options;
  const failures = [];
  const normalized = (Array.isArray(events) ? events : []).map((evt, idx) => ({
    ...evt,
    _eventType: String(evt._eventType ?? evt.event ?? evt.type ?? evt.kind ?? '').trim().toLowerCase(),
    _index: idx,
  }));

  // Verify no event leaks cookie headers or known synthetic cookie values
  const cookieLeaks = [];
  for (const evt of normalized) {
    const rawStr = typeof evt._rawLine === 'string' ? evt._rawLine : JSON.stringify(evt);
    if (/"cookie"\s*:/i.test(rawStr) || /"set-cookie"\s*:/i.test(rawStr) || /"cookieValue"\s*:/i.test(rawStr)) {
      cookieLeaks.push(`Event #${evt._index} (${evt._eventType}) contains forbidden cookie field.`);
    }
    for (const secret of knownSyntheticCookieValues) {
      if (typeof secret === 'string' && secret.length >= 4 && rawStr.includes(secret)) {
        cookieLeaks.push(`Event #${evt._index} (${evt._eventType}) leaked synthetic cookie value.`);
      }
    }
  }
  if (cookieLeaks.length > 0) {
    failures.push(...cookieLeaks);
  }

  const readyEvent = normalized.find((e) => e._eventType === 'ready') ?? null;
  if (!readyEvent) {
    failures.push('QA-02 origin did not emit a "ready" NDJSON event.');
    return {
      passed: false,
      ready: null,
      authorizedEvents: [],
      closedEvents: [],
      cookieLeakCount: cookieLeaks.length,
      failures,
    };
  }

  try {
    assertLoopbackUrl(readyEvent.url, 'QA-02 origin ready.url');
  } catch (err) {
    failures.push(err.message);
  }

  const name = typeof readyEvent.name === 'string' ? readyEvent.name.trim() : '';
  const bytes = Number(readyEvent.bytes);
  const sha256 = typeof readyEvent.sha256 === 'string' ? readyEvent.sha256.trim().toLowerCase() : '';

  if (name.length === 0 || !name.toLowerCase().endsWith('.zip')) {
    failures.push(`QA-02 origin ready.name must be a .zip filename, got "${readyEvent.name ?? ''}".`);
  }
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    failures.push(`QA-02 origin ready.bytes must be a positive integer, got ${readyEvent.bytes}.`);
  }
  if (!isValidSha256Hex(sha256)) {
    failures.push(`QA-02 origin ready.sha256 is invalid: "${readyEvent.sha256 ?? ''}".`);
  }

  const authorizedEvents = normalized
    .filter((e) => e._eventType === 'authorized')
    .map((e) => ({
      index: e._index,
      timestampMs: extractEventTimestampMs(e),
    }));

  const closedEvents = normalized
    .filter((e) => e._eventType === 'closed')
    .map((e) => ({
      index: e._index,
      timestampMs: extractEventTimestampMs(e),
    }));

  if (authorizedEvents.length === 0) {
    failures.push('QA-02 origin did not emit any "authorized" event proving cookie-gated ZIP access.');
  } else if (authorizedEvents.some((e) => e.timestampMs === null)) {
    failures.push('QA-02 origin "authorized" event is missing a valid millisecond timestamp.');
  }

  if (closedEvents.length === 0) {
    failures.push('QA-02 origin did not emit any "closed" event with millisecond timestamp.');
  } else if (closedEvents.some((e) => e.timestampMs === null)) {
    failures.push('QA-02 origin "closed" event is missing a valid millisecond timestamp.');
  }

  return {
    passed: failures.length === 0,
    ready: {
      url: readyEvent.url,
      pageUrl: typeof readyEvent.pageUrl === 'string' ? readyEvent.pageUrl : null,
      cookieUrl: typeof readyEvent.cookieUrl === 'string' ? readyEvent.cookieUrl : null,
      name,
      bytes,
      sha256,
    },
    authorizedEvents,
    closedEvents,
    cookieLeakCount: cookieLeaks.length,
    failures,
  };
}

/**
 * Validates QA-02 connected handoff cancellation & disconnected fail-open invariants.
 */
export function evaluateQa02HandoffAndFailOpen({
  connectedHandoffAccepted,
  connectedRequestIdMatched,
  connectedBrowserDownloadCancelled,
  connectedAppDownloadSha256Matches,
  connectedNameMatches,
  connectedSizeMatches,
  disconnectedHostConfirmedOffline,
  disconnectedBrowserDownloadCompleted,
  disconnectedBrowserFileSha256Matches,
  disconnectedDialogAppeared,
}) {
  const failures = [];

  if (connectedHandoffAccepted !== true) {
    failures.push('Connected QA-02 handoff was not accepted by desktop app.');
  }
  if (connectedRequestIdMatched !== true) {
    failures.push('Connected QA-02 browser cancellation was not correlated to matching accepted desktop app requestId.');
  }
  if (connectedBrowserDownloadCancelled !== true) {
    failures.push('Connected QA-02 browser download was NOT cancelled after matching desktop acceptance.');
  }
  if (connectedNameMatches !== true) {
    failures.push('Connected QA-02 independent filename verification failed.');
  }
  if (connectedSizeMatches !== true) {
    failures.push('Connected QA-02 independent file size verification failed.');
  }
  if (connectedAppDownloadSha256Matches !== true) {
    failures.push('Connected QA-02 VelocityDM downloaded ZIP did not match origin SHA-256/size.');
  }

  if (disconnectedHostConfirmedOffline !== true) {
    failures.push('Disconnected-host fail-open test did not confirm desktop host was offline.');
  }
  if (disconnectedDialogAppeared === true) {
    failures.push('Disconnected-host fail-open unexpectedly showed a VelocityDM Add dialog.');
  }
  if (disconnectedBrowserDownloadCompleted !== true) {
    failures.push('Disconnected-host fail-open failed: browser download did not complete natively.');
  }
  if (disconnectedBrowserFileSha256Matches !== true) {
    failures.push('Disconnected-host fail-open failed: browser-downloaded ZIP SHA-256/size mismatch.');
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

/**
 * Validates the QA-03 HLS master playlist (`index.m3u8`) contains 1080p & 720p
 * variants and contains ZERO DRM encryption directives.
 */
export function validateQa03HlsManifest(manifestText) {
  const failures = [];
  if (typeof manifestText !== 'string' || !manifestText.includes('#EXTM3U')) {
    return {
      valid: false,
      has1080p: false,
      has720p: false,
      variants: [],
      failures: ['HLS manifest is missing #EXTM3U header.'],
    };
  }

  // Reject any DRM / encryption directives in the synthetic fixture
  if (/#EXT-X-KEY\b/i.test(manifestText) || /#EXT-X-SESSION-KEY\b/i.test(manifestText)) {
    failures.push('HLS manifest contains #EXT-X-KEY / #EXT-X-SESSION-KEY (DRM/encrypted streams forbidden in QA-03).');
  }
  if (/widevine|fairplay|playready|edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i.test(manifestText)) {
    failures.push('HLS manifest references DRM key system (forbidden in QA-03).');
  }

  const lines = manifestText.split(/\r?\n/).map((l) => l.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const resMatch = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
      const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
      const uri = lines[i + 1] && !lines[i + 1].startsWith('#') ? lines[i + 1] : null;
      variants.push({
        width: resMatch ? Number(resMatch[1]) : null,
        height: resMatch ? Number(resMatch[2]) : null,
        bandwidth: bwMatch ? Number(bwMatch[1]) : null,
        uri,
      });
    }
  }

  const has1080p = variants.some((v) => v.height === 1080);
  const has720p = variants.some((v) => v.height === 720);

  if (!has1080p) {
    failures.push('QA-03 HLS manifest is missing a 1080p variant (RESOLUTION=...x1080).');
  }
  if (!has720p) {
    failures.push('QA-03 HLS manifest is missing a 720p variant (RESOLUTION=...x720).');
  }

  return {
    valid: failures.length === 0,
    has1080p,
    has720p,
    variants,
    failures,
  };
}
