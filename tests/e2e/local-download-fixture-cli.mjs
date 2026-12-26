// VelocityDM UI-QA03 — operator-launched loopback download fixture for manual
// desktop smoke testing.
//
// Usage (run by an operator, by hand):  node tests/e2e/local-download-fixture-cli.mjs
//
// Stand-alone on purpose: it does NOT import local-download-fixture.test.mjs,
// because importing that node:test suite registers and starts its tests. The
// fixture constants and request handling below mirror that file byte-for-byte
// in behaviour (same path, payload, strong ETag, single-range semantics).
//
// Properties:
//   * Node stdlib only (node:http, node:crypto, node:process).
//   * Binds exclusively to 127.0.0.1 on an ephemeral port (port 0).
//   * Fixed endpoint; accepts no CLI arguments, environment variables or stdin.
//   * Makes no outgoing network connections.
//   * Serves full GET/HEAD (200) and exactly one GET byte range (206), else
//     416. HEAD always ignores Range.
//   * Bounded: connection cap, header/request/keep-alive timeouts.
//   * Clean shutdown on SIGINT/SIGTERM; hard lifetime cap of five minutes.

import http from 'node:http';
import { createHash } from 'node:crypto';
import process from 'node:process';

// ---------------------------------------------------------------------------
// Fixture constants (identical to local-download-fixture.test.mjs)
// ---------------------------------------------------------------------------

const LOOPBACK_HOST = '127.0.0.1';
const FIXTURE_PATH = '/fixture/velocitydm-sample.bin';
const FIXTURE_ETAG = '"vdm-local-fixture-v1"';
// 56 ASCII bytes per line x 64 lines = 3584 bytes.
const FIXTURE_LINE = 'VelocityDM-fixture-0123456789abcdefghijklmnopqrstuvwxyz\n';
const FIXTURE_BYTES = Buffer.from(FIXTURE_LINE.repeat(64), 'latin1');
const FIXTURE_SIZE = FIXTURE_BYTES.length;
const FIXTURE_SHA256 = createHash('sha256').update(FIXTURE_BYTES).digest('hex');

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

const MAX_LIFETIME_MS = 5 * 60 * 1000; // hard cap: five minutes
const SERVER_TIMEOUT_MS = 5_000; // headers / request timeout
const KEEP_ALIVE_TIMEOUT_MS = 1_000;
const MAX_CONNECTIONS = 16;
const MAX_HEADERS_COUNT = 32;
const FORCE_EXIT_AFTER_MS = 3_000; // grace period for shutdown before hard exit

// ---------------------------------------------------------------------------
// Range parsing: exactly one range, unit "bytes", no whitespace, no lists.
// Returns { start, end } (inclusive) or null when unsatisfiable/invalid.
//
// Positions are compared as decimal strings (never via Number/parseInt), so
// arbitrarily long digit runs — bounded only by the server's header size
// limit — are handled exactly: an oversized last-pos or suffix-length is
// clamped to the representation, an oversized first-pos is unsatisfiable.
// ---------------------------------------------------------------------------

// Strips leading zeros from a non-empty ASCII digit string.
function normalizeDecimal(digits) {
  const trimmed = digits.replace(/^0+/, '');
  return trimmed === '' ? '0' : trimmed;
}

// Compares two normalized non-negative decimal strings: -1, 0 or 1.
function compareDecimal(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseSingleByteRange(header, size) {
  if (typeof header !== 'string') return null;
  if (!Number.isSafeInteger(size) || size < 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return null;
  if (size === 0) return null;

  const sizeDec = String(size);
  const lastDec = String(size - 1);

  if (startStr === '') {
    // Suffix range: last N bytes; N >= size selects the whole representation.
    const suffix = normalizeDecimal(endStr);
    if (suffix === '0') return null;
    if (compareDecimal(suffix, sizeDec) >= 0) return { start: 0, end: size - 1 };
    return { start: size - Number(suffix), end: size - 1 }; // exact: suffix < size
  }

  const start = normalizeDecimal(startStr);
  if (compareDecimal(start, sizeDec) >= 0) return null;
  const first = Number(start); // exact: start < size <= MAX_SAFE_INTEGER

  if (endStr === '') return { start: first, end: size - 1 };

  const end = normalizeDecimal(endStr);
  if (compareDecimal(end, start) < 0) return null;
  // RFC 9110: a last-pos beyond the representation is clamped to size - 1.
  if (compareDecimal(end, lastDec) >= 0) return { start: first, end: size - 1 };
  return { start: first, end: Number(end) }; // exact: end < size - 1
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    'Accept-Ranges': 'bytes',
    ETag: FIXTURE_ETAG,
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
  };
}

function handleRequest(req, res) {
  let pathname;
  try {
    ({ pathname } = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`));
  } catch {
    pathname = null;
  }

  if (pathname !== FIXTURE_PATH) {
    res.writeHead(404, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': '0' });
    res.end();
    return;
  }

  const isHead = req.method === 'HEAD';
  const rangeHeader = req.headers.range;
  const ifRange = req.headers['if-range'];
  // HEAD always ignores Range (RFC 9110 defines Range for GET only).
  // If-Range uses strong comparison: only the exact strong ETag honors Range.
  const rangeApplies =
    !isHead &&
    rangeHeader !== undefined &&
    (ifRange === undefined || ifRange === FIXTURE_ETAG);

  if (!rangeApplies) {
    res.writeHead(200, { ...baseHeaders(), 'Content-Length': String(FIXTURE_SIZE) });
    res.end(isHead ? undefined : FIXTURE_BYTES);
    return;
  }

  const range = parseSingleByteRange(rangeHeader, FIXTURE_SIZE);
  if (range === null) {
    res.writeHead(416, {
      ...baseHeaders(),
      'Content-Range': `bytes */${FIXTURE_SIZE}`,
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  const body = FIXTURE_BYTES.subarray(range.start, range.end + 1);
  res.writeHead(206, {
    ...baseHeaders(),
    'Content-Range': `bytes ${range.start}-${range.end}/${FIXTURE_SIZE}`,
    'Content-Length': String(body.length),
  });
  res.end(isHead ? undefined : body);
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

const sockets = new Set();
let shuttingDown = false;
let lifetimeTimer = null;

const server = http.createServer(
  {
    requestTimeout: SERVER_TIMEOUT_MS,
    headersTimeout: SERVER_TIMEOUT_MS,
    maxHeaderSize: 8 * 1024,
  },
  handleRequest,
);
server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
server.maxConnections = MAX_CONNECTIONS;
server.maxHeadersCount = MAX_HEADERS_COUNT;
server.maxRequestsPerSocket = 64;

server.on('connection', (socket) => {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  socket.setTimeout(SERVER_TIMEOUT_MS * 2, () => socket.destroy());
  if (shuttingDown) socket.destroy();
});

server.on('clientError', (_err, socket) => {
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  }
  socket.destroy();
});

function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (lifetimeTimer !== null) clearTimeout(lifetimeTimer);
  process.stdout.write(`[velocitydm-fixture] shutting down (${reason})\n`);

  // Hard fallback: never let shutdown hang the process.
  const forceTimer = setTimeout(() => {
    process.stderr.write('[velocitydm-fixture] forced exit after shutdown grace period\n');
    process.exit(exitCode === 0 ? 1 : exitCode);
  }, FORCE_EXIT_AFTER_MS);
  forceTimer.unref();

  server.close(() => {
    clearTimeout(forceTimer);
    process.stdout.write('[velocitydm-fixture] stopped\n');
    process.exitCode = exitCode;
  });
  for (const socket of sockets) socket.destroy();
}

server.on('error', (err) => {
  process.stderr.write(`[velocitydm-fixture] server error: ${err.message}\n`);
  if (!server.listening) {
    process.exit(1);
  }
  shutdown('server error', 1);
});

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

server.listen({ host: LOOPBACK_HOST, port: 0, exclusive: true }, () => {
  const address = server.address();
  if (
    address === null ||
    typeof address === 'string' ||
    address.address !== LOOPBACK_HOST ||
    !Number.isInteger(address.port) ||
    address.port <= 0
  ) {
    process.stderr.write(
      `[velocitydm-fixture] failed to bind loopback: ${JSON.stringify(address)}\n`,
    );
    shutdown('bind check failed', 1);
    return;
  }

  lifetimeTimer = setTimeout(() => shutdown('five-minute lifetime cap reached'), MAX_LIFETIME_MS);

  const url = `http://${LOOPBACK_HOST}:${address.port}${FIXTURE_PATH}`;
  process.stdout.write(
    [
      '[velocitydm-fixture] ready',
      `  url:      ${url}`,
      `  sha256:   ${FIXTURE_SHA256}`,
      `  size:     ${FIXTURE_SIZE} bytes`,
      `  etag:     ${FIXTURE_ETAG}`,
      `  lifetime: max ${MAX_LIFETIME_MS / 1000}s (Ctrl+C / SIGTERM to stop early)`,
      '',
    ].join('\n'),
  );
});
