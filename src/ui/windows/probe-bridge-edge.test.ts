/**
 * UI-06 edge-case RED tests for the probe adapter (probe-bridge.ts, SPEC 4.2),
 * from the Codex review of the existing implementation:
 *
 * 1. The exported fixed copy (`PROBE_BRIDGE_ERROR_MESSAGES`) is only typed
 *    `Readonly`; at runtime it can be mutated, so a caller could change the
 *    "fixed" rejection messages.
 * 2. `pending.then(...)` runs outside the try block, so a synchronous throw
 *    while attaching the Promise handlers escapes as the raw error (with its
 *    text) instead of the fixed `failed` error.
 * 3. An earlier `abort` listener on the caller's signal can call
 *    `stopImmediatePropagation()`, so the adapter never hears the abort and a
 *    later successful `invoke` resolves the probe. On settlement the adapter
 *    must still notice the signal is aborted and reject with `aborted`. A
 *    prompt rejection is not required in that artificially blocked case.
 *
 * Run natively with no npm packages (Node type stripping):
 *   node --test src/ui/windows/probe-bridge-edge.test.ts
 *
 * Same loading pattern as probe-bridge.test.ts (dynamic imports with
 * non-literal specifiers, type-only `import('...')` queries). Every `invoke`
 * is an in-memory fake, every URL is synthetic (`*.example.test`), network and
 * Tauri globals are trapped, and any unhandled rejection fails the test.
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

interface NodeProcess {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
}

type BridgeModule = typeof import('./probe-bridge');
type ProbeUrlInvoke = import('./probe-bridge').ProbeUrlInvoke;
type ProbeBridgeErrorCode = import('./probe-bridge').ProbeBridgeErrorCode;
type ProbeUrlResult = Awaited<ReturnType<ProbeUrlInvoke>>;
type AddDownloadProbeHandler = import('./add-download-model').AddDownloadProbeHandler;
type AddDownloadProbeSummary = import('./add-download-model').AddDownloadProbeSummary;

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const BRIDGE_SPECIFIER: string = new URL('./probe-bridge.ts', import.meta.url).href;

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert: StrictAssert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const { createProbeBridge, ProbeBridgeError, PROBE_BRIDGE_ERROR_MESSAGES } = (await import(
  BRIDGE_SPECIFIER
)) as BridgeModule;

const nodeProcess = (globalThis as unknown as { process: NodeProcess }).process;

/** The fixed copy as loaded, before any test touches it. */
const ORIGINAL_MESSAGES: Readonly<Record<string, string>> = { ...PROBE_BRIDGE_ERROR_MESSAGES };
const ERROR_CODES: readonly ProbeBridgeErrorCode[] = ['aborted', 'failed', 'invalidResponse'];

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

const SIGNED_URL =
  'https://downloads.example.test/releases/VelocityDM%20Setup.exe' +
  '?X-Amz-Credential=TESTKEY%2F20261224%2Fus-east-1%2Fs3%2Faws4_request' +
  '&X-Amz-Signature=0123456789abcdef0123456789abcdef' +
  '&token=ab+cd%3D%3D';
const FINAL_URL = 'https://cdn-final.example.test/blob/7f3a?sig=feedface00';

const URL_SECRETS: readonly string[] = [
  SIGNED_URL,
  FINAL_URL,
  'downloads.example.test',
  'cdn-final.example.test',
  '0123456789abcdef0123456789abcdef',
  'feedface00',
];

const SAVE_DIR = 'C:\\Users\\Synthetic\\Downloads\\Programs';

function fullProbeResult(): ProbeUrlResult {
  return {
    url: SIGNED_URL,
    finalUrl: FINAL_URL,
    engineKind: 'multipart',
    suggestedFileName: 'VelocityDM Setup.exe',
    suggestedSaveDir: SAVE_DIR,
    category: 'programs',
    totalBytes: 12_345_678,
    resumable: true,
    title: 'Synthetic title',
    thumbnailUrl: null,
    durationSec: null,
    formats: [],
    playlistItems: [],
  } as unknown as ProbeUrlResult;
}

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

interface InvokeCall {
  readonly command: string;
  readonly args: unknown;
}

function recordingInvoke(respond: (call: InvokeCall) => Promise<unknown>): {
  readonly invoke: ProbeUrlInvoke;
  readonly calls: InvokeCall[];
} {
  const calls: InvokeCall[] = [];
  const invoke: ProbeUrlInvoke = (command, args) => {
    const call: InvokeCall = { command, args };
    calls.push(call);
    return respond(call) as Promise<ProbeUrlResult>;
  };
  return { invoke, calls };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type Outcome =
  | { readonly status: 'pending' }
  | { readonly status: 'resolved'; readonly value: unknown }
  | { readonly status: 'rejected'; readonly reason: unknown };

/** Lets a test look at a promise's state without awaiting it. Handles rejection. */
function observe(promise: Promise<unknown>): () => Outcome {
  let outcome: Outcome = { status: 'pending' };
  promise.then(
    (value) => {
      outcome = { status: 'resolved', value };
    },
    (reason: unknown) => {
      outcome = { status: 'rejected', reason };
    },
  );
  return () => outcome;
}

async function settle(promise: Promise<unknown>): Promise<Outcome> {
  try {
    return { status: 'resolved', value: await promise };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

/** Drains microtasks and a few macrotask turns (enough for unhandledRejection to fire). */
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Calls the handler, failing the test if it throws synchronously instead of rejecting. */
function start(handler: AddDownloadProbeHandler, url: string, signal: AbortSignal): Promise<AddDownloadProbeSummary> {
  try {
    return handler(url, signal);
  } catch {
    return assert.fail('the probe handler threw synchronously instead of returning a rejected promise');
  }
}

/** Describes a value without echoing provider text into the test report. */
function describeValue(value: unknown): string {
  if (value instanceof ProbeBridgeError) return `ProbeBridgeError(${value.code})`;
  if (value instanceof Error) return `raw ${value.name}`;
  return typeof value;
}

/**
 * Asserts a fixed ProbeBridgeError with the given code, whose message is the
 * original fixed copy and which carries none of the secrets anywhere and no
 * `cause`.
 */
function expectBridgeError(
  outcome: Outcome,
  code: ProbeBridgeErrorCode,
  secrets: readonly string[],
  label: string,
): void {
  if (outcome.status !== 'rejected') {
    const detail = outcome.status === 'resolved' ? `resolved with ${describeValue(outcome.value)}` : 'still pending';
    assert.fail(`${label}: expected a rejection with "${code}", got ${detail}`);
  }
  const reason = outcome.reason;
  assert.ok(
    reason instanceof ProbeBridgeError,
    `${label}: expected a ProbeBridgeError, got ${describeValue(reason)}`,
  );
  assert.strictEqual(reason.code, code, `${label}: wrong error code`);
  assert.strictEqual(reason.message, ORIGINAL_MESSAGES[code], `${label}: message is not the fixed copy`);
  assert.strictEqual(reason.name, 'ProbeBridgeError', `${label}: wrong error name`);
  assert.strictEqual('cause' in reason, false, `${label}: error must not carry a cause`);

  const surfaces: string[] = [reason.message, reason.name, String(reason), String(reason.stack ?? '')];
  for (const key of Object.getOwnPropertyNames(reason)) {
    surfaces.push(String((reason as unknown as Record<string, unknown>)[key]));
  }
  for (const secret of [...URL_SECRETS, ...secrets]) {
    for (const surface of surfaces) {
      assert.strictEqual(surface.includes(secret), false, `${label}: error leaks ${JSON.stringify(secret)}`);
    }
  }
}

function expectOnlyProbeUrlCalls(calls: readonly InvokeCall[], expectedUrls: readonly string[], label: string): void {
  assert.deepStrictEqual(
    calls.map((call) => call.command),
    expectedUrls.map(() => 'probe_url'),
    `${label}: unexpected invoke commands`,
  );
  calls.forEach((call, index) => {
    assert.deepStrictEqual(call.args, { req: { url: expectedUrls[index] } }, `${label}: unexpected invoke args`);
  });
}

/** Globals that would mean the adapter reaches past the injected callback. */
const TRAPPED_GLOBALS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  '__TAURI__',
  '__TAURI_INTERNALS__',
  '__TAURI_IPC__',
  '__TAURI_METADATA__',
] as const;

/**
 * node:test `test` plus traps: network / Tauri globals record any access, and
 * any unhandled rejection during the test fails it.
 */
function probeTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    const touched: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of TRAPPED_GLOBALS) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        get() {
          touched.push(key);
          return undefined;
        },
      });
    }
    nodeProcess.on('unhandledRejection', onUnhandled);
    try {
      await fn();
      await flush();
    } finally {
      nodeProcess.off('unhandledRejection', onUnhandled);
      for (const key of TRAPPED_GLOBALS) {
        const descriptor = saved.get(key);
        if (descriptor === undefined) {
          delete (globalThis as unknown as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, descriptor);
        }
      }
    }
    assert.deepStrictEqual(touched, [], 'the adapter touched network or Tauri globals');
    assert.strictEqual(unhandled.length, 0, 'an unhandled rejection was reported');
  });
}

// ---------------------------------------------------------------------------
// 1. Fixed copy
// ---------------------------------------------------------------------------

probeTest('fixed probe copy is frozen', async () => {
  for (const code of ERROR_CODES) {
    const message = ORIGINAL_MESSAGES[code];
    assert.ok(typeof message === 'string' && message.length > 0, `${code}: fixed copy must be a non-empty string`);
  }

  assert.strictEqual(
    Object.isFrozen(PROBE_BRIDGE_ERROR_MESSAGES),
    true,
    'PROBE_BRIDGE_ERROR_MESSAGES must be frozen at runtime, not only typed Readonly',
  );

  const mutable = PROBE_BRIDGE_ERROR_MESSAGES as unknown as Record<string, unknown>;
  try {
    // Strict-mode writes to a frozen object throw; that is the expected path.
    try {
      mutable.failed = `tampered copy ${SIGNED_URL}`;
    } catch {
      /* expected when frozen */
    }
    try {
      delete mutable.aborted;
    } catch {
      /* expected when frozen */
    }
    try {
      mutable.extra = 'tampered extra';
    } catch {
      /* expected when frozen */
    }

    assert.deepStrictEqual({ ...PROBE_BRIDGE_ERROR_MESSAGES }, ORIGINAL_MESSAGES, 'fixed copy changed at runtime');
    for (const code of ERROR_CODES) {
      assert.strictEqual(
        new ProbeBridgeError(code).message,
        ORIGINAL_MESSAGES[code],
        `${code}: new errors must keep the original fixed copy`,
      );
    }
  } finally {
    // Undo any successful mutation so later tests in this file see the original copy.
    if (!Object.isFrozen(PROBE_BRIDGE_ERROR_MESSAGES)) {
      for (const key of Object.keys(mutable)) {
        if (!(key in ORIGINAL_MESSAGES)) delete mutable[key];
      }
      for (const [key, value] of Object.entries(ORIGINAL_MESSAGES)) {
        mutable[key] = value;
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Promise handler attach failure
// ---------------------------------------------------------------------------

/**
 * A real, already fulfilled native Promise whose `then` throws synchronously
 * when the adapter attaches its handlers. `Promise.resolve` hands a native
 * promise back unchanged, so the throw happens at `pending.then(...)`.
 * The promise itself never rejects, so nothing can become unhandled.
 */
function promiseWithThrowingThen(kind: 'method' | 'getter', text: string): Promise<unknown> {
  const promise = Promise.resolve<unknown>(fullProbeResult());
  const fail = (): never => {
    throw new Error(text);
  };
  if (kind === 'method') {
    Object.defineProperty(promise, 'then', { configurable: true, value: fail });
  } else {
    Object.defineProperty(promise, 'then', { configurable: true, get: fail });
  }
  return promise;
}

probeTest('maps a Promise handler attach failure to the fixed failed error', async () => {
  const providerText = 'attach-throw-secret-2846';
  for (const kind of ['method', 'getter'] as const) {
    const label = `throwing then ${kind}`;
    const { invoke, calls } = recordingInvoke(() => promiseWithThrowingThen(kind, `${providerText} ${SIGNED_URL}`));

    const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal));

    expectBridgeError(outcome, 'failed', [providerText], label);
    expectOnlyProbeUrlCalls(calls, [SIGNED_URL], label);
  }
});

// ---------------------------------------------------------------------------
// 3. Abort hidden by an earlier listener
// ---------------------------------------------------------------------------

probeTest('abort not success on settlement when notification blocked', async () => {
  const reasonText = 'blocked-abort-secret-9154';
  const pending = deferred<unknown>();
  const { invoke, calls } = recordingInvoke(() => pending.promise);
  const controller = new AbortController();

  // Registered before the probe starts, so it runs first and hides the abort
  // event from every later listener (including the adapter's).
  let blockedEvents = 0;
  controller.signal.addEventListener('abort', (event: Event) => {
    blockedEvents += 1;
    event.stopImmediatePropagation();
  });

  const outcomeOf = observe(start(createProbeBridge(invoke), SIGNED_URL, controller.signal));
  await flush();
  expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'started');
  assert.strictEqual(outcomeOf().status, 'pending', 'probe must stay pending while invoke is pending');

  controller.abort(new Error(`${reasonText} ${SIGNED_URL}`));
  await flush();
  assert.strictEqual(blockedEvents, 1, 'the synthetic blocker must have consumed the abort event');
  assert.strictEqual(controller.signal.aborted, true, 'the signal itself must still report aborted');

  // A prompt rejection is NOT required here: the event was hidden on purpose.
  // If the adapter did settle already, it may only have been as aborted.
  const beforeSettlement = outcomeOf();
  if (beforeSettlement.status !== 'pending') {
    expectBridgeError(beforeSettlement, 'aborted', [reasonText], 'before settlement');
  }

  // invoke now succeeds; the probe must not resolve because the signal is aborted.
  pending.resolve(fullProbeResult());
  await flush();

  expectBridgeError(outcomeOf(), 'aborted', [reasonText], 'after a successful settlement');
  expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'after settlement');
});
