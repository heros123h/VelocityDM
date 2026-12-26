import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAltBypassTracker,
  createDownloadInterceptor,
  type ActiveTabLookupLike,
  type DownloadItemLike,
  type DownloadsApiLike,
  type LocalStorageReadLike,
} from '../utils/download-interceptor.ts';
import {
  createNativeMessagingClient,
  isValidUuid,
  NATIVE_HOST_NAME,
  type NativeMessageRequest,
  type NativePortLike,
  type NativeRuntimeLike,
} from '../utils/native-messaging.ts';
import type {
  BrowserCookieLike,
  BrowserCookieStoreLike,
  CookiesApiLike,
  PermissionsApiLike,
} from '../utils/scoped-cookies.ts';
import { OPT_IN_STORAGE_KEY } from '../utils/settings.ts';

class MockPort implements NativePortLike {
  private readonly msgListeners = new Set<(m: unknown) => void>();
  private readonly discListeners = new Set<(a: unknown) => void>();
  disconnected = false;
  readonly onPost: (msg: unknown, port: MockPort) => void;

  constructor(onPost: (msg: unknown, port: MockPort) => void) {
    this.onPost = onPost;
  }

  readonly onMessage = {
    addListener: (cb: (m: unknown) => void) => this.msgListeners.add(cb),
    removeListener: (cb: (m: unknown) => void) => this.msgListeners.delete(cb),
  };

  readonly onDisconnect = {
    addListener: (cb: (a: unknown) => void) => this.discListeners.add(cb),
    removeListener: (cb: (a: unknown) => void) => this.discListeners.delete(cb),
  };

  postMessage(message: unknown): void {
    this.onPost(message, this);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  emitMessage(message: unknown): void {
    for (const cb of [...this.msgListeners]) {
      cb(message);
    }
  }

  emitDisconnect(): void {
    for (const cb of [...this.discListeners]) {
      cb(undefined);
    }
  }
}

function createHarness(options: {
  optIn: unknown;
  onNativePost?: (req: NativeMessageRequest, port: MockPort) => void;
  timeoutMs?: number;
  liveStates?: Map<number, string>;
  getActiveTab?: () => Promise<ActiveTabLookupLike | null>;
  cookieStores?: readonly BrowserCookieStoreLike[] | null;
  cookiesByStore?: Readonly<Record<string, readonly BrowserCookieLike[]>>;
  allowedOrigins?: readonly string[];
}) {
  let now = 10_000;
  const cancelled: number[] = [];
  const erased: number[] = [];
  const cookieCalls: Array<{ url: string; storeId?: string }> = [];
  const nativeRequests: NativeMessageRequest[] = [];
  const nativeHosts: string[] = [];
  const liveStates = options.liveStates ?? new Map<number, string>([[1, 'in_progress']]);

  const storage: LocalStorageReadLike = {
    async get() {
      return { [OPT_IN_STORAGE_KEY]: options.optIn };
    },
  };

  const downloadsApi: DownloadsApiLike = {
    async cancel(id) {
      cancelled.push(id);
      liveStates.set(id, 'interrupted');
    },
    async erase(query) {
      erased.push(query.id);
    },
    async search(query) {
      const state = liveStates.get(query.id);
      return state !== undefined
        ? [{ id: query.id, url: 'https://fixture.invalid/archive.zip', state }]
        : [];
    },
  };

  const defaultStores: readonly BrowserCookieStoreLike[] = [
    { id: '0', tabIds: [7] },
    { id: '1', tabIds: [8] },
  ];

  const cookiesApi: CookiesApiLike = {
    ...(options.cookieStores !== null
      ? {
          async getAllCookieStores() {
            return options.cookieStores ?? defaultStores;
          },
        }
      : {}),
    async getAll(details) {
      cookieCalls.push(details);
      const storeKey = details.storeId ?? '0';
      if (options.cookiesByStore && options.cookiesByStore[storeKey]) {
        return options.cookiesByStore[storeKey]!;
      }
      return [
        {
          name: 'syn_dl',
          value: 'tok',
          domain: 'fixture.invalid',
          path: '/',
          storeId: storeKey,
        },
      ];
    },
  };

  const allowedSet = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
  const permissionsApi: PermissionsApiLike = {
    async contains(query) {
      if (!allowedSet) {
        return true;
      }
      return (query.origins ?? []).every((origin) => allowedSet.has(origin));
    },
  };

  const runtime: NativeRuntimeLike = {
    connectNative(host) {
      nativeHosts.push(host);
      return new MockPort((msg, port) => {
        const req = msg as NativeMessageRequest;
        nativeRequests.push(req);
        if (options.onNativePost) {
          options.onNativePost(req, port);
        } else {
          queueMicrotask(() => {
            port.emitMessage({
              requestId: req.requestId,
              ok: true,
              accepted: true,
              appVersion: '1.0.0',
            });
          });
        }
      });
    },
  };

  const altBypass = createAltBypassTracker(() => now);
  const nativeClient = createNativeMessagingClient(runtime, {
    timeoutMs: options.timeoutMs ?? 200,
  });

  const interceptor = createDownloadInterceptor({
    storage,
    downloadsApi,
    cookiesApi,
    permissionsApi,
    nativeClient,
    altBypass,
    ...(options.getActiveTab ? { getActiveTab: options.getActiveTab } : {}),
    getUserAgent: () => 'SyntheticBrowser/1.0',
    nowFn: () => now,
  });

  return {
    interceptor,
    altBypass,
    cancelled,
    erased,
    cookieCalls,
    nativeRequests,
    nativeHosts,
    liveStates,
    advanceTime(ms: number) {
      now += ms;
    },
  };
}

test('keeps browser download without touching cookies or native host when opt-in is off or non-true', async () => {
  for (const optInValue of [false, undefined, 'true', 1]) {
    const h = createHarness({ optIn: optInValue });
    const res = await h.interceptor.handleDownloadCreated({
      id: 1,
      url: 'https://fixture.invalid/archive.zip',
      filename: 'archive.zip',
      state: 'in_progress',
      tabId: 7,
    });

    assert.equal(res.decision, 'keep-browser');
    assert.equal(res.reason, 'opt_in_disabled');
    assert.equal(h.cookieCalls.length, 0);
    assert.equal(h.nativeRequests.length, 0);
    assert.deepEqual(h.cancelled, []);
    assert.deepEqual(h.erased, []);
  }
});

test('Alt bypass keeps browser download while held and within release grace window', async () => {
  const h = createHarness({ optIn: true });
  h.altBypass.recordState(7, { altHeld: true });

  const heldResult = await h.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
  });
  assert.equal(heldResult.decision, 'keep-browser');
  assert.equal(heldResult.reason, 'alt_bypass');
  assert.equal(h.nativeRequests.length, 0);

  // Release Alt and click within grace window (500ms < 1500ms)
  h.altBypass.recordState(7, { altHeld: false });
  h.advanceTime(500);
  h.liveStates.set(2, 'in_progress');
  const graceResult = await h.interceptor.handleDownloadCreated({
    id: 2,
    url: 'https://fixture.invalid/archive2.zip',
    filename: 'archive2.zip',
    state: 'in_progress',
    tabId: 7,
  });
  assert.equal(graceResult.decision, 'keep-browser');
  assert.equal(graceResult.reason, 'alt_bypass');
  assert.equal(h.nativeRequests.length, 0);

  // After grace window expires, normal download intercepts cleanly
  h.advanceTime(2_000);
  h.liveStates.set(3, 'in_progress');
  const normalResult = await h.interceptor.handleDownloadCreated({
    id: 3,
    url: 'https://fixture.invalid/archive3.zip',
    filename: 'archive3.zip',
    state: 'in_progress',
    tabId: 7,
  });
  assert.equal(normalResult.decision, 'handoff-accepted');
  assert.deepEqual(h.cancelled, [3]);
  assert.deepEqual(h.erased, [3]);
});

test('cancels and erases ONLY matching live download after positive correlated desktop acceptance', async () => {
  const h = createHarness({ optIn: true });
  const result = await h.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/releases/build.zip',
    referrer: 'https://fixture.invalid/releases#section',
    filename: 'build.zip',
    mime: 'application/zip',
    fileSize: 102400,
    state: 'in_progress',
    tabId: 7,
    incognito: false,
  });

  assert.equal(result.decision, 'handoff-accepted');
  assert.equal(result.appVersion, '1.0.0');
  assert.deepEqual(h.nativeHosts, [NATIVE_HOST_NAME]);
  assert.equal(h.nativeRequests.length, 1);
  assert.equal(isValidUuid(h.nativeRequests[0]!.requestId), true);
  assert.equal(h.nativeRequests[0]!.type, 'INTERCEPT_DOWNLOAD');
  assert.equal(
    h.nativeRequests[0]!.payload.headers?.Referer,
    'https://fixture.invalid/releases',
  );
  assert.deepEqual(h.nativeRequests[0]!.payload.cookies, [
    {
      name: 'syn_dl',
      value: 'tok',
      domain: 'fixture.invalid',
      path: '/',
    },
  ]);
  assert.deepEqual(h.cancelled, [1]);
  assert.deepEqual(h.erased, [1]);
  assert.equal(h.interceptor.getInFlightCount(), 0);
});

test('fails open without cancel/erase on timeout, disconnect, malformed reply, mismatched requestId, or host rejection', async () => {
  const cases: Array<{
    name: string;
    onNativePost: (req: NativeMessageRequest, port: MockPort) => void;
    expectedReason: string;
  }> = [
    {
      name: 'timeout',
      onNativePost: () => {
        // Never respond
      },
      expectedReason: 'timeout',
    },
    {
      name: 'disconnect',
      onNativePost: (_req, port) => {
        queueMicrotask(() => port.emitDisconnect());
      },
      expectedReason: 'disconnected',
    },
    {
      name: 'malformed missing requestId',
      onNativePost: (_req, port) => {
        queueMicrotask(() =>
          port.emitMessage({ ok: true, accepted: true, appVersion: '1.0.0' }),
        );
      },
      expectedReason: 'malformed',
    },
    {
      name: 'mismatched requestId',
      onNativePost: (_req, port) => {
        queueMicrotask(() =>
          port.emitMessage({
            requestId: '99999999-9999-4999-8999-999999999999',
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          }),
        );
      },
      expectedReason: 'mismatched_request_id',
    },
    {
      name: 'desktop rejection',
      onNativePost: (req, port) => {
        queueMicrotask(() =>
          port.emitMessage({
            requestId: req.requestId,
            ok: true,
            accepted: false,
            appVersion: '1.0.0',
          }),
        );
      },
      expectedReason: 'rejected',
    },
  ];

  for (const tc of cases) {
    const h = createHarness({
      optIn: true,
      timeoutMs: 25,
      onNativePost: tc.onNativePost,
    });

    const result = await h.interceptor.handleDownloadCreated({
      id: 1,
      url: 'https://fixture.invalid/archive.zip',
      filename: 'archive.zip',
      state: 'in_progress',
      tabId: 7,
    });

    assert.equal(result.decision, 'keep-browser', tc.name);
    assert.equal(result.reason, tc.expectedReason, tc.name);
    assert.deepEqual(h.cancelled, [], tc.name);
    assert.deepEqual(h.erased, [], tc.name);
  }
});

test('does NOT cancel or erase when download finishes before desktop reply arrives', async () => {
  let pendingReply: (() => void) | undefined;
  const h = createHarness({
    optIn: true,
    onNativePost: (req, port) => {
      pendingReply = () => {
        port.emitMessage({
          requestId: req.requestId,
          ok: true,
          accepted: true,
          appVersion: '1.0.0',
        });
      };
    },
  });

  const promise = h.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/fast.zip',
    filename: 'fast.zip',
    state: 'in_progress',
    tabId: 7,
  });

  // Wait one microtask so request is in flight, then mark download complete!
  await new Promise((r) => setTimeout(r, 5));
  h.liveStates.set(1, 'complete');
  h.interceptor.handleDownloadChanged({
    id: 1,
    state: { previous: 'in_progress', current: 'complete' },
  });

  pendingReply?.();
  const result = await promise;

  assert.equal(result.decision, 'keep-browser');
  assert.equal(result.reason, 'not_live');
  assert.deepEqual(h.cancelled, []);
  assert.deepEqual(h.erased, []);
});

test('supports Chromium onDeterminingFilename fallback and deduplicates already-handled onCreated items', async () => {
  const liveStates = new Map<number, string>([
    [10, 'in_progress'],
    [11, 'in_progress'],
  ]);
  const h = createHarness({ optIn: true, liveStates });

  // Download 10: URL has no suffix onCreated, then Chromium resolves Content-Disposition filename
  const created10 = await h.interceptor.handleDownloadCreated({
    id: 10,
    url: 'https://fixture.invalid/download?id=10',
    state: 'in_progress',
    tabId: 7,
  });
  assert.equal(created10.decision, 'keep-browser');
  assert.equal(created10.reason, 'suffix_not_allowed');

  const determined10 = await h.interceptor.handleDeterminingFilename({
    id: 10,
    url: 'https://fixture.invalid/download?id=10',
    filename: 'resolved-archive.zip',
    state: 'in_progress',
    tabId: 7,
  });
  assert.equal(determined10.decision, 'handoff-accepted');
  assert.deepEqual(h.cancelled, [10]);
  assert.deepEqual(h.erased, [10]);

  // Download 11: already handled by onCreated -> onDeterminingFilename must skip
  const item11: DownloadItemLike = {
    id: 11,
    url: 'https://fixture.invalid/direct.iso',
    filename: 'direct.iso',
    state: 'in_progress',
    tabId: 7,
  };
  const created11 = await h.interceptor.handleDownloadCreated(item11);
  const determined11 = await h.interceptor.handleDeterminingFilename(item11);

  assert.equal(created11.decision, 'handoff-accepted');
  assert.equal(determined11.decision, 'keep-browser');
  assert.equal(determined11.reason, 'already_handled');
  assert.deepEqual(h.cancelled, [10, 11]);
});

test('concurrent downloads isolate correlation so only accepted live download is cancelled', async () => {
  const liveStates = new Map<number, string>([
    [20, 'in_progress'],
    [21, 'in_progress'],
  ]);
  const h = createHarness({
    optIn: true,
    liveStates,
    onNativePost: (req, port) => {
      if (req.payload.url?.endsWith('/good.zip')) {
        queueMicrotask(() => {
          port.emitMessage({
            requestId: req.requestId,
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          });
        });
      } else {
        queueMicrotask(() => {
          port.emitMessage({
            requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          });
        });
      }
    },
  });

  const [good, bad] = await Promise.all([
    h.interceptor.handleDownloadCreated({
      id: 20,
      url: 'https://fixture.invalid/good.zip',
      filename: 'good.zip',
      state: 'in_progress',
      tabId: 7,
    }),
    h.interceptor.handleDownloadCreated({
      id: 21,
      url: 'https://fixture.invalid/bad.zip',
      filename: 'bad.zip',
      state: 'in_progress',
      tabId: 7,
    }),
  ]);

  assert.equal(good.decision, 'handoff-accepted');
  assert.equal(bad.decision, 'keep-browser');
  assert.equal(bad.reason, 'mismatched_request_id');
  assert.deepEqual(h.cancelled, [20]);
  assert.deepEqual(h.erased, [20]);
});

test('never copies cookie store or pageUrl from a different active tab in another Firefox container', async () => {
  const cookiesByStore: Record<string, readonly BrowserCookieLike[]> = {
    'firefox-container-1': [
      {
        name: 'syn_c1',
        value: 'container1-token',
        domain: 'fixture.invalid',
        path: '/',
        storeId: 'firefox-container-1',
      },
      {
        name: 'syn_cross_site',
        value: 'must-not-forward',
        domain: 'evil-fixture.invalid',
        path: '/',
        storeId: 'firefox-container-1',
      },
    ],
    'firefox-container-2': [
      {
        name: 'syn_c2',
        value: 'other-container-secret',
        domain: 'fixture.invalid',
        path: '/',
        storeId: 'firefox-container-2',
      },
    ],
  };

  // 1. Known source tab (tab 7) resolves ONLY its own container store via getAllCookieStores,
  //    even when the active tab (tab 8) belongs to another Firefox container.
  const hResolved = createHarness({
    optIn: true,
    cookieStores: [
      { id: 'firefox-default', tabIds: [1] },
      { id: 'firefox-container-1', tabIds: [7] },
      { id: 'firefox-container-2', tabIds: [8] },
    ],
    cookiesByStore,
    getActiveTab: async () => ({
      id: 8,
      incognito: false,
      cookieStoreId: 'firefox-container-2',
      url: 'https://other-container.invalid/private',
    }),
  });

  const resResolved = await hResolved.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
    incognito: false,
  });

  assert.equal(resResolved.decision, 'handoff-accepted');
  assert.deepEqual(hResolved.cookieCalls, [
    { url: 'https://fixture.invalid/archive.zip', storeId: 'firefox-container-1' },
  ]);
  assert.deepEqual(hResolved.nativeRequests[0]!.payload.cookies, [
    {
      name: 'syn_c1',
      value: 'container1-token',
      domain: 'fixture.invalid',
      path: '/',
    },
  ]);
  assert.equal(hResolved.nativeRequests[0]!.payload.pageUrl, undefined);
  assert.equal(hResolved.nativeRequests[0]!.payload.headers?.Referer, undefined);

  // 2. When known source tab (tab 7) cannot be mapped to a store (e.g. closed/absent) and active tab
  //    is in another Firefox container (tab 8), conservatively skip cookie forwarding (never copy tab 8).
  const hUnresolvedTab = createHarness({
    optIn: true,
    cookieStores: [
      { id: 'firefox-default', tabIds: [1] },
      { id: 'firefox-container-2', tabIds: [8] },
    ],
    cookiesByStore,
    getActiveTab: async () => ({
      id: 8,
      incognito: false,
      cookieStoreId: 'firefox-container-2',
      url: 'https://other-container.invalid/private',
    }),
  });

  const resUnresolvedTab = await hUnresolvedTab.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
    incognito: false,
  });

  assert.equal(resUnresolvedTab.decision, 'handoff-accepted');
  assert.equal(hUnresolvedTab.cookieCalls.length, 0);
  assert.equal(hUnresolvedTab.nativeRequests[0]!.payload.cookies, undefined);
  assert.equal(hUnresolvedTab.nativeRequests[0]!.payload.pageUrl, undefined);
  assert.equal(hUnresolvedTab.nativeRequests[0]!.payload.headers?.Referer, undefined);

  // 3. When getAllCookieStores is unavailable and active tab differs, conservatively skip cookies.
  const hNoStoreApi = createHarness({
    optIn: true,
    cookieStores: null,
    cookiesByStore,
    getActiveTab: async () => ({
      id: 8,
      incognito: false,
      cookieStoreId: 'firefox-container-2',
      url: 'https://other-container.invalid/private',
    }),
  });

  const resNoStoreApi = await hNoStoreApi.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
    incognito: false,
  });

  assert.equal(resNoStoreApi.decision, 'handoff-accepted');
  assert.equal(hNoStoreApi.cookieCalls.length, 0);
  assert.equal(hNoStoreApi.nativeRequests[0]!.payload.cookies, undefined);

  // 4. When neither tabId nor cookieStoreId is on the download and multiple Firefox containers exist,
  //    unresolved identity must skip cookie forwarding rather than guessing active tab's container.
  const hAmbiguousContainers = createHarness({
    optIn: true,
    cookieStores: [
      { id: 'firefox-default', tabIds: [1] },
      { id: 'firefox-container-2', tabIds: [8] },
    ],
    cookiesByStore,
    getActiveTab: async () => ({
      id: 8,
      incognito: false,
      cookieStoreId: 'firefox-container-2',
      url: 'https://other-container.invalid/private',
    }),
  });

  const resAmbiguous = await hAmbiguousContainers.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    incognito: false,
  });

  assert.equal(resAmbiguous.decision, 'handoff-accepted');
  assert.equal(hAmbiguousContainers.cookieCalls.length, 0);
  assert.equal(hAmbiguousContainers.nativeRequests[0]!.payload.cookies, undefined);
  assert.equal(hAmbiguousContainers.nativeRequests[0]!.payload.pageUrl, undefined);
});

test('resolves cookie store from exact matching active tab while retaining same-site scope, correlation, and permission boundaries', async () => {
  const cookiesByStore: Record<string, readonly BrowserCookieLike[]> = {
    'firefox-container-1': [
      {
        name: 'syn_exact_tab',
        value: 'verified-c1',
        domain: 'fixture.invalid',
        path: '/',
        storeId: 'firefox-container-1',
      },
      {
        name: 'syn_wrong_domain',
        value: 'blocked-cross-site',
        domain: 'other-site.invalid',
        path: '/',
        storeId: 'firefox-container-1',
      },
      {
        name: 'syn_wrong_store',
        value: 'blocked-wrong-store',
        domain: 'fixture.invalid',
        path: '/',
        storeId: 'firefox-container-2',
      },
    ],
  };

  // 1. Exact matching tabId + matching incognito resolves the tab's container store & pageUrl,
  //    keeps RFC 6265 same-site filtering, and preserves strict UUID correlation.
  const hExact = createHarness({
    optIn: true,
    cookieStores: [
      { id: 'firefox-default', tabIds: [1] },
      { id: 'firefox-container-1', tabIds: [7] },
      { id: 'firefox-container-2', tabIds: [8] },
    ],
    cookiesByStore,
    allowedOrigins: ['https://fixture.invalid/*'],
    getActiveTab: async () => ({
      id: 7,
      incognito: false,
      cookieStoreId: 'firefox-container-1',
      url: 'https://fixture.invalid/downloads#section',
    }),
  });

  const resExact = await hExact.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
    incognito: false,
  });

  assert.equal(resExact.decision, 'handoff-accepted');
  assert.equal(isValidUuid(resExact.requestId), true);
  assert.equal(hExact.nativeRequests[0]!.requestId, resExact.requestId);
  assert.deepEqual(hExact.cookieCalls, [
    { url: 'https://fixture.invalid/archive.zip', storeId: 'firefox-container-1' },
  ]);
  assert.deepEqual(hExact.nativeRequests[0]!.payload.cookies, [
    {
      name: 'syn_exact_tab',
      value: 'verified-c1',
      domain: 'fixture.invalid',
      path: '/',
    },
  ]);
  assert.equal(
    hExact.nativeRequests[0]!.payload.pageUrl,
    'https://fixture.invalid/downloads#section',
  );
  assert.equal(
    hExact.nativeRequests[0]!.payload.headers?.Referer,
    'https://fixture.invalid/downloads',
  );
  assert.deepEqual(hExact.cancelled, [1]);
  assert.deepEqual(hExact.erased, [1]);

  // 2. Exact matching tab still enforces origin permission boundary (no cookies without permission).
  const hDeniedOrigin = createHarness({
    optIn: true,
    cookieStores: [{ id: 'firefox-container-1', tabIds: [7] }],
    cookiesByStore,
    allowedOrigins: ['https://permitted-only.invalid/*'],
    getActiveTab: async () => ({
      id: 7,
      incognito: false,
      cookieStoreId: 'firefox-container-1',
      url: 'https://fixture.invalid/downloads',
    }),
  });

  const resDenied = await hDeniedOrigin.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
    incognito: false,
  });

  assert.equal(resDenied.decision, 'handoff-accepted');
  assert.equal(hDeniedOrigin.cookieCalls.length, 0);
  assert.equal(hDeniedOrigin.nativeRequests[0]!.payload.cookies, undefined);

  // 3. Same tabId with mismatched incognito flag must NOT copy non-private active tab metadata.
  const hIncognitoMismatch = createHarness({
    optIn: true,
    cookieStores: [
      { id: 'firefox-default', tabIds: [1] },
      { id: 'firefox-container-1', tabIds: [7] },
    ],
    cookiesByStore,
    getActiveTab: async () => ({
      id: 7,
      incognito: false,
      cookieStoreId: 'firefox-container-1',
      url: 'https://fixture.invalid/downloads',
    }),
  });

  const resIncognitoMismatch = await hIncognitoMismatch.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    filename: 'archive.zip',
    state: 'in_progress',
    tabId: 7,
    incognito: true,
  });

  assert.equal(resIncognitoMismatch.decision, 'handoff-accepted');
  assert.equal(hIncognitoMismatch.cookieCalls.length, 0);
  assert.equal(hIncognitoMismatch.nativeRequests[0]!.payload.cookies, undefined);
  assert.equal(hIncognitoMismatch.nativeRequests[0]!.payload.pageUrl, undefined);

  // 4. Chromium-style download (no tabId/cookieStoreId) with a single unambiguous default non-private store
  //    still forwards scoped cookies for that sole default store.
  const hChromiumDefault = createHarness({
    optIn: true,
    cookieStores: [
      { id: '0', tabIds: [15] },
      { id: '1', tabIds: [99] },
    ],
    getActiveTab: async () => ({
      id: 15,
      incognito: false,
      url: 'https://fixture.invalid/releases',
    }),
  });

  const resChromiumDefault = await hChromiumDefault.interceptor.handleDownloadCreated({
    id: 1,
    url: 'https://fixture.invalid/archive.zip',
    referrer: 'https://fixture.invalid/releases',
    filename: 'archive.zip',
    state: 'in_progress',
    incognito: false,
  });

  assert.equal(resChromiumDefault.decision, 'handoff-accepted');
  assert.deepEqual(hChromiumDefault.cookieCalls, [
    { url: 'https://fixture.invalid/archive.zip', storeId: '0' },
  ]);
  assert.deepEqual(hChromiumDefault.nativeRequests[0]!.payload.cookies, [
    {
      name: 'syn_dl',
      value: 'tok',
      domain: 'fixture.invalid',
      path: '/',
    },
  ]);
});
