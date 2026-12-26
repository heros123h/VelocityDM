/**
 * MVP-UI01 tests for the offline create adapter (create-download-bridge.ts,
 * SPEC 4.2).
 *
 * Run natively with no npm packages (Node type stripping):
 *   node --test src/ui/windows/create-download-bridge.test.ts
 *
 * Same loading pattern as probe-bridge.test.ts: node:test, node:assert and the
 * module under test are loaded through dynamic imports with non-literal
 * specifiers, so the root tsconfig accepts the file while Node resolves the
 * explicit `.ts` path. Types come back through type-only `import('...')`
 * queries, which are erased at runtime.
 *
 * Every `invoke` here is an in-memory fake and every input is synthetic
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

type BridgeModule = typeof import('./create-download-bridge');
type CreateDownloadInvoke = import('./create-download-bridge').CreateDownloadInvoke;
type CreateDownloadHandler = import('./create-download-bridge').CreateDownloadHandler;
type CreateDownloadInput = import('./create-download-bridge').CreateDownloadArgs['input'];
type DownloadItemDto = import('./create-download-bridge').CreateDownloadResult;
type DownloadStatus = DownloadItemDto['status'];

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const BRIDGE_SPECIFIER: string = new URL('./create-download-bridge.ts', import.meta.url).href;

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert: StrictAssert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const { createCreateDownloadBridge, CreateDownloadBridgeError, CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE } = (await import(
  BRIDGE_SPECIFIER
)) as BridgeModule;

const nodeProcess = (globalThis as unknown as { process: NodeProcess }).process;

// ---------------------------------------------------------------------------
// Type-level checks (compiled by tsc, never executed)
// ---------------------------------------------------------------------------

function typeChecksOnly(invoke: CreateDownloadInvoke, input: CreateDownloadInput): void {
  // The handler takes a CreateDownloadInput and preserves the DownloadItemDto result type.
  const handler: (input: CreateDownloadInput) => Promise<DownloadItemDto> = createCreateDownloadBridge(invoke);
  void handler;
  // @ts-expect-error the injected callback is create-only: probe_url is not accepted
  void invoke('probe_url', { req: { url: input.url } });
  // @ts-expect-error the envelope is exactly { input }, not the bare input
  void invoke('create_download', input);
}
void typeChecksOnly;

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

const SIGNED_URL =
  'https://downloads.example.test/releases/Synthetic%20Setup.exe' +
  '?X-Amz-Credential=TESTKEY%2F20261224%2Fus-east-1%2Fs3%2Faws4_request' +
  '&X-Amz-Signature=0123456789abcdef0123456789abcdef' +
  '&token=ab+cd%3D%3D';
const PAGE_URL = 'https://page.example.test/post/42?session=page-secret-77';
const OTHER_URL = 'http://mirror.example.test:8080/archive.zip?part=2&b=1&a=';
const SAVE_DIR = 'C:\\Users\\Synthetic\\Downloads\\Programs';
const PROVIDER_SECRET = 'provider-secret-9931';
const RAW_PROVIDER_ERROR = `engine error: HTTP 403 for ${SIGNED_URL} (${PROVIDER_SECRET})`;

const SECRETS: readonly string[] = [
  SIGNED_URL,
  PAGE_URL,
  OTHER_URL,
  'downloads.example.test',
  'page.example.test',
  'mirror.example.test',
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

/** A DTO that claims the file is already done. The adapter must not care. */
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

interface InvokeCall {
  readonly command: string;
  readonly args: unknown;
}

/** Fake `invoke` that records every call and answers through `respond`. */
function recordingInvoke(respond: (call: InvokeCall) => unknown): {
  readonly invoke: CreateDownloadInvoke;
  readonly calls: InvokeCall[];
} {
  const calls: InvokeCall[] = [];
  const invoke: CreateDownloadInvoke = (command, args) => {
    const call: InvokeCall = { command, args };
    calls.push(call);
    return respond(call) as Promise<DownloadItemDto>;
  };
  return { invoke, calls };
}

type Outcome =
  | { readonly status: 'resolved'; readonly value: unknown }
  | { readonly status: 'rejected'; readonly reason: unknown };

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
function start(handler: CreateDownloadHandler, input: CreateDownloadInput): Promise<DownloadItemDto> {
  try {
    return handler(input);
  } catch {
    return assert.fail('the create handler threw synchronously instead of returning a rejected promise');
  }
}

function describeValue(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return typeof value;
}

function expectResolved(outcome: Outcome, label: string): unknown {
  if (outcome.status !== 'resolved') {
    return assert.fail(`${label}: expected the create to resolve, got ${describeValue(outcome.reason)}`);
  }
  return outcome.value;
}

/**
 * Asserts the fixed CreateDownloadBridgeError, whose message is the fixed copy
 * and which carries none of the secrets anywhere (message, name, stack, own
 * properties) and no `cause`.
 */
function expectFixedError(outcome: Outcome, label: string): void {
  if (outcome.status !== 'rejected') {
    assert.fail(`${label}: expected the fixed rejection, got a resolved value`);
  }
  const reason = outcome.reason;
  assert.ok(
    reason instanceof CreateDownloadBridgeError,
    `${label}: expected a CreateDownloadBridgeError, got ${describeValue(reason)}`,
  );
  assert.strictEqual(reason.code, 'failed', `${label}: wrong error code`);
  assert.strictEqual(reason.message, CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE, `${label}: message is not the fixed copy`);
  assert.strictEqual(reason.name, 'CreateDownloadBridgeError', `${label}: wrong error name`);
  assert.strictEqual('cause' in reason, false, `${label}: error must not carry a cause`);

  const surfaces: string[] = [reason.message, reason.name, String(reason), String(reason.stack ?? '')];
  for (const key of Object.getOwnPropertyNames(reason)) {
    surfaces.push(String((reason as unknown as Record<string, unknown>)[key]));
  }
  for (const secret of SECRETS) {
    for (const surface of surfaces) {
      assert.strictEqual(surface.includes(secret), false, `${label}: error leaks ${JSON.stringify(secret)}`);
    }
  }
}

/** Asserts exactly one `('create_download', { input })` call with the caller's input object. */
function expectSingleCreateCall(calls: readonly InvokeCall[], input: CreateDownloadInput, label: string): void {
  assert.strictEqual(calls.length, 1, `${label}: invoke must be called exactly once`);
  const call = calls[0]!;
  assert.strictEqual(call.command, 'create_download', `${label}: wrong command`);
  assert.deepStrictEqual(call.args, { input }, `${label}: wrong envelope`);
  const args = call.args as Record<string, unknown>;
  assert.deepStrictEqual(Object.keys(args), ['input'], `${label}: envelope must contain only input`);
  assert.strictEqual(args.input, input, `${label}: input must be passed through as the same object`);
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

const TRAPPED_CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const;

/**
 * node:test `test` plus traps: every listed global is replaced with a getter
 * that records the access, every console method with a recorder, and all are
 * restored before asserting that none was touched.
 */
function bridgeTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    const touched: string[] = [];
    const logged: string[] = [];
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

    try {
      await fn();
      await flush();
    } finally {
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
    assert.deepStrictEqual(touched, [], 'the adapter touched network or Tauri globals');
    assert.deepStrictEqual(logged, [], 'the adapter wrote to the console');
  });
}

// ---------------------------------------------------------------------------
// The command and envelope
// ---------------------------------------------------------------------------

bridgeTest('building the handler sends nothing', async () => {
  const { invoke, calls } = recordingInvoke(() => Promise.resolve(syntheticDto()));
  createCreateDownloadBridge(invoke);
  assert.strictEqual(calls.length, 0);
});

bridgeTest('sends exactly create_download with a frozen { input } envelope, once', async () => {
  const { invoke, calls } = recordingInvoke(() => Promise.resolve(syntheticDto()));
  const handler: CreateDownloadHandler = createCreateDownloadBridge(invoke);
  const input = syntheticInput();
  const before = jsonClone(input);

  expectResolved(await settle(start(handler, input)), 'valid create');

  expectSingleCreateCall(calls, input, 'valid create');
  const args = calls[0]!.args as Record<string, unknown>;
  assert.strictEqual(Object.isFrozen(args), true, 'the envelope must be frozen');
  // The caller's input is passed by reference, untouched: not frozen, not rewritten.
  assert.strictEqual(Object.isFrozen(input), false, 'the caller input must not be frozen');
  assert.strictEqual(Object.isFrozen(input.headers), false, 'nested input must not be frozen');
  assert.deepStrictEqual(input, before, 'the caller input must not be mutated');
  // Signed links break if re-encoded; the URL must reach invoke untouched.
  assert.strictEqual((args.input as CreateDownloadInput).url, SIGNED_URL);
});

bridgeTest('sends one call per create, in order, with each input unchanged', async () => {
  const { invoke, calls } = recordingInvoke(() => Promise.resolve(syntheticDto()));
  const handler = createCreateDownloadBridge(invoke);
  const first = syntheticInput();
  const second = syntheticInput({ url: OTHER_URL, startImmediately: false, queueId: 'later' });

  expectResolved(await settle(start(handler, first)), 'first');
  expectResolved(await settle(start(handler, second)), 'second');

  assert.deepStrictEqual(
    calls.map((call) => call.command),
    ['create_download', 'create_download'],
  );
  assert.strictEqual((calls[0]!.args as { input: unknown }).input, first);
  assert.strictEqual((calls[1]!.args as { input: unknown }).input, second);
  assert.deepStrictEqual(Object.keys(calls[1]!.args as object), ['input']);
});

// ---------------------------------------------------------------------------
// The result
// ---------------------------------------------------------------------------

bridgeTest('resolves with the returned DTO itself: same reference, unchanged, not frozen', async () => {
  const dto = syntheticDto();
  const before = jsonClone(dto);
  const keysBefore = Object.keys(dto);
  const { invoke } = recordingInvoke(() => Promise.resolve(dto));
  const handler = createCreateDownloadBridge(invoke);

  const value = expectResolved(await settle(start(handler, syntheticInput())), 'dto');

  assert.strictEqual(value, dto, 'the typed result must be preserved as the same object');
  assert.deepStrictEqual(Object.keys(dto), keysBefore, 'no fields may be added or removed');
  assert.deepStrictEqual(dto, before, 'the DTO must not be mutated');
  assert.strictEqual(Object.isFrozen(dto), false, 'the adapter must not freeze the DTO');
});

bridgeTest('never treats a returned DTO as file complete: status and progress are never read', async () => {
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
    const { invoke } = recordingInvoke(() => Promise.resolve(dto));
    const handler = createCreateDownloadBridge(invoke);

    const outcome = await settle(start(handler, syntheticInput()));
    const seen = [...operations];

    // Only Promise resolution's `then` lookup may touch the record. No status,
    // progress, checksum or completedAt read, and nothing written.
    assert.deepStrictEqual(
      seen.filter((operation) => operation !== 'get:then'),
      [],
      `${status}: the adapter inspected or changed the DTO`,
    );
    assert.strictEqual(expectResolved(outcome, status), dto, `${status}: must resolve with the same DTO`);
    assert.deepStrictEqual(target, before, `${status}: the DTO must not be mutated`);
  }
});

bridgeTest('a completed-looking DTO resolves exactly like a queued one: no completion is synthesized', async () => {
  const queued = syntheticDto();
  const completed = completedLookingDto();
  const queuedKeys = Object.keys(queued);
  const completedKeys = Object.keys(completed);
  let next: DownloadItemDto = queued;
  const { invoke, calls } = recordingInvoke(() => Promise.resolve(next));
  const handler = createCreateDownloadBridge(invoke);

  const queuedValue = expectResolved(await settle(start(handler, syntheticInput())), 'queued');
  next = completed;
  const completedValue = expectResolved(await settle(start(handler, syntheticInput())), 'completed');

  assert.strictEqual(queuedValue, queued);
  assert.strictEqual(completedValue, completed);
  assert.deepStrictEqual(Object.keys(queued), queuedKeys);
  assert.deepStrictEqual(Object.keys(completed), completedKeys);
  // Exactly one command per create; a "completed" DTO triggers nothing further.
  assert.deepStrictEqual(
    calls.map((call) => call.command),
    ['create_download', 'create_download'],
  );
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

interface FailureCase {
  readonly label: string;
  readonly respond: () => unknown;
}

function throwingThenGetterObject(): object {
  const value = { ...syntheticDto() };
  Object.defineProperty(value, 'then', {
    get() {
      throw new Error(RAW_PROVIDER_ERROR);
    },
  });
  return value;
}

const FAILURE_CASES: readonly FailureCase[] = [
  {
    label: 'synchronous throw (Error)',
    respond: () => {
      throw new Error(RAW_PROVIDER_ERROR);
    },
  },
  {
    label: 'synchronous throw (string)',
    respond: () => {
      throw RAW_PROVIDER_ERROR;
    },
  },
  { label: 'rejection (Error)', respond: () => Promise.reject(new Error(RAW_PROVIDER_ERROR)) },
  {
    label: 'rejection (provider object)',
    respond: () => Promise.reject({ message: RAW_PROVIDER_ERROR, url: SIGNED_URL, status: 403 }),
  },
  { label: 'rejection (string)', respond: () => Promise.reject(RAW_PROVIDER_ERROR) },
  { label: 'rejection (undefined)', respond: () => Promise.reject(undefined) },
  {
    label: 'thenable whose then throws',
    respond: () => ({
      then() {
        throw new Error(RAW_PROVIDER_ERROR);
      },
    }),
  },
  {
    label: 'thenable that rejects',
    respond: () => ({
      then(_onFulfilled: unknown, onRejected: (reason: unknown) => void) {
        onRejected(new Error(RAW_PROVIDER_ERROR));
      },
    }),
  },
  {
    label: 'rejected native Promise with a throwing own then',
    respond: () => {
      const promise = Promise.reject(new Error(RAW_PROVIDER_ERROR));
      Object.defineProperty(promise, 'then', {
        value() {
          throw new Error(RAW_PROVIDER_ERROR);
        },
      });
      return promise;
    },
  },
  {
    label: 'native Promise with a throwing constructor getter',
    respond: () => {
      const promise = Promise.resolve(syntheticDto());
      Object.defineProperty(promise, 'constructor', {
        get() {
          throw new Error(RAW_PROVIDER_ERROR);
        },
      });
      return promise;
    },
  },
  {
    label: 'result is a thenable that rejects',
    respond: () => ({
      then(onFulfilled: (value: unknown) => void) {
        onFulfilled({
          ...syntheticDto(),
          then(_ok: unknown, onRejected: (reason: unknown) => void) {
            onRejected(new Error(RAW_PROVIDER_ERROR));
          },
        });
      },
    }),
  },
  {
    label: 'result has a throwing then getter',
    respond: () => ({
      then(onFulfilled: (value: unknown) => void) {
        onFulfilled(throwingThenGetterObject());
      },
    }),
  },
];

bridgeTest('every invocation failure rejects with the fixed sanitized error, after exactly one call', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  nodeProcess.on('unhandledRejection', onUnhandled);
  try {
    for (const failure of FAILURE_CASES) {
      const { invoke, calls } = recordingInvoke(failure.respond);
      const handler = createCreateDownloadBridge(invoke);
      const input = syntheticInput();

      const outcome = await settle(start(handler, input));

      expectFixedError(outcome, failure.label);
      // Exactly one attempt: no retry, no fallback command.
      expectSingleCreateCall(calls, input, failure.label);
    }
    await flush();
  } finally {
    nodeProcess.off('unhandledRejection', onUnhandled);
  }
  assert.strictEqual(unhandled.length, 0, 'a failed create must not leave an unhandled rejection');
});

bridgeTest('the fixed error copy is exact and contains no URL or provider text', async () => {
  assert.strictEqual(CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE, 'Could not add the download.');
  const error = new CreateDownloadBridgeError();
  assert.strictEqual(error.message, CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE);
  assert.strictEqual(error.code, 'failed');
  assert.ok(error instanceof Error);
});

bridgeTest('a failure does not affect the next create', async () => {
  let shouldFail = true;
  const dto = syntheticDto();
  const { invoke, calls } = recordingInvoke(() =>
    shouldFail ? Promise.reject(new Error(RAW_PROVIDER_ERROR)) : Promise.resolve(dto),
  );
  const handler = createCreateDownloadBridge(invoke);

  expectFixedError(await settle(start(handler, syntheticInput())), 'first (fails)');
  shouldFail = false;
  const value = expectResolved(await settle(start(handler, syntheticInput())), 'second (succeeds)');

  assert.strictEqual(value, dto);
  assert.strictEqual(calls.length, 2, 'one call per create, no retry of the failed one');
});
