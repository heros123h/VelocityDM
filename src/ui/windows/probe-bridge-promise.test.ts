/**
 * UI-06P RED test for the probe adapter (probe-bridge.ts, SPEC 4.2), from the
 * Codex review of the attach-failure fix:
 *
 *   `invoke` returns a genuine native Promise that is already rejected and
 *   whose `then` has been overwritten to throw. `Promise.resolve` hands such a
 *   promise back unchanged, so `pending.then(...)` throws before any handler
 *   is attached. The adapter maps that throw to the fixed `failed` error, but
 *   nothing ever observes the provider's original rejection, so Node reports
 *   it as an unhandled rejection carrying the raw provider text and URL.
 *
 *   Required: the probe still rejects with the fixed `failed` error AND the
 *   provider's original rejection is observed (never reported as unhandled).
 *
 * Run natively with no npm packages (Node type stripping):
 *   node --test src/ui/windows/probe-bridge-promise.test.ts
 *
 * Isolation: an unhandled rejection is process-wide, so the scenario runs in a
 * separate, short-lived Node child started with `execFileSync` from the Node
 * standard library (time-bounded, no shell). Only that child registers an
 * `unhandledRejection` listener; this shared test process registers none and
 * does not even load the adapter. The inline child source below is a test
 * fixture only: it imports the adapter, uses in-memory fakes and synthetic
 * `*.example.test` data, traps network / Tauri globals, writes no files and
 * prints one JSON result line to stdout. The child first proves its own
 * detector works with a synthetic control rejection, so a "no unhandled
 * rejection" result cannot be vacuous.
 *
 * Same loading pattern as probe-bridge.test.ts: Node built-ins load through
 * dynamic imports with non-literal specifiers, so the root tsconfig (no
 * @types/node) accepts the file. Provider text is never echoed into the test
 * report, even on failure.
 */

export {};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type NodeTest = (name: string, fn: () => void | Promise<void>) => unknown;

interface StrictAssert {
  ok(value: unknown, message?: string): asserts value;
  strictEqual(actual: unknown, expected: unknown, message?: string): void;
  deepStrictEqual(actual: unknown, expected: unknown, message?: string): void;
  fail(message?: string): never;
}

interface ExecFileSyncOptions {
  readonly encoding: 'utf8';
  readonly timeout: number;
  readonly killSignal: string;
  readonly windowsHide: boolean;
  readonly stdio: readonly ['ignore', 'pipe', 'pipe'];
  readonly maxBuffer: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface ChildProcessModule {
  execFileSync(file: string, args: readonly string[], options: ExecFileSyncOptions): string;
}

interface ExecFailure {
  readonly code?: unknown;
  readonly status?: unknown;
  readonly signal?: unknown;
  readonly stderr?: unknown;
}

interface NodeProcess {
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const NODE_CHILD_PROCESS_SPECIFIER: string = 'node:child_process';
const BRIDGE_SPECIFIER: string = new URL('./probe-bridge.ts', import.meta.url).href;

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert: StrictAssert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const childProcess = (await import(NODE_CHILD_PROCESS_SPECIFIER)) as ChildProcessModule;

const nodeProcess = (globalThis as unknown as { process: NodeProcess }).process;

/** Hard upper bound for the isolated child; it normally exits well under a second. */
const CHILD_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

const SIGNED_URL =
  'https://downloads.example.test/releases/VelocityDM%20Setup.exe' +
  '?X-Amz-Credential=TESTKEY%2F20261224%2Fus-east-1%2Fs3%2Faws4_request' +
  '&X-Amz-Signature=0123456789abcdef0123456789abcdef' +
  '&token=ab+cd%3D%3D';

/** Text inside the provider's original rejection. */
const PROVIDER_TEXT = 'provider-rejection-secret-5093';
/** Text inside the error thrown by the overwritten `then`. */
const THEN_TEXT = 'overwritten-then-secret-6147';

const SECRETS: readonly string[] = [
  PROVIDER_TEXT,
  THEN_TEXT,
  SIGNED_URL,
  'downloads.example.test',
  '0123456789abcdef0123456789abcdef',
];

/** Globals that would mean the adapter reaches past the injected callback. */
const TRAPPED_GLOBALS: readonly string[] = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  '__TAURI__',
  '__TAURI_INTERNALS__',
  '__TAURI_IPC__',
  '__TAURI_METADATA__',
];

const RESULT_MARKER = 'UI06P_PROBE_CHILD_RESULT:';

// ---------------------------------------------------------------------------
// Isolated child fixture (plain JavaScript ES module, test-only)
// ---------------------------------------------------------------------------

const CHILD_SOURCE: string = [
  'const BRIDGE_URL = ' + JSON.stringify(BRIDGE_SPECIFIER) + ';',
  'const SIGNED_URL = ' + JSON.stringify(SIGNED_URL) + ';',
  'const PROVIDER_TEXT = ' + JSON.stringify(PROVIDER_TEXT) + ';',
  'const THEN_TEXT = ' + JSON.stringify(THEN_TEXT) + ';',
  'const SECRETS = ' + JSON.stringify(SECRETS) + ';',
  'const TRAPPED = ' + JSON.stringify(TRAPPED_GLOBALS) + ';',
  'const MARKER = ' + JSON.stringify(RESULT_MARKER) + ';',
  '',
  'const touched = [];',
  'for (const key of TRAPPED) {',
  '  Object.defineProperty(globalThis, key, {',
  '    configurable: true,',
  '    get() { touched.push(key); return undefined; },',
  '  });',
  '}',
  '',
  '// Child-only detector: this process is isolated from the shared test runner.',
  'const unhandled = [];',
  "process.on('unhandledRejection', (reason) => { unhandled.push(reason); });",
  '',
  'const flush = async () => {',
  '  for (let i = 0; i < 5; i += 1) {',
  '    await new Promise((resolve) => setTimeout(resolve, 0));',
  '  }',
  '  await new Promise((resolve) => setImmediate(resolve));',
  '};',
  '',
  '// Control: prove the detector reports a deliberately unhandled rejection.',
  "const control = { synthetic: 'control' };",
  'Promise.reject(control);',
  'await flush();',
  'const controlDetected = unhandled.includes(control);',
  'unhandled.length = 0;',
  '',
  'const { createProbeBridge, ProbeBridgeError, PROBE_BRIDGE_ERROR_MESSAGES } = await import(BRIDGE_URL);',
  'const FAILED_MESSAGE = PROBE_BRIDGE_ERROR_MESSAGES.failed;',
  '',
  'const leaks = (reason) => {',
  '  const surfaces = [];',
  '  try {',
  "    if (reason !== null && (typeof reason === 'object' || typeof reason === 'function')) {",
  "      surfaces.push(String(reason.message), String(reason.name), String(reason), String(reason.stack ?? ''));",
  '      for (const key of Object.getOwnPropertyNames(reason)) surfaces.push(String(reason[key]));',
  '    } else {',
  '      surfaces.push(String(reason));',
  '    }',
  '  } catch {',
  '    return true;',
  '  }',
  '  return surfaces.some((surface) => SECRETS.some((secret) => surface.includes(secret)));',
  '};',
  '',
  'const describe = (reason, original) => {',
  '  const isBridgeError = reason instanceof ProbeBridgeError;',
  '  return {',
  "    status: 'rejected',",
  '    raw: reason === original,',
  '    isBridgeError,',
  '    code: isBridgeError ? reason.code : null,',
  '    messageFixed: isBridgeError && reason.message === FAILED_MESSAGE,',
  "    nameFixed: isBridgeError && reason.name === 'ProbeBridgeError',",
  "    hasCause: isBridgeError && 'cause' in reason,",
  '    leaks: leaks(reason),',
  '  };',
  '};',
  '',
  'const runCase = async (kind) => {',
  "  const original = new Error(PROVIDER_TEXT + ' ' + SIGNED_URL);",
  '  const calls = [];',
  '  let fixture = null;',
  '  const invoke = (command, args) => {',
  '    calls.push({ command, args });',
  '    // A genuine, already rejected native Promise with a throwing `then`.',
  '    const injected = Promise.reject(original);',
  "    const fail = () => { throw new Error(THEN_TEXT + ' ' + SIGNED_URL); };",
  "    if (kind === 'method') {",
  "      Object.defineProperty(injected, 'then', { configurable: true, value: fail });",
  '    } else {',
  "      Object.defineProperty(injected, 'then', { configurable: true, get: fail });",
  '    }',
  '    fixture = {',
  '      genuine: Object.getPrototypeOf(injected) === Promise.prototype && Promise.resolve(injected) === injected,',
  "      ownThen: Object.prototype.hasOwnProperty.call(injected, 'then'),",
  '    };',
  '    return injected;',
  '  };',
  '',
  '  const before = unhandled.length;',
  "  let outcome = { status: 'pending' };",
  '  let probe;',
  '  try {',
  '    probe = createProbeBridge(invoke)(SIGNED_URL, new AbortController().signal);',
  '  } catch (error) {',
  "    outcome = { status: 'syncThrow', raw: error === original, leaks: leaks(error) };",
  '  }',
  '  if (probe !== undefined) {',
  '    Promise.resolve(probe).then(',
  "      () => { outcome = { status: 'resolved' }; },",
  '      (reason) => { outcome = describe(reason, original); },',
  '    );',
  '  }',
  '  await flush();',
  '  const caseUnhandled = unhandled.slice(before);',
  '  return {',
  '    kind,',
  '    fixture,',
  '    calls: calls.length,',
  "    commandOk: calls.length === 1 && calls[0].command === 'probe_url',",
  '    argsOk: calls.length === 1 && JSON.stringify(calls[0].args) === JSON.stringify({ req: { url: SIGNED_URL } }),',
  '    outcome,',
  '    originalUnhandled: caseUnhandled.includes(original),',
  '    unhandledCount: caseUnhandled.length,',
  '  };',
  '};',
  '',
  'const results = [];',
  "for (const kind of ['method', 'getter']) results.push(await runCase(kind));",
  'await flush();',
  "process.stdout.write(MARKER + JSON.stringify({ controlDetected, results, touched, unhandledTotal: unhandled.length }) + '\\n');",
].join('\n');

// ---------------------------------------------------------------------------
// Child runner
// ---------------------------------------------------------------------------

interface ChildOutcome {
  readonly status: 'pending' | 'resolved' | 'rejected' | 'syncThrow';
  readonly raw?: boolean;
  readonly isBridgeError?: boolean;
  readonly code?: string | null;
  readonly messageFixed?: boolean;
  readonly nameFixed?: boolean;
  readonly hasCause?: boolean;
  readonly leaks?: boolean;
}

interface ChildCase {
  readonly kind: string;
  readonly fixture: { readonly genuine: boolean; readonly ownThen: boolean } | null;
  readonly calls: number;
  readonly commandOk: boolean;
  readonly argsOk: boolean;
  readonly outcome: ChildOutcome;
  readonly originalUnhandled: boolean;
  readonly unhandledCount: number;
}

interface ChildReport {
  readonly controlDetected: boolean;
  readonly results: readonly ChildCase[];
  readonly touched: readonly string[];
  readonly unhandledTotal: number;
}

/** Forwards only the TypeScript-stripping flags this process was started with. */
function typeStrippingFlags(): string[] {
  return nodeProcess.execArgv.filter((arg) => /^--(?:no-)?experimental-(?:strip|transform)-types$/.test(arg));
}

function childEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...nodeProcess.env };
  // The child is a plain script, not a node:test subprocess.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runIsolatedChild(): ChildReport {
  let stdout: string;
  try {
    stdout = childProcess.execFileSync(
      nodeProcess.execPath,
      [...typeStrippingFlags(), '--input-type=module', '-e', CHILD_SOURCE],
      {
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 1024 * 1024,
        env: childEnv(),
      },
    );
  } catch (error) {
    const failure = (typeof error === 'object' && error !== null ? error : {}) as ExecFailure;
    const stderr = String(failure.stderr ?? '');
    // Never echo the child's stderr: it would carry the raw provider text.
    return assert.fail(
      'isolated child did not finish cleanly: ' +
        `code=${String(failure.code ?? '')} status=${String(failure.status ?? '')} ` +
        `signal=${String(failure.signal ?? '')} ` +
        `stderr mentions provider text=${String(stderr.includes(PROVIDER_TEXT))}`,
    );
  }

  const line = stdout.split(/\r?\n/).find((candidate) => candidate.startsWith(RESULT_MARKER));
  if (line === undefined) {
    return assert.fail('isolated child printed no result line');
  }
  return JSON.parse(line.slice(RESULT_MARKER.length)) as ChildReport;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

test('observes the provider rejection despite overwritten then', () => {
  const report = runIsolatedChild();

  assert.strictEqual(report.controlDetected, true, 'child detector must see a deliberately unhandled control rejection');
  assert.deepStrictEqual(
    report.results.map((result) => result.kind),
    ['method', 'getter'],
    'child must run both overwritten-then variants',
  );

  for (const result of report.results) {
    const label = `overwritten then ${result.kind}`;

    // The trigger is what it claims to be.
    assert.ok(result.fixture !== null, `${label}: invoke was never called`);
    assert.strictEqual(result.fixture.genuine, true, `${label}: fixture must be a genuine native Promise`);
    assert.strictEqual(result.fixture.ownThen, true, `${label}: fixture must carry an overwritten then`);
    assert.strictEqual(result.calls, 1, `${label}: invoke must be called exactly once`);
    assert.strictEqual(result.commandOk, true, `${label}: invoke must receive probe_url`);
    assert.strictEqual(result.argsOk, true, `${label}: invoke must receive { req: { url } }`);

    // The caller sees only the fixed failed error.
    const outcome = result.outcome;
    assert.strictEqual(outcome.status, 'rejected', `${label}: expected a rejected probe, got ${outcome.status}`);
    assert.strictEqual(outcome.raw, false, `${label}: probe must not reject with the raw provider rejection`);
    assert.strictEqual(outcome.isBridgeError, true, `${label}: expected a ProbeBridgeError`);
    assert.strictEqual(outcome.code, 'failed', `${label}: wrong error code`);
    assert.strictEqual(outcome.messageFixed, true, `${label}: message is not the fixed copy`);
    assert.strictEqual(outcome.nameFixed, true, `${label}: wrong error name`);
    assert.strictEqual(outcome.hasCause, false, `${label}: error must not carry a cause`);
    assert.strictEqual(outcome.leaks, false, `${label}: error leaks provider text or the URL`);

    // The provider's original rejection was observed, not left unhandled.
    assert.strictEqual(
      result.originalUnhandled,
      false,
      `${label}: the provider's original rejection leaked as an unhandled rejection`,
    );
    assert.strictEqual(result.unhandledCount, 0, `${label}: an unhandled rejection was reported`);
  }

  assert.strictEqual(report.unhandledTotal, 0, 'an unhandled rejection was reported in the child');
  assert.deepStrictEqual(report.touched, [], 'the adapter touched network or Tauri globals');
});
