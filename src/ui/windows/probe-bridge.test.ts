/**
 * UI-06 RED tests for the future probe adapter (probe-bridge.ts, SPEC 4.2).
 *
 * Run natively with no npm packages (Node type stripping):
 *   node --test src/ui/windows/probe-bridge.test.ts
 *
 * Same loading pattern as add-download-model.test.ts: node:test, node:assert
 * and the module under test are loaded through dynamic imports with
 * non-literal specifiers, so the root tsconfig (Bundler resolution, no
 * @types/node, no allowImportingTsExtensions) accepts the file while Node
 * resolves the explicit `.ts` path. Types come back through type-only
 * `import('...')` queries, which are erased at runtime.
 *
 * Every `invoke` here is an in-memory fake. All URLs are synthetic
 * (`*.example.test`). Each test also traps fetch, WebSocket and the Tauri
 * globals, so any attempt to reach a real network or a real Tauri runtime
 * fails the test.
 */

export {};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type NodeTest = (name: string, fn: () => void | Promise<void>) => unknown;

interface StrictAssert {
  ok(value: unknown, message?: string): asserts value;
  strictEqual(actual: unknown, expected: unknown, message?: string): void;
  notStrictEqual(actual: unknown, expected: unknown, message?: string): void;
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

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

const SIGNED_URL =
  'https://downloads.example.test/releases/VelocityDM%20Setup.exe' +
  '?X-Amz-Credential=TESTKEY%2F20261224%2Fus-east-1%2Fs3%2Faws4_request' +
  '&X-Amz-Signature=0123456789abcdef0123456789abcdef' +
  '&token=ab+cd%3D%3D';
const FINAL_URL = 'https://cdn-final.example.test/blob/7f3a?sig=feedface00';
const OTHER_URL = 'http://mirror.example.test:8080/archive.zip?part=2&b=1&a=';

const URL_SECRETS: readonly string[] = [
  SIGNED_URL,
  FINAL_URL,
  OTHER_URL,
  'downloads.example.test',
  'cdn-final.example.test',
  'mirror.example.test',
  '0123456789abcdef0123456789abcdef',
  'feedface00',
];

const SAVE_DIR = 'C:\\Users\\Synthetic\\Downloads\\Programs';

/** A full contract-shaped probe result, plus optional overrides / extra fields. */
function fullProbeResult(overrides: Readonly<Record<string, unknown>> = {}): ProbeUrlResult {
  const base: ProbeUrlResult = {
    url: SIGNED_URL,
    finalUrl: FINAL_URL,
    engineKind: 'multipart',
    suggestedFileName: 'VelocityDM Setup.exe',
    suggestedSaveDir: SAVE_DIR,
    category: 'programs',
    totalBytes: 12_345_678,
    resumable: true,
    title: 'Synthetic title',
    thumbnailUrl: 'https://img.example.test/thumb.jpg?sig=thumb',
    durationSec: 12,
    formats: [
      {
        formatId: 'synthetic-1',
        label: 'Synthetic format',
        ext: 'mp4',
        resolution: '1920x1080',
        estimatedBytes: 1000,
        audioOnly: false,
      },
    ],
    playlistItems: [{ id: 'p1', title: 'Synthetic item', url: 'https://list.example.test/1' }],
  };
  return { ...base, ...overrides } as unknown as ProbeUrlResult;
}

/** A full probe result with one field removed. */
function withoutField(field: string): ProbeUrlResult {
  const copy = { ...fullProbeResult() } as unknown as Record<string, unknown>;
  delete copy[field];
  return copy as unknown as ProbeUrlResult;
}

const EXPECTED_SUMMARY: AddDownloadProbeSummary = {
  suggestedFileName: 'VelocityDM Setup.exe',
  suggestedSaveDir: SAVE_DIR,
  totalBytes: 12_345_678,
  resumable: true,
};

const SUMMARY_KEYS = ['resumable', 'suggestedFileName', 'suggestedSaveDir', 'totalBytes'];

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

interface InvokeCall {
  readonly command: string;
  readonly args: unknown;
}

/** Fake `invoke` that records every call and answers through `respond`. */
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
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function describeValue(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return typeof value;
}

function expectResolved(outcome: Outcome, label: string): unknown {
  if (outcome.status !== 'resolved') {
    const detail = outcome.status === 'rejected' ? describeValue(outcome.reason) : 'still pending';
    return assert.fail(`${label}: expected the probe to resolve, got ${detail}`);
  }
  return outcome.value;
}

/**
 * Asserts a fixed ProbeBridgeError with the given code, whose message is the
 * frozen copy and which carries none of the secrets anywhere (message, name,
 * stack, own properties) and no `cause`.
 */
function expectBridgeError(
  outcome: Outcome,
  code: ProbeBridgeErrorCode,
  secrets: readonly string[],
  label: string,
): void {
  if (outcome.status !== 'rejected') {
    assert.fail(`${label}: expected a rejection with "${code}", got ${outcome.status}`);
  }
  const reason = outcome.reason;
  assert.ok(
    reason instanceof ProbeBridgeError,
    `${label}: expected a ProbeBridgeError, got ${describeValue(reason)}`,
  );
  assert.strictEqual(reason.code, code, `${label}: wrong error code`);
  assert.strictEqual(reason.message, PROBE_BRIDGE_ERROR_MESSAGES[code], `${label}: message is not the fixed copy`);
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
 * node:test `test` plus traps: every listed global is replaced with a getter
 * that records the access (fetch / WebSocket included), and restored after.
 */
function probeTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    const touched: string[] = [];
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
    try {
      await fn();
      await flush();
    } finally {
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
  });
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

probeTest('invokes exactly the frozen probe_url command with { req: { url } }', async () => {
  const { invoke, calls } = recordingInvoke(() => Promise.resolve(fullProbeResult()));
  // Type-level check: the bridge is a drop-in AddDownloadWindow `onProbe`.
  const handler: AddDownloadProbeHandler = createProbeBridge(invoke);

  const outcome = await settle(start(handler, SIGNED_URL, new AbortController().signal));

  expectResolved(outcome, 'valid response');
  assert.strictEqual(calls.length, 1, 'invoke must be called exactly once');
  const call = calls[0]!;
  assert.strictEqual(call.command, 'probe_url');
  assert.deepStrictEqual(call.args, { req: { url: SIGNED_URL } });

  const args = call.args as { req: Record<string, unknown> };
  assert.deepStrictEqual(Object.keys(args), ['req'], 'args must contain only req');
  assert.deepStrictEqual(Object.keys(args.req), ['url'], 'req must contain only url');
  // Signed links break if re-encoded; the URL must reach invoke untouched.
  assert.strictEqual(args.req.url, SIGNED_URL);
});

probeTest('passes each URL through exactly as received', async () => {
  const { invoke, calls } = recordingInvoke(() => Promise.resolve(fullProbeResult()));
  const handler = createProbeBridge(invoke);

  const urls = [SIGNED_URL, OTHER_URL, 'https://example.test', 'https://files.example.test:443/a%7e.bin?b=2&a=1'];
  for (const url of urls) {
    expectResolved(await settle(start(handler, url, new AbortController().signal)), url);
  }

  expectOnlyProbeUrlCalls(calls, urls, 'pass-through');
});

// ---------------------------------------------------------------------------
// The result
// ---------------------------------------------------------------------------

probeTest('resolves with only the displayed metadata, never url, finalUrl or extra fields', async () => {
  const source = fullProbeResult({
    internalDebug: `provider said ${SIGNED_URL}`,
    headers: { Authorization: 'Bearer synthetic-token-5521' },
  });
  const { invoke } = recordingInvoke(() => Promise.resolve(source));
  const handler = createProbeBridge(invoke);

  const summary = expectResolved(
    await settle(start(handler, SIGNED_URL, new AbortController().signal)),
    'full response',
  ) as Record<string, unknown>;

  assert.deepStrictEqual(summary, EXPECTED_SUMMARY);
  assert.deepStrictEqual(Object.keys(summary).sort(), SUMMARY_KEYS, 'summary must hold only displayed fields');
  assert.notStrictEqual(summary, source, 'summary must be a fresh object, not the IPC response');
  assert.strictEqual('url' in summary, false);
  assert.strictEqual('finalUrl' in summary, false);

  const serialized = JSON.stringify(summary);
  for (const secret of [...URL_SECRETS, 'Synthetic title', 'synthetic-token-5521', 'provider said', 'sig=']) {
    assert.strictEqual(serialized.includes(secret), false, `summary leaks ${JSON.stringify(secret)}`);
  }

  // Later changes to the IPC object must not reach what the window displays.
  (source as unknown as Record<string, unknown>).suggestedFileName = 'changed.bin';
  (source as unknown as Record<string, unknown>).totalBytes = 1;
  assert.deepStrictEqual(summary, EXPECTED_SUMMARY);
});

probeTest('accepts null, zero and the largest safe integer as the size', async () => {
  const sizes: ReadonlyArray<number | null> = [null, 0, 1, 1024, Number.MAX_SAFE_INTEGER];
  for (const totalBytes of sizes) {
    for (const resumable of [true, false]) {
      const { invoke } = recordingInvoke(() => Promise.resolve(fullProbeResult({ totalBytes, resumable })));
      const label = `totalBytes=${String(totalBytes)} resumable=${String(resumable)}`;
      const summary = expectResolved(
        await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal)),
        label,
      );
      assert.deepStrictEqual(summary, { ...EXPECTED_SUMMARY, totalBytes, resumable }, label);
    }
  }
});

probeTest('accepts empty display strings, which the existing UI types allow', async () => {
  const { invoke } = recordingInvoke(() =>
    Promise.resolve(fullProbeResult({ suggestedFileName: '', suggestedSaveDir: '' })),
  );
  const summary = expectResolved(
    await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal)),
    'empty strings',
  );
  assert.deepStrictEqual(summary, { ...EXPECTED_SUMMARY, suggestedFileName: '', suggestedSaveDir: '' });
});

// ---------------------------------------------------------------------------
// Shape errors
// ---------------------------------------------------------------------------

probeTest('rejects malformed responses with the fixed invalidResponse error', async () => {
  const providerText = 'provider-shape-secret-8812';
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['a string', `${providerText} ${SIGNED_URL}`],
    ['a number', 42],
    ['a boolean', true],
    ['an array', [fullProbeResult()]],
    ['missing suggestedFileName', withoutField('suggestedFileName')],
    ['missing suggestedSaveDir', withoutField('suggestedSaveDir')],
    ['missing totalBytes', withoutField('totalBytes')],
    ['missing resumable', withoutField('resumable')],
    ['numeric file name', fullProbeResult({ suggestedFileName: 7, error: providerText })],
    ['null file name', fullProbeResult({ suggestedFileName: null })],
    ['boxed string file name', fullProbeResult({ suggestedFileName: new String('a.bin') })],
    ['object save dir', fullProbeResult({ suggestedSaveDir: { path: SAVE_DIR } })],
    ['undefined totalBytes', fullProbeResult({ totalBytes: undefined })],
    ['NaN totalBytes', fullProbeResult({ totalBytes: Number.NaN })],
    ['Infinity totalBytes', fullProbeResult({ totalBytes: Number.POSITIVE_INFINITY })],
    ['-Infinity totalBytes', fullProbeResult({ totalBytes: Number.NEGATIVE_INFINITY })],
    ['negative totalBytes', fullProbeResult({ totalBytes: -1 })],
    ['fractional totalBytes', fullProbeResult({ totalBytes: 1.5 })],
    ['unsafe integer totalBytes', fullProbeResult({ totalBytes: Number.MAX_SAFE_INTEGER + 1 })],
    ['huge totalBytes', fullProbeResult({ totalBytes: 1e300 })],
    ['string totalBytes', fullProbeResult({ totalBytes: '1024' })],
    ['bigint totalBytes', fullProbeResult({ totalBytes: BigInt(1024) })],
    ['boxed number totalBytes', fullProbeResult({ totalBytes: new Number(1024) })],
    ['string resumable', fullProbeResult({ resumable: 'true' })],
    ['numeric resumable', fullProbeResult({ resumable: 1 })],
    ['null resumable', fullProbeResult({ resumable: null })],
  ];

  for (const [label, response] of cases) {
    const { invoke, calls } = recordingInvoke(() => Promise.resolve(response));
    const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal));
    expectBridgeError(outcome, 'invalidResponse', [providerText], label);
    expectOnlyProbeUrlCalls(calls, [SIGNED_URL], label);
  }
});

probeTest('treats a response that throws while being read as invalidResponse', async () => {
  const providerText = 'getter-secret-3307';
  const throwingGetter = {
    ...fullProbeResult(),
    get suggestedFileName(): string {
      throw new Error(`${providerText} ${SIGNED_URL}`);
    },
  };
  const throwingProxy = new Proxy(
    {},
    {
      // Promise assimilation: resolving a promise with an object reads its
      // `then` to check for a thenable. Answer `undefined` for exactly that key
      // so the proxy is delivered as a plain response; every metadata read
      // still throws.
      get(_target: object, key: string | symbol): undefined {
        if (key === 'then') return undefined;
        throw new Error(`${providerText} ${SIGNED_URL}`);
      },
      has(): never {
        throw new Error(`${providerText} ${SIGNED_URL}`);
      },
      ownKeys(): never {
        throw new Error(`${providerText} ${SIGNED_URL}`);
      },
      getOwnPropertyDescriptor(): never {
        throw new Error(`${providerText} ${SIGNED_URL}`);
      },
      getPrototypeOf(): never {
        throw new Error(`${providerText} ${SIGNED_URL}`);
      },
    },
  );

  for (const [label, response] of [
    ['throwing getter', throwingGetter],
    ['throwing proxy', throwingProxy],
  ] as const) {
    const { invoke } = recordingInvoke(() => Promise.resolve(response));
    const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal));
    expectBridgeError(outcome, 'invalidResponse', [providerText], label);
  }
});

probeTest('never resolves with a size other than the one it validated', async () => {
  let reads = 0;
  const shifting = {
    ...fullProbeResult(),
    get totalBytes(): unknown {
      reads += 1;
      return reads === 1 ? 1024 : -1;
    },
  };
  const { invoke } = recordingInvoke(() => Promise.resolve(shifting));
  const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal));

  if (outcome.status === 'resolved') {
    assert.deepStrictEqual(outcome.value, { ...EXPECTED_SUMMARY, totalBytes: 1024 });
  } else {
    expectBridgeError(outcome, 'invalidResponse', [], 'shifting getter');
  }
});

// ---------------------------------------------------------------------------
// Invoke errors
// ---------------------------------------------------------------------------

probeTest('maps invoke rejections to the fixed failed error without URL or provider text', async () => {
  const providerText = 'provider-secret-7731';
  const providerError = new Error(`yt-dlp ERROR: HTTP Error Forbidden for ${SIGNED_URL} (${providerText})`, {
    cause: new Error(FINAL_URL),
  });
  const reasons: ReadonlyArray<readonly [string, unknown]> = [
    ['Error with URL and provider text', providerError],
    ['string', `${providerText}: ${SIGNED_URL}`],
    ['plain object', { message: `${providerText} ${SIGNED_URL}`, code: 'E_PROVIDER' }],
    ['undefined', undefined],
    ['null', null],
  ];

  for (const [label, reason] of reasons) {
    const { invoke, calls } = recordingInvoke(() => Promise.reject(reason));
    const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal));
    expectBridgeError(outcome, 'failed', [providerText, 'yt-dlp', 'Forbidden', 'E_PROVIDER'], label);
    assert.notStrictEqual((outcome as { reason?: unknown }).reason, reason, `${label}: must not rethrow the raw reason`);
    expectOnlyProbeUrlCalls(calls, [SIGNED_URL], label);
  }
});

probeTest('maps a synchronous invoke throw to failed instead of throwing', async () => {
  const providerText = 'sync-throw-secret-1190';
  const { invoke, calls } = recordingInvoke(() => {
    throw new Error(`${providerText} ${SIGNED_URL}`);
  });

  const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, new AbortController().signal));

  expectBridgeError(outcome, 'failed', [providerText], 'synchronous throw');
  expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'synchronous throw');
});

// ---------------------------------------------------------------------------
// Abort
// ---------------------------------------------------------------------------

probeTest('rejects an already aborted signal without invoking', async () => {
  const reasonText = 'abort-reason-secret-4471';
  for (const [label, abortReason] of [
    ['default reason', undefined],
    ['reason with URL', new Error(`${reasonText} ${SIGNED_URL}`)],
  ] as const) {
    const { invoke, calls } = recordingInvoke(() => Promise.resolve(fullProbeResult()));
    const controller = new AbortController();
    controller.abort(abortReason);

    const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, controller.signal));

    expectBridgeError(outcome, 'aborted', [reasonText], label);
    assert.strictEqual(calls.length, 0, `${label}: invoke must not be called for an aborted signal`);
  }
});

probeTest('rejects as aborted as soon as the caller aborts, without waiting for invoke', async () => {
  const reasonText = 'late-abort-secret-6620';
  const pending = deferred<unknown>();
  const { invoke, calls } = recordingInvoke(() => pending.promise);
  const controller = new AbortController();

  const outcomeOf = observe(start(createProbeBridge(invoke), SIGNED_URL, controller.signal));
  await flush();

  expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'started');
  assert.strictEqual(outcomeOf().status, 'pending', 'probe must stay pending while invoke is pending');

  controller.abort(new Error(`${reasonText} ${SIGNED_URL}`));
  await flush();

  const aborted = outcomeOf();
  expectBridgeError(aborted, 'aborted', [reasonText], 'aborted while pending');
  // No second command: the adapter neither sends nor claims a Rust-side cancel.
  expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'after abort');

  // A late success is ignored; the outcome does not change.
  pending.resolve(fullProbeResult());
  await flush();
  assert.strictEqual(outcomeOf(), aborted, 'a late invoke result must not change the outcome');
  expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'after late result');
});

probeTest('ignores a late invoke rejection after abort, with no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  nodeProcess.on('unhandledRejection', onUnhandled);
  try {
    const pending = deferred<unknown>();
    const { invoke, calls } = recordingInvoke(() => pending.promise);
    const controller = new AbortController();

    const outcomeOf = observe(start(createProbeBridge(invoke), SIGNED_URL, controller.signal));
    await flush();
    assert.strictEqual(outcomeOf().status, 'pending', 'probe must stay pending while invoke is pending');

    controller.abort();
    await flush();
    const aborted = outcomeOf();
    expectBridgeError(aborted, 'aborted', [], 'aborted while pending');

    pending.reject(new Error(`late provider failure ${SIGNED_URL}`));
    await flush();

    assert.strictEqual(outcomeOf(), aborted, 'a late invoke failure must not change the outcome');
    assert.strictEqual(unhandled.length, 0, 'a late invoke failure must not become an unhandled rejection');
    expectOnlyProbeUrlCalls(calls, [SIGNED_URL], 'after late failure');
  } finally {
    nodeProcess.off('unhandledRejection', onUnhandled);
  }
});

probeTest('keeps concurrent probes independent', async () => {
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  const responses = [first.promise, second.promise];
  const { invoke, calls } = recordingInvoke(() => responses.shift() ?? Promise.reject(new Error('unexpected call')));
  const handler = createProbeBridge(invoke);
  const firstController = new AbortController();
  const secondController = new AbortController();

  const firstOutcome = observe(start(handler, SIGNED_URL, firstController.signal));
  const secondOutcome = observe(start(handler, OTHER_URL, secondController.signal));
  await flush();
  expectOnlyProbeUrlCalls(calls, [SIGNED_URL, OTHER_URL], 'two probes');

  firstController.abort();
  await flush();
  expectBridgeError(firstOutcome(), 'aborted', [], 'first probe');
  assert.strictEqual(secondOutcome().status, 'pending', 'aborting one probe must not affect another');

  second.resolve(fullProbeResult({ totalBytes: null, resumable: false }));
  first.resolve(fullProbeResult());
  await flush();

  assert.deepStrictEqual(
    expectResolved(secondOutcome(), 'second probe'),
    { ...EXPECTED_SUMMARY, totalBytes: null, resumable: false },
  );
  expectBridgeError(firstOutcome(), 'aborted', [], 'first probe after late result');
});

probeTest('leaves no abort listener behind on the caller signal once settled', async () => {
  const responders: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ['resolved', () => Promise.resolve(fullProbeResult())],
    ['invoke failed', () => Promise.reject(new Error('synthetic failure'))],
    ['invalid response', () => Promise.resolve(null)],
  ];

  for (const [label, respond] of responders) {
    const controller = new AbortController();
    const signal = controller.signal;
    const active = new Set<unknown>();
    const instrumented = signal as unknown as {
      addEventListener(type: string, listener: unknown, options?: unknown): void;
      removeEventListener(type: string, listener: unknown, options?: unknown): void;
    };
    const realAdd = instrumented.addEventListener.bind(signal);
    const realRemove = instrumented.removeEventListener.bind(signal);
    instrumented.addEventListener = (type, listener, options) => {
      if (type === 'abort') active.add(listener);
      realAdd(type, listener, options);
    };
    instrumented.removeEventListener = (type, listener, options) => {
      if (type === 'abort') active.delete(listener);
      realRemove(type, listener, options);
    };

    const { invoke } = recordingInvoke(respond);
    const outcome = await settle(start(createProbeBridge(invoke), SIGNED_URL, signal));
    await flush();

    assert.notStrictEqual(outcome.status, 'pending', label);
    if (label === 'resolved') {
      assert.deepStrictEqual(expectResolved(outcome, label), EXPECTED_SUMMARY, label);
    } else {
      expectBridgeError(outcome, label === 'invoke failed' ? 'failed' : 'invalidResponse', [], label);
    }
    assert.strictEqual(active.size, 0, `${label}: abort listener left on the caller's signal`);
    assert.strictEqual(signal.onabort, null, `${label}: onabort must not be taken over`);

    // Aborting after the probe settled is harmless.
    controller.abort();
    await flush();
  }
});
