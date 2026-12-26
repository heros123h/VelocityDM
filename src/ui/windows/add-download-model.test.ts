/**
 * UI-03 RED tests for parseAddDownloadUrl (AddDownloadWindow, SPEC 4.2 / 5.2).
 *
 * Run natively with no npm packages (Node 26 type stripping):
 *   node --test src/ui/windows/add-download-model.test.ts
 *
 * The root tsconfig (moduleResolution "Bundler", no allowImportingTsExtensions,
 * no @types/node) would reject a static `import ... from './add-download-model.ts'`
 * and a static `import ... from 'node:test'`. Node, on the other hand, needs the
 * explicit `.ts` extension. So all three modules are loaded via dynamic import
 * with non-literal specifiers: tsc leaves them unresolved, and Node resolves them
 * as written. The model's real types come back through
 * `typeof import('./add-download-model')`, which is type-only and stripped at runtime.
 */

// Without static imports this file needs an explicit export so tsc treats it as a
// module, which top-level await requires.
export {};

type NodeTest = (name: string, fn: () => void | Promise<void>) => unknown;

interface StrictAssert {
  strictEqual(actual: unknown, expected: unknown, message?: string): void;
}

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const MODEL_SPECIFIER: string = new URL('./add-download-model.ts', import.meta.url).href;

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const { parseAddDownloadUrl } = (await import(MODEL_SPECIFIER)) as typeof import('./add-download-model');

/**
 * Calls parseAddDownloadUrl with fetch swapped for a stub that records calls.
 * Parsing has to be pure, so any network attempt fails the test.
 */
function parse(raw: string): string | null {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = ((): never => {
    fetchCalls += 1;
    throw new Error('parseAddDownloadUrl must not touch the network');
  }) as typeof fetch;
  let result: string | null = null;
  try {
    result = parseAddDownloadUrl(raw);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.strictEqual(fetchCalls, 0, `fetch was called while parsing ${JSON.stringify(raw)}`);
  return result;
}

function expectAccepted(raw: string, expected: string): void {
  assert.strictEqual(parse(raw), expected, `expected ${JSON.stringify(raw)} to be accepted`);
}

function expectRejected(raw: string): void {
  assert.strictEqual(parse(raw), null, `expected ${JSON.stringify(raw)} to be rejected`);
}

// ---------------------------------------------------------------------------
// Accepted input
// ---------------------------------------------------------------------------

test('accepts signed HTTP URL as supplied', () => {
  const signed =
    'http://downloads.example.test/releases/v1.2/VelocityDM%20Setup.exe' +
    '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
    '&X-Amz-Credential=TESTKEY%2F20261224%2Fus-east-1%2Fs3%2Faws4_request' +
    '&X-Amz-Date=20261224T000000Z' +
    '&X-Amz-Expires=300' +
    '&X-Amz-SignedHeaders=host' +
    '&token=ab+cd%3D%3D' +
    '&X-Amz-Signature=0123456789abcdef0123456789abcdef';
  expectAccepted(signed, signed);
});

test('accepts HTTPS URL and returns it trimmed', () => {
  expectAccepted(
    '  \t https://cdn.example.test:8443/files/archive.zip?part=1 \r\n',
    'https://cdn.example.test:8443/files/archive.zip?part=1',
  );
});

test('returns the trimmed input without normalization', () => {
  const asSupplied = [
    // URL#href would append "/".
    'https://example.test',
    // URL#href would drop the default port.
    'https://files.example.test:443/a.bin',
    'http://files.example.test:80/a.bin',
    // Query order, repeated keys, empty values and lowercase escapes stay as typed.
    'https://files.example.test/dir/file%20name.bin?b=2&a=1&a=&flag&tilde=%7e',
  ];
  for (const raw of asSupplied) {
    expectAccepted(raw, raw);
  }
});

test('accepts "@" in path or query because it is not userinfo', () => {
  for (const raw of [
    'https://registry.example.test/packages/@scope/pkg-1.0.0.tgz',
    'https://example.test/download?owner=user@example.test',
    'https://example.test/download?owner=user%40example.test',
  ]) {
    expectAccepted(raw, raw);
  }
});

// ---------------------------------------------------------------------------
// Rejected input
// ---------------------------------------------------------------------------

test('rejects blank input', () => {
  for (const raw of ['', ' ', '   ', '\t', '\r\n', ' \t\n ']) {
    expectRejected(raw);
  }
});

test('rejects non-HTTP(S) schemes', () => {
  for (const raw of [
    'ftp://example.test/file.zip',
    'file:///C:/Users/test/file.zip',
    'javascript:alert(1)',
    'data:text/plain;base64,SGVsbG8=',
    'mailto:user@example.test',
    'ws://example.test/socket',
    'wss://example.test/socket',
    'blob:https://example.test/0000-1111',
    'chrome-extension://abcdefghijklmnop/page.html',
    'httpx://example.test/file.zip',
  ]) {
    expectRejected(raw);
  }
});

test('rejects relative URLs and malformed scheme separators', () => {
  for (const raw of [
    'example.test/file.zip',
    '//example.test/file.zip',
    '/file.zip',
    'file.zip',
    'http:example.test/file.zip',
    'https:/example.test/file.zip',
    'https:\\\\example.test\\file.zip',
  ]) {
    expectRejected(raw);
  }
});

test('rejects URLs without a hostname', () => {
  for (const raw of [
    'http://',
    'https://',
    'http:///file.zip',
    'https://:8080/file.zip',
    'https://?q=1',
  ]) {
    expectRejected(raw);
  }
});

test('rejects credentials and any userinfo', () => {
  for (const raw of [
    'https://user:pass@example.test/file.zip',
    'https://user@example.test/file.zip',
    'https://:secret@example.test/file.zip',
    'https://@example.test/file.zip',
    'http://example.test@evil.test/file.zip',
    'https://user%40mail.test:pw@example.test/file.zip',
  ]) {
    expectRejected(raw);
  }
});

test('rejects any fragment, including an empty one', () => {
  for (const raw of [
    'https://example.test/file.zip#part',
    'https://example.test/file.zip#',
    'https://example.test/file.zip?a=1#',
    'https://example.test/#/route',
    'https://#x',
  ]) {
    expectRejected(raw);
  }
});

test('rejects whitespace inside the URL', () => {
  for (const raw of [
    'https://example.test/my file.zip',
    'https://example.test/file.zip?q=a b',
    'https://example.test/a\tb.zip',
    'https://example.test/a\nb.zip',
    'https://example.test/a\rb.zip',
    'https://example.test/a\u00a0b.zip',
    'https://example.test/a\u2003b.zip',
    'https://example.test/a\u3000b.zip',
    'https://example.test/a\u2028b.zip',
    'https://exa mple.test/file.zip',
    'https:// example.test/file.zip',
  ]) {
    expectRejected(raw);
  }
});

test('rejects control characters anywhere', () => {
  for (const raw of [
    '\u0000https://example.test/file.zip',
    'https://example.test/file.zip\u0000',
    'https://example.test/a\u0007b.zip',
    'https://example.test/a\u001bb.zip',
    'https://example.test/a\u007fb.zip',
    'https://example.test/a\u009bb.zip',
    'https://exam\u0001ple.test/file.zip',
  ]) {
    expectRejected(raw);
  }
});

test('rejects unparsable HTTP(S) URLs', () => {
  for (const raw of [
    'https://exa<mple.test/file.zip',
    'https://example.test:99999/file.zip',
    'https://[::1/file.zip',
  ]) {
    expectRejected(raw);
  }
});
