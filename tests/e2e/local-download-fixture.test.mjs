// VelocityDM UI-QA02 — reusable deterministic local HTTP download fixture.
//
// Node stdlib only (node:test, node:http, node:net, node:assert). The fixture
// binds exclusively to 127.0.0.1 on an ephemeral port, serves synthetic literal
// bytes with a fixed strong ETag, and supports exactly one byte range per
// GET request (RFC 9110 single-range forms: "a-b", "a-", "-n"). Anything else
// in a Range header is answered with 416; HEAD always ignores Range. The
// served buffer is module-private: every exported/accessor view of the bytes
// is a fresh defensive copy. The bundled client only talks to the fixture's
// loopback origin. No external input, no external networking.
//
// Intended for reuse by future desktop download smoke tests; this file does not
// integrate with the app.

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

// ---------------------------------------------------------------------------
// Fixture constants (all literal / deterministic)
// ---------------------------------------------------------------------------

export const LOOPBACK_HOST = '127.0.0.1';
export const FIXTURE_PATH = '/fixture/velocitydm-sample.bin';
export const FIXTURE_ETAG = '"vdm-local-fixture-v1"';
// 56 ASCII bytes per line x 64 lines = 3584 bytes.
const FIXTURE_LINE = 'VelocityDM-fixture-0123456789abcdefghijklmnopqrstuvwxyz\n';
// Module-private server buffer. Never hand this reference out.
const FIXTURE_BYTES = Buffer.from(FIXTURE_LINE.repeat(64), 'latin1');
const FIXTURE_SIZE = FIXTURE_BYTES.length;

// Returns a fresh defensive copy of the fixture payload on every call.
export function getFixtureBytes() {
  return Buffer.from(FIXTURE_BYTES);
}

const SERVER_TIMEOUT_MS = 5_000;
const CLIENT_TIMEOUT_MS = 5_000;
const TEST_TIMEOUT_MS = 15_000;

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

export function parseSingleByteRange(header, size) {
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
// Server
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
  const { pathname } = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`);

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

export async function startLocalDownloadFixture() {
  const sockets = new Set();
  // Per-socket promise that settles on the server-side socket's 'close' event,
  // after the socket has been removed from `sockets`.
  const socketClosed = new Map();
  let closing = false;
  const server = http.createServer(
    { requestTimeout: SERVER_TIMEOUT_MS, headersTimeout: SERVER_TIMEOUT_MS },
    handleRequest,
  );
  server.keepAliveTimeout = 1_000;

  server.on('connection', (socket) => {
    sockets.add(socket);
    socketClosed.set(
      socket,
      new Promise((resolve) => {
        socket.once('close', () => {
          sockets.delete(socket);
          socketClosed.delete(socket);
          resolve();
        });
      }),
    );
    // A connection surfacing after close() began is torn down immediately.
    if (closing) socket.destroy();
  });

  // Destroys every tracked socket and waits for each one's 'close' event.
  // Loops so that any socket registered while waiting is also drained.
  async function drainSockets() {
    while (sockets.size > 0) {
      const pending = [];
      for (const socket of sockets) {
        pending.push(socketClosed.get(socket));
        socket.destroy();
      }
      await Promise.all(pending);
    }
  }

  server.listen({ host: LOOPBACK_HOST, port: 0, exclusive: true });
  await once(server, 'listening');

  const address = server.address();
  if (
    address === null ||
    typeof address === 'string' ||
    address.address !== LOOPBACK_HOST ||
    !Number.isInteger(address.port) ||
    address.port <= 0
  ) {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    throw new Error(`fixture failed to bind loopback: ${JSON.stringify(address)}`);
  }

  const origin = `http://${LOOPBACK_HOST}:${address.port}`;
  let closePromise = null;

  return {
    host: LOOPBACK_HOST,
    port: address.port,
    family: address.family,
    origin,
    url: `${origin}${FIXTURE_PATH}`,
    path: FIXTURE_PATH,
    etag: FIXTURE_ETAG,
    // Fresh defensive copy on every access; the served buffer stays private.
    get bytes() {
      return Buffer.from(FIXTURE_BYTES);
    },
    get listening() {
      return server.listening;
    },
    get openSocketCount() {
      return sockets.size;
    },
    // Idempotent; stops accepting, destroys every tracked socket, and resolves
    // only once server.close() has completed AND every tracked server-side
    // socket has emitted 'close' (so openSocketCount === 0 on resolution).
    close() {
      if (closePromise === null) {
        closing = true;
        const serverClosed = new Promise((resolve) => {
          // Callback receives an error if the server was not listening; either
          // way the listener is gone, so resolve.
          server.close(() => resolve());
        });
        closePromise = (async () => {
          await drainSockets();
          await serverClosed;
          // server.close() can complete before late socket 'close' events are
          // delivered; drain again so no tracked socket remains.
          await drainSockets();
        })();
      }
      return closePromise;
    },
  };
}

// ---------------------------------------------------------------------------
// Localhost-only client
// ---------------------------------------------------------------------------

export function requestLocal(fixture, { method = 'GET', path = FIXTURE_PATH, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(path, fixture.origin);
    } catch (err) {
      reject(err);
      return;
    }
    if (
      target.protocol !== 'http:' ||
      target.hostname !== LOOPBACK_HOST ||
      Number(target.port) !== fixture.port
    ) {
      reject(new Error(`refusing non-loopback fixture target: ${target.href}`));
      return;
    }

    const req = http.request({
      host: LOOPBACK_HOST,
      port: fixture.port,
      family: 4,
      method,
      path: `${target.pathname}${target.search}`,
      headers,
      agent: false, // fresh connection, "Connection: close" — nothing lingers
    });

    req.setTimeout(CLIENT_TIMEOUT_MS, () => {
      req.destroy(new Error(`fixture request timed out after ${CLIENT_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    req.end();
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// Built independently of the private server buffer so that a leaked/mutated
// server buffer cannot also corrupt the expectation.
const EXPECTED_BYTES = Buffer.from(FIXTURE_LINE.repeat(64), 'latin1');

// Oversized-but-valid decimal positions (far beyond 2^53, well within the
// server's default 16 KiB header limit).
const HUGE_DIGITS = '9'.repeat(1000);
const HUGER_DIGITS = '9'.repeat(1001);

function rangeLabel(range) {
  return range.length > 48 ? `${range.slice(0, 24)}...(${range.length} chars)` : range;
}

describe('local download fixture', { timeout: TEST_TIMEOUT_MS * 4 }, () => {
  let fixture;

  before(async () => {
    fixture = await startLocalDownloadFixture();
  }, { timeout: TEST_TIMEOUT_MS });

  after(async () => {
    if (fixture) await withTimeout(fixture.close(), SERVER_TIMEOUT_MS, 'fixture close');
  }, { timeout: TEST_TIMEOUT_MS });

  test('payload is synthetic, literal and deterministic', { timeout: TEST_TIMEOUT_MS }, () => {
    assert.equal(FIXTURE_SIZE, 3584);
    assert.equal(FIXTURE_BYTES.subarray(0, 19).toString('latin1'), 'VelocityDM-fixture-');
    assert.equal(FIXTURE_BYTES[FIXTURE_SIZE - 1], 0x0a);
    assert.deepEqual(
      FIXTURE_BYTES,
      Buffer.from(FIXTURE_LINE.repeat(64), 'latin1'),
    );
  });

  test('binds only 127.0.0.1 on an ephemeral port', { timeout: TEST_TIMEOUT_MS }, () => {
    assert.equal(fixture.host, '127.0.0.1');
    assert.equal(fixture.family, 'IPv4');
    assert.ok(Number.isInteger(fixture.port) && fixture.port > 0 && fixture.port <= 65535);
    assert.equal(fixture.url, `http://127.0.0.1:${fixture.port}${FIXTURE_PATH}`);
    assert.equal(fixture.listening, true);
  });

  test('full GET returns 200 with exact bytes and strong ETag', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = await requestLocal(fixture);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, FIXTURE_BYTES);
    assert.equal(res.headers['content-length'], String(FIXTURE_SIZE));
    assert.equal(res.headers.etag, FIXTURE_ETAG);
    assert.ok(!res.headers.etag.startsWith('W/'), 'ETag must be strong');
    assert.equal(res.headers['accept-ranges'], 'bytes');
    assert.equal(res.headers['content-type'], 'application/octet-stream');
    assert.equal(res.headers['content-range'], undefined);

    const again = await requestLocal(fixture);
    assert.deepEqual(again.body, res.body);
    assert.equal(again.headers.etag, res.headers.etag);
  });

  test('HEAD returns 200 headers without a body', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = await requestLocal(fixture, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 0);
    assert.equal(res.headers['content-length'], String(FIXTURE_SIZE));
    assert.equal(res.headers.etag, FIXTURE_ETAG);
    assert.equal(res.headers['accept-ranges'], 'bytes');
  });

  test('HEAD always ignores Range and returns full 200 headers', { timeout: TEST_TIMEOUT_MS }, async () => {
    const cases = [
      { Range: 'bytes=0-99' },
      { Range: 'bytes=-16' },
      { Range: 'bytes=3584-' },
      { Range: 'bytes=0-10,20-30' },
      { Range: 'items=0-10' },
      { Range: `bytes=0-${HUGE_DIGITS}` },
      { Range: 'bytes=10-19', 'If-Range': FIXTURE_ETAG },
    ];
    for (const headers of cases) {
      const label = `HEAD ${rangeLabel(headers.Range)}${headers['If-Range'] ? ' +If-Range' : ''}`;
      const res = await requestLocal(fixture, { method: 'HEAD', headers });
      assert.equal(res.status, 200, label);
      assert.equal(res.body.length, 0, label);
      assert.equal(res.headers['content-length'], String(FIXTURE_SIZE), label);
      assert.equal(res.headers['content-range'], undefined, label);
      assert.equal(res.headers.etag, FIXTURE_ETAG, label);
      assert.equal(res.headers['accept-ranges'], 'bytes', label);
    }
  });

  test('exported and accessor bytes are fresh defensive copies', { timeout: TEST_TIMEOUT_MS }, async () => {
    const exported = getFixtureBytes();
    const accessed = fixture.bytes;
    assert.deepEqual(exported, EXPECTED_BYTES);
    assert.deepEqual(accessed, EXPECTED_BYTES);
    assert.notEqual(getFixtureBytes(), exported, 'each call returns a new Buffer');
    assert.notEqual(fixture.bytes, accessed, 'each access returns a new Buffer');

    // Mutating returned copies must not affect later copies or served bytes.
    exported.fill(0x00);
    accessed.fill(0xff);
    assert.deepEqual(getFixtureBytes(), EXPECTED_BYTES);
    assert.deepEqual(fixture.bytes, EXPECTED_BYTES);
    assert.deepEqual(FIXTURE_BYTES, EXPECTED_BYTES);

    const full = await requestLocal(fixture);
    assert.equal(full.status, 200);
    assert.deepEqual(full.body, EXPECTED_BYTES);

    const partial = await requestLocal(fixture, { headers: { Range: 'bytes=100-199' } });
    assert.equal(partial.status, 206);
    assert.deepEqual(partial.body, EXPECTED_BYTES.subarray(100, 200));
  });

  const satisfiable = [
    { range: 'bytes=0-0', start: 0, end: 0 },
    { range: 'bytes=0-99', start: 0, end: 99 },
    { range: 'bytes=100-199', start: 100, end: 199 },
    { range: 'bytes=3000-', start: 3000, end: 3583 },
    { range: 'bytes=-16', start: 3568, end: 3583 },
    { range: 'bytes=-99999', start: 0, end: 3583 },
    { range: 'bytes=3500-9999', start: 3500, end: 3583 },
    { range: 'bytes=3583-3583', start: 3583, end: 3583 },
    { range: 'bytes=0-3583', start: 0, end: 3583 },
    // Overflow-size last-pos / suffix-length: clamped, never rejected.
    { range: 'bytes=3500-9007199254740993', start: 3500, end: 3583 },
    { range: 'bytes=3500-18446744073709551616', start: 3500, end: 3583 },
    { range: `bytes=0-${HUGE_DIGITS}`, start: 0, end: 3583 },
    { range: `bytes=3583-${HUGE_DIGITS}`, start: 3583, end: 3583 },
    { range: 'bytes=-9007199254740993', start: 0, end: 3583 },
    { range: 'bytes=-18446744073709551616', start: 0, end: 3583 },
    { range: `bytes=-${HUGE_DIGITS}`, start: 0, end: 3583 },
  ];

  for (const { range, start, end } of satisfiable) {
    test(`single range ${rangeLabel(range)} returns 206 ${start}-${end}`, { timeout: TEST_TIMEOUT_MS }, async () => {
      const res = await requestLocal(fixture, { headers: { Range: range } });
      assert.equal(res.status, 206);
      assert.equal(res.headers['content-range'], `bytes ${start}-${end}/${FIXTURE_SIZE}`);
      assert.equal(res.headers['content-length'], String(end - start + 1));
      assert.equal(res.headers.etag, FIXTURE_ETAG);
      assert.equal(res.headers['accept-ranges'], 'bytes');
      assert.deepEqual(res.body, FIXTURE_BYTES.subarray(start, end + 1));
    });
  }

  const unsatisfiable = [
    'bytes=3584-',
    'bytes=3584-3600',
    'bytes=99999-',
    'bytes=200-100',
    'bytes=-0',
    'bytes=-',
    'bytes=',
    'bytes=0-10,20-30',
    'bytes=0-10, 20-30',
    'bytes=abc',
    'bytes=0-10x',
    'bytes= 0-10',
    'bytes=99999999999999999999-',
    // Out-of-range first-pos stays unsatisfiable however large it is.
    'bytes=9007199254740993-',
    `bytes=${HUGE_DIGITS}-`,
    `bytes=${HUGE_DIGITS}-${HUGER_DIGITS}`,
    'items=0-10',
    'BYTES=0-10',
  ];

  for (const range of unsatisfiable) {
    test(`invalid or out-of-bounds range "${rangeLabel(range)}" returns 416`, { timeout: TEST_TIMEOUT_MS }, async () => {
      const res = await requestLocal(fixture, { headers: { Range: range } });
      assert.equal(res.status, 416);
      assert.equal(res.headers['content-range'], `bytes */${FIXTURE_SIZE}`);
      assert.equal(res.headers['content-length'], '0');
      assert.equal(res.body.length, 0);
      assert.equal(res.headers.etag, FIXTURE_ETAG);
    });
  }

  test('If-Range with matching strong ETag honors Range', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = await requestLocal(fixture, {
      headers: { Range: 'bytes=10-19', 'If-Range': FIXTURE_ETAG },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers['content-range'], `bytes 10-19/${FIXTURE_SIZE}`);
    assert.deepEqual(res.body, FIXTURE_BYTES.subarray(10, 20));
  });

  test('If-Range mismatch or weak ETag falls back to full 200', { timeout: TEST_TIMEOUT_MS }, async () => {
    for (const ifRange of ['"some-other-etag"', `W/${FIXTURE_ETAG}`]) {
      const res = await requestLocal(fixture, {
        headers: { Range: 'bytes=10-19', 'If-Range': ifRange },
      });
      assert.equal(res.status, 200, `If-Range ${ifRange}`);
      assert.equal(res.headers['content-range'], undefined);
      assert.deepEqual(res.body, FIXTURE_BYTES);
    }
  });

  test('unknown path returns 404 and unsupported method returns 405', { timeout: TEST_TIMEOUT_MS }, async () => {
    const missing = await requestLocal(fixture, { path: '/fixture/missing.bin' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.length, 0);

    const post = await requestLocal(fixture, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, HEAD');
  });

  test('client refuses any non-loopback target before connecting', { timeout: TEST_TIMEOUT_MS }, async () => {
    const refused = [
      'http://example.com/',
      `http://localhost:${fixture.port}${FIXTURE_PATH}`,
      `https://127.0.0.1:${fixture.port}${FIXTURE_PATH}`,
      `http://127.0.0.1:${fixture.port === 65535 ? 65534 : fixture.port + 1}${FIXTURE_PATH}`,
      `http://[::1]:${fixture.port}${FIXTURE_PATH}`,
    ];
    for (const path of refused) {
      await assert.rejects(requestLocal(fixture, { path }), /refusing non-loopback/, path);
    }
  });

  test('parseSingleByteRange is pure and bounded', { timeout: TEST_TIMEOUT_MS }, () => {
    assert.deepEqual(parseSingleByteRange('bytes=5-9', 10), { start: 5, end: 9 });
    assert.deepEqual(parseSingleByteRange('bytes=5-', 10), { start: 5, end: 9 });
    assert.deepEqual(parseSingleByteRange('bytes=-3', 10), { start: 7, end: 9 });
    assert.equal(parseSingleByteRange('bytes=10-', 10), null);
    assert.equal(parseSingleByteRange('bytes=0-0', 0), null);
    assert.equal(parseSingleByteRange(undefined, 10), null);
  });

  test('parseSingleByteRange handles large decimals exactly', { timeout: TEST_TIMEOUT_MS }, () => {
    const long = '9'.repeat(4000);
    // Oversized last-pos and suffix-length clamp to the representation.
    assert.deepEqual(parseSingleByteRange(`bytes=0-${long}`, 10), { start: 0, end: 9 });
    assert.deepEqual(parseSingleByteRange('bytes=9-18446744073709551616', 10), { start: 9, end: 9 });
    assert.deepEqual(parseSingleByteRange(`bytes=-${long}`, 10), { start: 0, end: 9 });
    assert.deepEqual(parseSingleByteRange('bytes=-10', 10), { start: 0, end: 9 });
    // Oversized first-pos is unsatisfiable.
    assert.equal(parseSingleByteRange(`bytes=${long}-`, 10), null);
    assert.equal(parseSingleByteRange(`bytes=${long}-${long}9`, 10), null);
    // Leading zeros are insignificant and do not trigger overflow handling.
    const zeros = '0'.repeat(400);
    assert.deepEqual(parseSingleByteRange(`bytes=${zeros}5-${zeros}8`, 10), { start: 5, end: 8 });
    assert.deepEqual(parseSingleByteRange(`bytes=-${zeros}3`, 10), { start: 7, end: 9 });
    assert.equal(parseSingleByteRange(`bytes=-${zeros}`, 10), null);
    assert.equal(parseSingleByteRange(`bytes=5-${zeros}4`, 10), null);
    // No precision loss at and beyond Number.MAX_SAFE_INTEGER.
    const max = Number.MAX_SAFE_INTEGER; // 9007199254740991
    assert.deepEqual(
      parseSingleByteRange('bytes=9007199254740989-9007199254740992', max),
      { start: max - 2, end: max - 1 },
    );
    assert.deepEqual(
      parseSingleByteRange('bytes=9007199254740988-9007199254740989', max),
      { start: max - 3, end: max - 2 },
    );
    assert.deepEqual(parseSingleByteRange('bytes=-9007199254740992', max), { start: 0, end: max - 1 });
    assert.deepEqual(parseSingleByteRange('bytes=-9007199254740990', max), { start: 1, end: max - 1 });
    assert.equal(parseSingleByteRange('bytes=9007199254740991-', max), null);
    assert.equal(parseSingleByteRange('bytes=9007199254740992-', max), null);
  });
});

test('fixture cleanup is deterministic and idempotent with open connections', { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await startLocalDownloadFixture();
  const idle = net.connect({ host: LOOPBACK_HOST, port: fixture.port, family: 4 });
  idle.on('error', () => {}); // reset on forced close is expected
  try {
    await withTimeout(once(idle, 'connect'), CLIENT_TIMEOUT_MS, 'idle connect');
    // Ensure the server side has registered the socket before closing.
    const ok = await requestLocal(fixture, { method: 'HEAD' });
    assert.equal(ok.status, 200);
    assert.ok(fixture.openSocketCount >= 1);

    const idleClosed = once(idle, 'close');
    await withTimeout(fixture.close(), SERVER_TIMEOUT_MS, 'fixture close');
    // The first close() alone must leave zero tracked sockets.
    assert.equal(fixture.openSocketCount, 0, 'tracked sockets after first close');
    assert.equal(fixture.listening, false, 'listening after first close');
    await withTimeout(fixture.close(), SERVER_TIMEOUT_MS, 'second fixture close');
    await withTimeout(idleClosed, CLIENT_TIMEOUT_MS, 'idle socket close');

    assert.equal(fixture.listening, false);
    assert.equal(fixture.openSocketCount, 0);
  } finally {
    idle.destroy();
    await fixture.close();
  }
});
