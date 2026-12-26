/**
 * MVP-UI03 tests for the isolated submit controller (create-submit-model.ts,
 * SPEC 4.2).
 *
 * Run natively with no npm packages (Node type stripping):
 *   node --test src/ui/windows/create-submit-model.test.ts
 *
 * Same loading pattern as create-download-bridge.test.ts: node:test,
 * node:assert and the module under test are loaded through dynamic imports
 * with non-literal specifiers, so the root tsconfig accepts the file while
 * Node resolves the explicit `.ts` path. Types come back through type-only
 * `import('...')` queries, which are erased at runtime.
 *
 * Every create handler here is an in-memory fake and every input is synthetic
 * (`*.example.test`). Each test traps fetch, WebSocket, the Tauri globals and
 * the console, so reaching a network, a Tauri runtime or a log fails it.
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

type SubmitModule = typeof import('./create-submit-model');
type CreateSubmitController = import('./create-submit-model').CreateSubmitController;
type CreateSubmitState = import('./create-submit-model').CreateSubmitState;
type CreateSubmitSettledState = import('./create-submit-model').CreateSubmitSettledState;
type CreateDownloadHandler = import('./create-download-bridge').CreateDownloadHandler;
type CreateDownloadInput = import('./create-download-bridge').CreateDownloadArgs['input'];
type DownloadItemDto = import('./create-download-bridge').CreateDownloadResult;
type DownloadStatus = DownloadItemDto['status'];

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const MODEL_SPECIFIER: string = new URL('./create-submit-model.ts', import.meta.url).href;

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert: StrictAssert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const { createSubmitController, canSubmit } = (await import(MODEL_SPECIFIER)) as SubmitModule;

const nodeProcess = (globalThis as unknown as { process: NodeProcess }).process;

// ---------------------------------------------------------------------------
// Type-level checks (compiled by tsc, never executed)
// ---------------------------------------------------------------------------

function typeChecksOnly(handler: CreateDownloadHandler, input: CreateDownloadInput): void {
  const controller: CreateSubmitController = createSubmitController(handler);
  const settled: Promise<CreateSubmitSettledState> = controller.submit(input);
  void settled;
  const state = controller.getState();
  // There is no completed phase: the submit model can never claim the file is done.
  // @ts-expect-error 'completed' is not a submit phase
  const completed: CreateSubmitState['phase'] = 'completed';
  void completed;
  if (state.phase === 'accepted') {
    // The accepted item is the frozen contract DTO, unchanged.
    const item: DownloadItemDto = state.item;
    void item;
  }
  if (state.phase === 'failed') {
    // @ts-expect-error a failed state carries no raw error
    void state.error;
  }
  // @ts-expect-error submit takes a CreateDownloadInput, not the { input } envelope
  void controller.submit({ input });
}
void typeChecksOnly;

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

const SIGNED_URL =
  'https://downloads.example.test/releases/Synthetic%20Setup.exe' +
  '?X-Amz-Credential=TESTKEY%2F20261224%2Fus-east-1%2Fs3%2Faws4_request' +
  '&X-Amz-Signature=0123456789abcdef0123456789abcdef';
const PAGE_URL = 'https://page.example.test/post/42?session=page-secret-77';
const OTHER_URL = 'http://mirror.example.test:8080/archive.zip?part=2';
const SAVE_DIR = 'C:\\Users\\Synthetic\\Downloads\\Programs';
const PROVIDER_SECRET = 'provider-secret-9931';
const RAW_PROVIDER_ERROR = `engine error: HTTP 403 for ${SIGNED_URL} (${PROVIDER_SECRET})`;

const SECRETS: readonly string[] = [
  'downloads.example.test',
  'page.example.test',
  '0123456789abcdef0123456789abcdef',
  'page-secret-77',
  'synthetic-token-5521',
  'cookie-secret-1',
  PROVIDER_SECRET,
  'engine error',
  'HTTP 403',
];

function syntheticInput(overrides: Partial<CreateDownloadInput> = {}): CreateDownloadInput {
  return {
    url: SIGNED_URL,
    pageUrl: PAGE_URL,
    fileName: 'Synthetic Setup.exe',
    saveDir: SAVE_DIR,
    category: 'programs',
    engineKind: 'multipart',
    startImmediately: true,
    queueId: 'main',
    maxConnections: 8,
    headers: { Authorization: 'Bearer synthetic-token-5521' },
    cookies: [{ name: 'sid', value: 'cookie-secret-1', domain: 'downloads.example.test', path: '/' }],
    ...overrides,
  };
}

function syntheticDto(overrides: Partial<DownloadItemDto> = {}): DownloadItemDto {
  return {
    id: 'dl-synthetic-0001',
    url: SIGNED_URL,
    pageUrl: PAGE_URL,
    fileName: 'Synthetic Setup.exe',
    saveDir: SAVE_DIR,
    category: 'programs',
    engineKind: 'multipart',
    status: 'queued',
    totalBytes: 12_345_678,
    downloadedBytes: 0,
    speedBps: 0,
    etaSeconds: null,
    resumable: true,
    maxConnections: 8,
    queueId: 'main',
    createdAt: 1_798_070_400_000,
    segments: [],
    ...overrides,
  };
}

/** A DTO that claims the file is already done. The submit model must not care. */
function completedLookingDto(): DownloadItemDto {
  return syntheticDto({
    status: 'completed',
    downloadedBytes: 12_345_678,
    completedAt: 1_798_070_460_000,
    expectedChecksum: 'sha256:synthetic',
    computedChecksum: 'sha256:synthetic',
    segments: [{ segmentIndex: 0, startByte: 0, currentByte: 12_345_678, endByte: 12_345_678, state: 'completed' }],
  });
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

interface Deferred {
  readonly promise: Promise<DownloadItemDto>;
  resolve(value: DownloadItemDto): void;
  reject(reason: unknown): void;
}

/**
 * Fake create handler. Each call records its input and returns a fresh
 * deferred that the test settles by hand, so "in flight" is controlled.
 */
function deferredHandler(): {
  readonly handler: CreateDownloadHandler;
  readonly inputs: CreateDownloadInput[];
  readonly pending: Deferred[];
} {
  const inputs: CreateDownloadInput[] = [];
  const pending: Deferred[] = [];
  const handler: CreateDownloadHandler = (input) => {
    inputs.push(input);
    let resolve: (value: DownloadItemDto) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<DownloadItemDto>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    pending.push({ promise, resolve, reject });
    return promise;
  };
  return { handler, inputs, pending };
}

/** Fake create handler answering immediately through `respond`. */
function recordingHandler(respond: (input: CreateDownloadInput, index: number) => Promise<DownloadItemDto>): {
  readonly handler: CreateDownloadHandler;
  readonly inputs: CreateDownloadInput[];
} {
  const inputs: CreateDownloadInput[] = [];
  const handler: CreateDownloadHandler = (input) => {
    inputs.push(input);
    return respond(input, inputs.length - 1);
  };
  return { handler, inputs };
}

/** Drains microtasks and a few macrotask turns (enough for unhandledRejection to fire). */
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Calls submit, failing the test if it throws synchronously. */
function click(controller: CreateSubmitController, input: CreateDownloadInput): Promise<CreateSubmitSettledState> {
  try {
    return controller.submit(input);
  } catch {
    return assert.fail('submit threw synchronously');
  }
}

/** Awaits a submit, failing the test if it rejects (submit must never reject). */
async function settled(promise: Promise<CreateSubmitSettledState>, label: string): Promise<CreateSubmitSettledState> {
  try {
    return await promise;
  } catch {
    return assert.fail(`${label}: submit must never reject`);
  }
}

/** Every string reachable from a state snapshot, for leak checks. */
function stateSurfaces(state: CreateSubmitState): string[] {
  const surfaces: string[] = [];
  for (const key of Object.getOwnPropertyNames(state)) {
    const value = (state as unknown as Record<string, unknown>)[key];
    surfaces.push(key, typeof value === 'string' ? value : String(value));
  }
  return surfaces;
}

function expectFailedWithoutLeak(state: CreateSubmitState, label: string): void {
  assert.strictEqual(state.phase, 'failed', `${label}: expected the failed phase`);
  assert.deepStrictEqual(
    Object.keys(state).sort(),
    ['phase', 'requested'],
    `${label}: a failed state carries only phase and requested`,
  );
  for (const surface of stateSurfaces(state)) {
    for (const secret of SECRETS) {
      assert.strictEqual(surface.includes(secret), false, `${label}: failed state leaks ${JSON.stringify(secret)}`);
    }
  }
}

/** Globals that would mean the controller reaches past the injected handler. */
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

const TRAPPED_CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const;

/**
 * node:test `test` plus traps: listed globals become recording getters,
 * console methods become recorders, an unhandledRejection listener records
 * leaks, and all are restored before asserting that none was touched.
 */
function modelTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    const touched: string[] = [];
    const logged: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
    const consoleObject = (globalThis as unknown as { console: Record<string, unknown> }).console;
    const savedConsole = new Map<string, unknown>();

    for (const key of TRAPPED_GLOBALS) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        get() {
          touched.push(key);
          return undefined;
        },
      });
    }
    for (const method of TRAPPED_CONSOLE_METHODS) {
      savedConsole.set(method, consoleObject[method]);
      consoleObject[method] = (): void => {
        logged.push(method);
      };
    }
    nodeProcess.on('unhandledRejection', onUnhandled);

    try {
      await fn();
      await flush();
    } finally {
      nodeProcess.off('unhandledRejection', onUnhandled);
      for (const method of TRAPPED_CONSOLE_METHODS) {
        consoleObject[method] = savedConsole.get(method);
      }
      for (const key of TRAPPED_GLOBALS) {
        const descriptor = savedGlobals.get(key);
        if (descriptor === undefined) {
          delete (globalThis as unknown as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, descriptor);
        }
      }
    }
    assert.deepStrictEqual(touched, [], 'the controller touched network or Tauri globals');
    assert.deepStrictEqual(logged, [], 'the controller wrote to the console');
    assert.strictEqual(unhandled.length, 0, 'the controller left an unhandled rejection');
  });
}

// ---------------------------------------------------------------------------
// Construction and the first submit
// ---------------------------------------------------------------------------

modelTest('building the controller calls nothing and starts idle', async () => {
  const { handler, inputs } = deferredHandler();
  const controller = createSubmitController(handler);
  const state = controller.getState();

  assert.strictEqual(inputs.length, 0);
  assert.deepStrictEqual(state, { phase: 'idle' });
  assert.strictEqual(Object.isFrozen(state), true, 'snapshots must be frozen');
  assert.strictEqual(canSubmit(state), true);
  assert.strictEqual(controller.getState(), state, 'the snapshot keeps its identity until a transition');
});

modelTest('submit moves to submitting synchronously and calls the handler once with the same input', async () => {
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const input = syntheticInput();
  const before = jsonClone(input);

  const attempt = click(controller, input);
  const submitting = controller.getState();

  assert.deepStrictEqual(submitting, { phase: 'submitting', requested: 'start' });
  assert.strictEqual(Object.isFrozen(submitting), true);
  assert.strictEqual(canSubmit(submitting), false, 'the submit button must be disabled while in flight');
  assert.strictEqual(inputs.length, 1);
  assert.strictEqual(inputs[0], input, 'the input is passed through as the same object');
  assert.strictEqual(Object.isFrozen(input), false, 'the caller input must not be frozen');
  assert.deepStrictEqual(input, before, 'the caller input must not be mutated');
  // Signed links break if re-encoded; the URL must reach the handler untouched.
  assert.strictEqual(inputs[0]!.url, SIGNED_URL);

  const dto = syntheticDto();
  pending[0]!.resolve(dto);
  const result = await settled(attempt, 'first submit');
  assert.strictEqual(result.phase, 'accepted');
  assert.strictEqual(result, controller.getState(), 'submit resolves with the settled snapshot');
});

// ---------------------------------------------------------------------------
// One in-flight submit / duplicate clicks
// ---------------------------------------------------------------------------

modelTest('duplicate clicks while in flight never create a second job', async () => {
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const input = syntheticInput();

  const first = click(controller, input);
  const others = [
    click(controller, input),
    click(controller, input),
    click(controller, syntheticInput({ url: OTHER_URL, startImmediately: false })),
  ];

  assert.strictEqual(inputs.length, 1, 'only the first click may call the handler');
  for (const other of others) {
    assert.strictEqual(other, first, 'duplicate clicks share the in-flight attempt');
  }
  // The ignored click's different input did not change anything.
  assert.deepStrictEqual(controller.getState(), { phase: 'submitting', requested: 'start' });

  pending[0]!.resolve(syntheticDto());
  await settled(first, 'in flight');
  assert.strictEqual(inputs.length, 1);
  assert.strictEqual(pending.length, 1);
});

modelTest('clicks after acceptance return the accepted attempt and create nothing', async () => {
  const dto = syntheticDto();
  const { handler, inputs } = recordingHandler(() => Promise.resolve(dto));
  const controller = createSubmitController(handler);

  const first = click(controller, syntheticInput());
  const accepted = await settled(first, 'first');
  const acceptedSnapshot = controller.getState();

  const late = click(controller, syntheticInput({ url: OTHER_URL }));
  assert.strictEqual(late, first, 'a late click returns the accepted attempt');
  assert.strictEqual(await settled(late, 'late'), accepted);
  assert.strictEqual(controller.getState(), acceptedSnapshot, 'a late click causes no transition');
  assert.strictEqual(canSubmit(acceptedSnapshot), false);
  assert.strictEqual(inputs.length, 1, 'only one job is ever created');
});

modelTest('re-entrant submits from the handler or a listener create nothing extra', async () => {
  let controller: CreateSubmitController | null = null;
  const reentrant: Promise<CreateSubmitSettledState>[] = [];
  const inputs: CreateDownloadInput[] = [];
  const handler: CreateDownloadHandler = (input) => {
    inputs.push(input);
    reentrant.push(controller!.submit(input));
    return Promise.resolve(syntheticDto());
  };
  controller = createSubmitController(handler);
  controller.subscribe(() => {
    reentrant.push(controller!.submit(syntheticInput()));
  });

  const first = click(controller, syntheticInput());
  await settled(first, 'reentrant');

  assert.strictEqual(inputs.length, 1, 're-entrant calls must not reach the handler');
  assert.ok(reentrant.length >= 2, 'both the handler and the listener re-entered');
  for (const promise of reentrant) {
    assert.strictEqual(promise, first);
  }
});

modelTest('a re-entrant startImmediately getter cannot start a second create', async () => {
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const reentrant: Promise<CreateSubmitSettledState>[] = [];
  let reads = 0;
  const input = syntheticInput();
  Object.defineProperty(input, 'startImmediately', {
    configurable: true,
    enumerable: true,
    get() {
      reads += 1;
      reentrant.push(controller.submit(syntheticInput({ url: OTHER_URL, startImmediately: false })));
      return true;
    },
  });

  const first = click(controller, input);

  assert.strictEqual(reads, 1, 'the input is read once');
  assert.strictEqual(reentrant.length, 1);
  assert.strictEqual(reentrant[0], first, 'the getter re-entry shares the reserved attempt');
  assert.strictEqual(inputs.length, 1, 'only one create');
  assert.strictEqual(inputs[0], input);
  assert.deepStrictEqual(controller.getState(), { phase: 'submitting', requested: 'start' });

  pending[0]!.resolve(syntheticDto());
  assert.strictEqual((await settled(first, 'getter reentry')).phase, 'accepted');
  assert.strictEqual(inputs.length, 1);
});

modelTest('a throwing startImmediately getter becomes a sanitized failure, then a retry works', async () => {
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const seen: string[] = [];
  controller.subscribe(() => {
    seen.push(controller.getState().phase);
  });
  const broken = syntheticInput();
  Object.defineProperty(broken, 'startImmediately', {
    configurable: true,
    enumerable: true,
    get(): boolean {
      throw new Error(RAW_PROVIDER_ERROR);
    },
  });

  const result = await settled(click(controller, broken), 'throwing getter');

  expectFailedWithoutLeak(result, 'throwing getter');
  assert.strictEqual(result, controller.getState());
  assert.strictEqual(inputs.length, 0, 'an unreadable input never reaches the handler');
  assert.strictEqual(canSubmit(result), true);

  const corrected = syntheticInput({ url: OTHER_URL, startImmediately: false });
  const retry = click(controller, corrected);
  assert.strictEqual(inputs.length, 1);
  assert.strictEqual(inputs[0], corrected);
  pending[0]!.resolve(syntheticDto());
  const retried = await settled(retry, 'retry after throwing getter');
  assert.strictEqual(retried.phase, 'accepted');
  assert.strictEqual(retried.requested, 'queue');
  assert.deepStrictEqual(seen, ['failed', 'submitting', 'accepted']);
});

// ---------------------------------------------------------------------------
// Failure and retry
// ---------------------------------------------------------------------------

modelTest('a rejected create moves to failed, keeps no error detail, and never rejects submit', async () => {
  const rejections: readonly unknown[] = [
    new Error(RAW_PROVIDER_ERROR),
    RAW_PROVIDER_ERROR,
    { message: RAW_PROVIDER_ERROR, url: SIGNED_URL, status: 403 },
    undefined,
  ];
  for (const reason of rejections) {
    const { handler, inputs } = recordingHandler(() => Promise.reject(reason));
    const controller = createSubmitController(handler);

    const result = await settled(click(controller, syntheticInput()), `reject ${typeof reason}`);

    assert.strictEqual(result, controller.getState());
    expectFailedWithoutLeak(result, `reject ${typeof reason}`);
    assert.strictEqual(Object.isFrozen(result), true);
    assert.strictEqual(canSubmit(result), true, 'a failed create can be retried');
    assert.strictEqual(inputs.length, 1, 'no automatic retry');
  }
});

modelTest('a synchronously throwing handler moves to failed instead of throwing from submit', async () => {
  const inputs: CreateDownloadInput[] = [];
  const handler: CreateDownloadHandler = (input) => {
    inputs.push(input);
    throw new Error(RAW_PROVIDER_ERROR);
  };
  const controller = createSubmitController(handler);

  const result = await settled(click(controller, syntheticInput()), 'sync throw');

  expectFailedWithoutLeak(result, 'sync throw');
  assert.strictEqual(inputs.length, 1);
});

modelTest('a failed create can be retried, and the retry is single-flight too', async () => {
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const input = syntheticInput();

  const first = click(controller, input);
  pending[0]!.reject(new Error(RAW_PROVIDER_ERROR));
  expectFailedWithoutLeak(await settled(first, 'first'), 'first');

  const retry = click(controller, input);
  assert.notStrictEqual(retry, first, 'a retry is a new attempt');
  assert.strictEqual(inputs.length, 2, 'the retry calls the handler again');
  assert.strictEqual(inputs[1], input);
  assert.strictEqual(controller.getState().phase, 'submitting');

  assert.strictEqual(click(controller, input), retry, 'duplicate clicks during a retry share it');
  assert.strictEqual(inputs.length, 2);

  const dto = syntheticDto();
  pending[1]!.resolve(dto);
  const result = await settled(retry, 'retry');
  assert.strictEqual(result.phase, 'accepted');
  assert.strictEqual(result.phase === 'accepted' ? result.item : null, dto);
  assert.strictEqual(inputs.length, 2);
});

modelTest('repeated failures can each be retried until one is accepted', async () => {
  const dto = syntheticDto();
  const { handler, inputs } = recordingHandler((_input, index) =>
    index < 2 ? Promise.reject(new Error(RAW_PROVIDER_ERROR)) : Promise.resolve(dto),
  );
  const controller = createSubmitController(handler);

  expectFailedWithoutLeak(await settled(click(controller, syntheticInput()), '1'), '1');
  expectFailedWithoutLeak(await settled(click(controller, syntheticInput()), '2'), '2');
  const third = await settled(click(controller, syntheticInput()), '3');

  assert.strictEqual(third.phase, 'accepted');
  assert.strictEqual(inputs.length, 3, 'one handler call per user attempt');
  await settled(click(controller, syntheticInput()), 'after accept');
  assert.strictEqual(inputs.length, 3, 'nothing more after acceptance');
});

modelTest('a retry may carry a corrected input, passed through unchanged', async () => {
  const { handler, inputs } = recordingHandler((_input, index) =>
    index === 0 ? Promise.reject(new Error(RAW_PROVIDER_ERROR)) : Promise.resolve(syntheticDto()),
  );
  const controller = createSubmitController(handler);
  const first = syntheticInput();
  const corrected = syntheticInput({ url: OTHER_URL, startImmediately: false });

  await settled(click(controller, first), 'first');
  const result = await settled(click(controller, corrected), 'corrected');

  assert.strictEqual(inputs[0], first);
  assert.strictEqual(inputs[1], corrected);
  assert.strictEqual(result.requested, 'queue');
});

modelTest('accepted create ignores a later callback override', async () => {
  const original = deferredHandler();
  const later = deferredHandler();
  const controller = createSubmitController(original.handler);
  const input = syntheticInput();

  const first = controller.submit(input);
  assert.strictEqual(original.inputs.length, 1);
  const dto = syntheticDto();
  original.pending[0]!.resolve(dto);
  const accepted = await settled(first, 'accepted');
  assert.strictEqual(accepted.phase, 'accepted');
  const acceptedSnapshot = controller.getState();

  const lateClick = controller.submit(syntheticInput({ url: OTHER_URL }), later.handler);

  assert.strictEqual(lateClick, first, 'a late click with an override returns the accepted attempt');
  assert.strictEqual(later.inputs.length, 0, 'the later override is never called');
  assert.strictEqual(original.inputs.length, 1, 'the original handler is not called again');
  assert.strictEqual(await settled(lateClick, 'late override'), accepted);
  assert.strictEqual(controller.getState(), acceptedSnapshot, 'no transition after acceptance');
  assert.strictEqual(accepted.phase === 'accepted' ? accepted.item : null, dto);
  assert.strictEqual(later.inputs.length, 0);
});

modelTest('failed create retry calls the new callback once', async () => {
  const fallback = deferredHandler();
  const oldCallback = deferredHandler();
  const newCallback = deferredHandler();
  const controller = createSubmitController(fallback.handler);
  const input = syntheticInput();

  const first = controller.submit(input, oldCallback.handler);
  assert.strictEqual(oldCallback.inputs.length, 1);
  oldCallback.pending[0]!.reject(new Error(RAW_PROVIDER_ERROR));
  expectFailedWithoutLeak(await settled(first, 'first'), 'first');

  const corrected = syntheticInput({ url: OTHER_URL, startImmediately: false });
  const retry = controller.submit(corrected, newCallback.handler);
  assert.notStrictEqual(retry, first, 'the retry is a new attempt');
  assert.strictEqual(newCallback.inputs.length, 1, 'the new callback is called once');
  assert.strictEqual(newCallback.inputs[0], corrected);
  assert.strictEqual(oldCallback.inputs.length, 1, 'the old callback is not called again');
  assert.strictEqual(fallback.inputs.length, 0, 'the constructor handler is never called');

  // A duplicate click during the retry, even with another override, calls nothing.
  assert.strictEqual(controller.submit(corrected, oldCallback.handler), retry);
  assert.strictEqual(newCallback.inputs.length, 1);
  assert.strictEqual(oldCallback.inputs.length, 1);

  const dto = syntheticDto();
  newCallback.pending[0]!.resolve(dto);
  const result = await settled(retry, 'retry');
  assert.strictEqual(result.phase, 'accepted');
  assert.strictEqual(result.requested, 'queue');
  assert.strictEqual(result.phase === 'accepted' ? result.item : null, dto);
  assert.strictEqual(newCallback.inputs.length, 1);
  assert.strictEqual(oldCallback.inputs.length, 1);
  assert.strictEqual(fallback.inputs.length, 0);
});

// ---------------------------------------------------------------------------
// Accepted (queued/started) is not file completed
// ---------------------------------------------------------------------------

modelTest('requested follows startImmediately: start now vs add to queue', async () => {
  const cases: ReadonlyArray<readonly [boolean, 'start' | 'queue']> = [
    [true, 'start'],
    [false, 'queue'],
  ];
  for (const [startImmediately, requested] of cases) {
    const { handler, pending } = deferredHandler();
    const controller = createSubmitController(handler);

    const attempt = click(controller, syntheticInput({ startImmediately }));
    assert.deepStrictEqual(controller.getState(), { phase: 'submitting', requested });
    pending[0]!.resolve(syntheticDto());
    const result = await settled(attempt, String(startImmediately));

    assert.strictEqual(result.phase, 'accepted');
    assert.strictEqual(result.requested, requested);
  }
});

modelTest('any returned DTO is only "accepted": status and progress are never read', async () => {
  const statuses: readonly DownloadStatus[] = ['awaiting_confirmation', 'queued', 'downloading', 'completed'];
  for (const status of statuses) {
    const target = status === 'completed' ? completedLookingDto() : syntheticDto({ status });
    const before = jsonClone(target);
    const operations: string[] = [];
    const dto = new Proxy(target, {
      get(object, key, receiver) {
        operations.push(`get:${String(key)}`);
        return Reflect.get(object, key, receiver);
      },
      has(object, key) {
        operations.push(`has:${String(key)}`);
        return Reflect.has(object, key);
      },
      ownKeys(object) {
        operations.push('ownKeys');
        return Reflect.ownKeys(object);
      },
      getOwnPropertyDescriptor(object, key) {
        operations.push(`getOwnPropertyDescriptor:${String(key)}`);
        return Reflect.getOwnPropertyDescriptor(object, key);
      },
      set() {
        operations.push('set');
        return false;
      },
      defineProperty() {
        operations.push('defineProperty');
        return false;
      },
      deleteProperty() {
        operations.push('deleteProperty');
        return false;
      },
    });
    const { handler } = recordingHandler(() => Promise.resolve(dto));
    const controller = createSubmitController(handler);

    const result = await settled(click(controller, syntheticInput()), status);
    const seen = [...operations];

    // Only Promise resolution's `then` lookup may touch the record.
    assert.deepStrictEqual(
      seen.filter((operation) => operation !== 'get:then'),
      [],
      `${status}: the controller inspected or changed the DTO`,
    );
    assert.strictEqual(result.phase, 'accepted', `${status}: a returned record is only "accepted"`);
    assert.notStrictEqual(result.phase as string, 'completed');
    assert.strictEqual(result.phase === 'accepted' ? result.item : null, dto, `${status}: same DTO reference`);
    assert.deepStrictEqual(target, before, `${status}: the DTO must not be mutated`);
    assert.strictEqual(Object.isFrozen(target), false, `${status}: the DTO must not be frozen`);
  }
});

modelTest('a completed-looking DTO yields the same accepted shape as a queued one', async () => {
  const queued = syntheticDto();
  const completed = completedLookingDto();

  const queuedController = createSubmitController(recordingHandler(() => Promise.resolve(queued)).handler);
  const completedController = createSubmitController(recordingHandler(() => Promise.resolve(completed)).handler);

  const queuedResult = await settled(click(queuedController, syntheticInput()), 'queued');
  const completedResult = await settled(click(completedController, syntheticInput()), 'completed');

  assert.deepStrictEqual(Object.keys(queuedResult).sort(), ['item', 'phase', 'requested']);
  assert.deepStrictEqual(Object.keys(completedResult).sort(), ['item', 'phase', 'requested']);
  assert.strictEqual(queuedResult.phase, 'accepted');
  assert.strictEqual(completedResult.phase, 'accepted');
  assert.strictEqual(queuedResult.requested, completedResult.requested);
});

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

modelTest('listeners see each transition in order; a throwing listener is ignored', async () => {
  const { handler, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const seen: string[] = [];

  controller.subscribe(() => {
    throw new Error(RAW_PROVIDER_ERROR);
  });
  const unsubscribe = controller.subscribe(() => {
    seen.push(controller.getState().phase);
  });

  const first = click(controller, syntheticInput());
  pending[0]!.reject(new Error(RAW_PROVIDER_ERROR));
  await settled(first, 'first');
  const retry = click(controller, syntheticInput());
  pending[1]!.resolve(syntheticDto());
  await settled(retry, 'retry');

  assert.deepStrictEqual(seen, ['submitting', 'failed', 'submitting', 'accepted']);

  unsubscribe();
  unsubscribe();
  click(controller, syntheticInput());
  await flush();
  assert.strictEqual(seen.length, 4, 'an unsubscribed listener is not called');
});

modelTest('a later listener observes failed before a retry made by an earlier failure listener starts', async () => {
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const corrected = syntheticInput({ url: OTHER_URL, startImmediately: false });
  const retries: Promise<CreateSubmitSettledState>[] = [];
  const laterSeen: CreateSubmitState[] = [];
  const handlerCallsSeenByLater: number[] = [];

  controller.subscribe(() => {
    if (controller.getState().phase === 'failed' && retries.length === 0) {
      retries.push(controller.submit(corrected));
    }
  });
  controller.subscribe(() => {
    laterSeen.push(controller.getState());
    handlerCallsSeenByLater.push(inputs.length);
  });

  const first = click(controller, syntheticInput());
  pending[0]!.reject(new Error(RAW_PROVIDER_ERROR));
  const failed = await settled(first, 'first');
  expectFailedWithoutLeak(failed, 'first');

  assert.strictEqual(retries.length, 1);
  assert.notStrictEqual(retries[0], first);
  assert.deepStrictEqual(
    laterSeen.map((state) => state.phase),
    ['submitting', 'failed', 'submitting'],
    'the later listener must observe the failed transition',
  );
  assert.strictEqual(laterSeen[1], failed, 'it saw the same failed snapshot');
  // `submitting` is emitted just before the handler call; on `failed` the retry must not have called it yet.
  assert.deepStrictEqual(handlerCallsSeenByLater, [0, 1, 1], 'the retry calls the handler only after failed was seen');
  assert.strictEqual(inputs.length, 2);
  assert.strictEqual(inputs[1], corrected);

  pending[1]!.resolve(syntheticDto());
  const retried = await settled(retries[0]!, 'listener retry');
  assert.strictEqual(retried.phase, 'accepted');
  assert.strictEqual(retried.requested, 'queue');
  assert.strictEqual(inputs.length, 2);
});

modelTest('a long chain of listener retries with throwing getters settles every attempt without recursion', async () => {
  const CHAIN = 1_000;
  const { handler, inputs, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const attempts: Promise<CreateSubmitSettledState>[] = [];
  const duplicatesShared: boolean[] = [];
  const seen: CreateSubmitState[] = [];
  const depths: number[] = [];
  let reads = 0;
  let ignoredReads = 0;

  const errorCtor = Error as unknown as { stackTraceLimit: number };
  const stackDepth = (): number => (new Error().stack ?? '').split('\n').length;

  const brokenInput = (): CreateDownloadInput => {
    const input = syntheticInput();
    Object.defineProperty(input, 'startImmediately', {
      configurable: true,
      enumerable: true,
      get(): boolean {
        reads += 1;
        depths.push(stackDepth());
        throw new Error(RAW_PROVIDER_ERROR);
      },
    });
    return input;
  };
  const ignoredInput = (): CreateDownloadInput => {
    const input = syntheticInput();
    Object.defineProperty(input, 'startImmediately', {
      configurable: true,
      enumerable: true,
      get(): boolean {
        ignoredReads += 1;
        return true;
      },
    });
    return input;
  };

  /** Settlement order; every `then` is attached as soon as its attempt exists, before it settles. */
  const order: number[] = [];
  const track = (attempt: Promise<CreateSubmitSettledState>, index: number): void => {
    void attempt.then(() => {
      order.push(index);
    });
  };

  controller.subscribe(() => {
    const state = controller.getState();
    seen.push(state);
    if (state.phase === 'failed' && attempts.length < CHAIN) {
      const retry = controller.submit(brokenInput());
      attempts.push(retry);
      track(retry, attempts.length);
      // A duplicate click in the same listener shares the reserved retry and is not read.
      duplicatesShared.push(controller.submit(ignoredInput()) === retry);
    }
  });

  // The first attempt reaches the handler; its rejection starts the chain of
  // listener retries, each of whose input getter throws.
  const first = click(controller, syntheticInput());
  track(first, 0);
  assert.strictEqual(inputs.length, 1);
  assert.deepStrictEqual(seen.map((state) => state.phase), ['submitting']);

  // Full stack traces only while the chain runs, so depth is measured exactly.
  const savedLimit = errorCtor.stackTraceLimit;
  errorCtor.stackTraceLimit = Infinity;
  let firstResult: CreateSubmitSettledState | null = null;
  try {
    pending[0]!.reject(new Error(RAW_PROVIDER_ERROR));
    firstResult = await settled(first, 'chain 0');
  } finally {
    errorCtor.stackTraceLimit = savedLimit;
  }

  // The whole chain ran synchronously in the rejection's continuation.
  assert.strictEqual(attempts.length, CHAIN, 'every listener retry was made');
  assert.strictEqual(reads, CHAIN, 'each retry read its input exactly once');
  assert.strictEqual(ignoredReads, 0, 'ignored duplicate clicks are never read');
  assert.ok(
    duplicatesShared.length === CHAIN && duplicatesShared.every((shared) => shared),
    'duplicates share the reserved retry',
  );
  assert.strictEqual(inputs.length, 1, 'an unreadable input never reaches the handler');
  const failures = seen.slice(1);
  assert.strictEqual(failures.length, CHAIN + 1);
  assert.ok(
    failures.every((state) => state.phase === 'failed'),
    'after the first submitting, each attempt went straight to failed',
  );
  assert.strictEqual(new Set(failures).size, CHAIN + 1, 'each failure is its own snapshot');
  assert.strictEqual(new Set([first, ...attempts]).size, CHAIN + 1, 'each retry is its own attempt');
  assert.strictEqual(controller.getState(), failures[CHAIN]);

  // No recursion: every retry read its input at the same stack depth.
  assert.strictEqual(depths.length, CHAIN);
  assert.ok(
    depths.every((depth) => depth === depths[0]),
    `listener retries must not grow the stack (depths ${Math.min(...depths)}..${Math.max(...depths)})`,
  );

  // Every attempt settles with its own sanitized failed snapshot, in attempt order.
  const all = [first, ...attempts];
  assert.strictEqual(firstResult, failures[0]);
  for (let index = 0; index < all.length; index += 1) {
    const result = await settled(all[index]!, `chain ${index}`);
    assert.strictEqual(result, failures[index], `attempt ${index} resolves with its own failed snapshot`);
    expectFailedWithoutLeak(result, `chain ${index}`);
    assert.strictEqual(result.requested, index === 0 ? 'start' : 'queue');
  }
  assert.deepStrictEqual(
    order,
    all.map((_attempt, index) => index),
    'attempts settle in order',
  );

  // The controller is still usable: a readable retry reaches the handler once and is only accepted.
  assert.strictEqual(canSubmit(controller.getState()), true);
  const recovered = syntheticInput({ startImmediately: false });
  const retry = click(controller, recovered);
  assert.strictEqual(inputs.length, 2);
  assert.strictEqual(inputs[1], recovered);
  assert.deepStrictEqual(controller.getState(), { phase: 'submitting', requested: 'queue' });
  pending[1]!.resolve(syntheticDto());
  const accepted = await settled(retry, 'recovered');
  assert.strictEqual(accepted.phase, 'accepted');
  assert.strictEqual(accepted.requested, 'queue');
  assert.strictEqual(inputs.length, 2);
});

modelTest('snapshots keep identity between transitions and change on each one', async () => {
  const { handler, pending } = deferredHandler();
  const controller = createSubmitController(handler);
  const snapshots: CreateSubmitState[] = [controller.getState()];

  const attempt = click(controller, syntheticInput());
  snapshots.push(controller.getState());
  assert.strictEqual(controller.getState(), snapshots[1]);
  click(controller, syntheticInput());
  assert.strictEqual(controller.getState(), snapshots[1], 'an ignored click must not produce a new snapshot');

  pending[0]!.resolve(syntheticDto());
  await settled(attempt, 'attempt');
  snapshots.push(controller.getState());

  assert.strictEqual(new Set(snapshots).size, 3);
  for (const snapshot of snapshots) {
    assert.strictEqual(Object.isFrozen(snapshot), true);
  }
});
