import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackgroundController } from '../utils/background-controller.ts';
import type {
  PanelDocumentLike,
  PanelElementLike,
  PanelShadowRootLike,
} from '../utils/floating-video-panel.ts';
import {
  createNativeMessagingClient,
  isValidUuid,
  NATIVE_HOST_NAME,
  type NativeMessageRequest,
  type NativePortLike,
  type NativeRuntimeLike,
} from '../utils/native-messaging.ts';
import {
  createVideoOverlayController,
  type VideoElementLike,
} from '../utils/video-overlay-controller.ts';

const closedShadowRoots = new WeakMap<FakeElement, FakeShadowRoot>();

class FakeShadowRoot implements PanelShadowRootLike {
  readonly mode: 'open' | 'closed';
  readonly children: FakeElement[] = [];

  constructor(mode: 'open' | 'closed') {
    this.mode = mode;
  }

  appendChild(child: PanelElementLike): PanelElementLike {
    const el = child as FakeElement;
    el.parentNode = this;
    this.children.push(el);
    return el;
  }

  removeChild(child: PanelElementLike): PanelElementLike {
    const idx = this.children.indexOf(child as FakeElement);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      (child as FakeElement).parentNode = null;
    }
    return child;
  }
}

class FakeElement implements PanelElementLike {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | FakeShadowRoot | null = null;
  shadowRoot: PanelShadowRootLike | null = null;
  private ownText = '';
  private readonly attrs = new Map<string, string>();
  private readonly clickListeners = new Set<() => void>();

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  get textContent(): string | null {
    if (this.children.length === 0) {
      return this.ownText;
    }
    return this.ownText + this.children.map((c) => c.textContent ?? '').join('');
  }

  set textContent(value: string | null) {
    this.children.length = 0;
    this.ownText = value === null ? '' : String(value);
  }

  appendChild(child: PanelElementLike): PanelElementLike {
    const el = child as FakeElement;
    el.parentNode = this;
    this.children.push(el);
    return el;
  }

  removeChild(child: PanelElementLike): PanelElementLike {
    const idx = this.children.indexOf(child as FakeElement);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      (child as FakeElement).parentNode = null;
    }
    return child;
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  addEventListener(type: 'click', listener: () => void): void {
    if (type === 'click') {
      this.clickListeners.add(listener);
    }
  }

  removeEventListener(type: 'click', listener: () => void): void {
    if (type === 'click') {
      this.clickListeners.delete(listener);
    }
  }

  dispatchClick(): void {
    for (const listener of [...this.clickListeners]) {
      listener();
    }
  }

  clickListenerCount(): number {
    return this.clickListeners.size;
  }

  attachShadow(init: { mode: 'closed' }): PanelShadowRootLike {
    const root = new FakeShadowRoot(init.mode);
    this.shadowRoot = null;
    closedShadowRoots.set(this, root);
    return root;
  }
}

class FakeDocument implements PanelDocumentLike {
  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
}

function collectElements(root: FakeShadowRoot | FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  for (const child of root.children) {
    out.push(child, ...collectElements(child));
  }
  return out;
}

class TestNativePort implements NativePortLike {
  private readonly msgListeners = new Set<(m: unknown) => void>();
  private readonly discListeners = new Set<(a: unknown) => void>();
  disconnected = false;
  readonly onPost: (msg: unknown, port: TestNativePort) => void;

  constructor(onPost: (msg: unknown, port: TestNativePort) => void) {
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
  emitMessage(msg: unknown): void {
    for (const cb of [...this.msgListeners]) {
      cb(msg);
    }
  }
  emitDisconnect(): void {
    for (const cb of [...this.discListeners]) {
      cb(undefined);
    }
  }
}

test('panel action on actual visible video calls REAL production NativeMessagingClient with scoped cookies and exact UUID correlation', async () => {
  const nativeHosts: string[] = [];
  const nativeRequests: NativeMessageRequest[] = [];
  const cookieQueries: Array<{ url: string; storeId?: string }> = [];

  const nativeRuntime: NativeRuntimeLike = {
    connectNative(host) {
      nativeHosts.push(host);
      return new TestNativePort((msg, port) => {
        const req = msg as NativeMessageRequest;
        nativeRequests.push(req);
        queueMicrotask(() => {
          port.emitMessage({
            requestId: req.requestId,
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          });
        });
      });
    },
  };

  const nativeClient = createNativeMessagingClient(nativeRuntime, {
    timeoutMs: 200,
  });

  const background = createBackgroundController({
    localStorage: { async get() { return {}; } },
    downloadsApi: { async cancel() {}, async erase() {} },
    cookiesApi: {
      async getAllCookieStores() {
        return [
          { id: 'firefox-default', tabIds: [1] },
          { id: 'firefox-container-3', tabIds: [42] },
        ];
      },
      async getAll(details) {
        cookieQueries.push(details);
        return [
          {
            name: 'syn_media_tok',
            value: 'synthetic-media-cookie',
            domain: 'media.fixture.invalid',
            path: '/streams',
            secure: true,
            storeId: details.storeId,
          },
        ];
      },
    },
    permissionsApi: {
      async contains(query) {
        return (query.origins ?? []).every(
          (o) =>
            o === 'https://media.fixture.invalid/*' ||
            o === 'https://fixture.invalid/*',
        );
      },
    },
    nativeClient,
    getUserAgent: () => 'SyntheticBrowser/1.0',
  });

  // Tab 42 discovers an authorized HLS stream via webRequest
  await background.mediaDiscovery.inspectResponseHeaders({
    tabId: 42,
    url: 'https://media.fixture.invalid/streams/demo.m3u8',
    statusCode: 200,
    responseHeaders: [
      { name: 'Content-Type', value: 'application/vnd.apple.mpegurl' },
    ],
  });

  const doc = new FakeDocument();
  const container = new FakeElement('div', doc);

  const actualVideo: VideoElementLike = {
    currentSrc: 'blob:https://fixture.invalid/mse-stream',
    readyState: 4,
    hidden: false,
    mediaKeys: null,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  };

  const overlay = createVideoOverlayController({
    container,
    pageUrl: 'https://fixture.invalid/player',
    pageTitle: 'Original Fixture Video',
    runtime: {
      sendMessage: (msg) =>
        background.handleRuntimeMessage(msg, {
          tab: {
            id: 42,
            url: 'https://fixture.invalid/player',
            title: 'Original Fixture Video',
            incognito: false,
            cookieStoreId: 'firefox-container-3',
          },
        }),
    },
    getVideos: () => [actualVideo],
  });

  const mountedCount = await overlay.refresh();
  assert.equal(mountedCount, 1);
  assert.equal(container.children.length, 1);

  const host = container.children[0]!;
  assert.equal(host.shadowRoot, null, 'Panel must use closed Shadow DOM');
  const shadow = closedShadowRoots.get(host)!;
  const elements = collectElements(shadow);

  const downloadButton = elements.find(
    (el) => el.getAttribute('data-velocitydm-action') === 'DOWNLOAD_MEDIA_STREAM',
  );
  assert.ok(downloadButton !== undefined, 'Expected real download action button');

  const statusEl = elements.find((el) => el.getAttribute('role') === 'status')!;
  downloadButton.dispatchClick();

  // Wait for async runtime -> background -> real NativeMessagingClient round-trip
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(nativeHosts, [NATIVE_HOST_NAME]);
  assert.equal(nativeRequests.length, 1);
  assert.equal(isValidUuid(nativeRequests[0]!.requestId), true);
  assert.equal(nativeRequests[0]!.type, 'DOWNLOAD_MEDIA_STREAM');
  assert.equal(
    nativeRequests[0]!.payload.url,
    'https://media.fixture.invalid/streams/demo.m3u8',
  );
  assert.deepEqual(cookieQueries, [
    {
      url: 'https://media.fixture.invalid/streams/demo.m3u8',
      storeId: 'firefox-container-3',
    },
  ]);
  assert.deepEqual(nativeRequests[0]!.payload.cookies, [
    {
      name: 'syn_media_tok',
      value: 'synthetic-media-cookie',
      domain: 'media.fixture.invalid',
      path: '/streams',
    },
  ]);
  assert.equal(statusEl.textContent, 'Sent to VelocityDM (v1.0.0)');

  // Dismiss detaches both action and dismiss listeners and stays dismissed across refresh()
  const dismissButton = elements.find((el) => el.getAttribute('class') === 'dismiss')!;
  dismissButton.dispatchClick();
  assert.equal(container.children.length, 0);
  assert.equal(downloadButton.clickListenerCount(), 0);
  assert.equal(dismissButton.clickListenerCount(), 0);

  const afterDismiss = await overlay.refresh();
  assert.equal(afterDismiss, 0);
  assert.equal(container.children.length, 0);
});

test('skips non-videos, tiny/hidden/empty videos, DRM mediaKeys videos, and YouTube under CWS compliance', async () => {
  const noopRuntime = {
    async sendMessage() {
      return { ok: true, candidates: [] };
    },
  };

  const doc = new FakeDocument();
  const container = new FakeElement('div', doc);

  const videos: VideoElementLike[] = [
    // Too small
    {
      currentSrc: 'https://fixture.invalid/small.mp4',
      readyState: 4,
      getBoundingClientRect: () => ({ width: 200, height: 120 }),
    },
    // Hidden
    {
      currentSrc: 'https://fixture.invalid/hidden.mp4',
      readyState: 4,
      hidden: true,
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    },
    // Empty placeholder without source or readyState
    {
      currentSrc: '',
      readyState: 0,
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    },
    // DRM-protected video (mediaKeys present)
    {
      currentSrc: 'https://fixture.invalid/protected.mp4',
      readyState: 4,
      mediaKeys: { keySystem: 'com.widevine.alpha' },
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    },
  ];

  const overlay = createVideoOverlayController({
    container,
    pageUrl: 'https://fixture.invalid/test',
    runtime: noopRuntime,
    getVideos: () => videos,
  });

  assert.equal(await overlay.refresh(), 0);
  assert.equal(container.children.length, 0);

  // CWS-compliant build skips YouTube hosts
  const ytContainer = new FakeElement('div', doc);
  const ytOverlay = createVideoOverlayController({
    container: ytContainer,
    pageUrl: 'https://www.youtube.com/watch?v=synthetic',
    runtime: noopRuntime,
    cwsCompliant: true,
    getVideos: () => [
      {
        currentSrc: 'https://fixture.invalid/clip.mp4',
        readyState: 4,
        getBoundingClientRect: () => ({ width: 800, height: 450 }),
      },
    ],
  });

  assert.equal(await ytOverlay.refresh(), 0);
  assert.equal(ytContainer.children.length, 0);
});

test('panel action reports offline status when native host disconnects and rejects unauthorized non-media URLs', async () => {
  let nativeCalls = 0;
  let cookieCalls = 0;

  const nativeClient = createNativeMessagingClient(
    {
      connectNative() {
        nativeCalls += 1;
        return new TestNativePort((_msg, port) => {
          queueMicrotask(() => port.emitDisconnect());
        });
      },
    },
    { timeoutMs: 100 },
  );

  const background = createBackgroundController({
    localStorage: { async get() { return {}; } },
    downloadsApi: { async cancel() {}, async erase() {} },
    cookiesApi: {
      async getAllCookieStores() {
        return [{ id: '0', tabIds: [5] }];
      },
      async getAll() {
        cookieCalls += 1;
        return [];
      },
    },
    permissionsApi: { async contains() { return true; } },
    nativeClient,
  });

  // Unauthorized arbitrary non-media URL must be blocked BEFORE touching cookies or native host!
  const blocked = (await background.handleRuntimeMessage(
    {
      type: 'VELOCITYDM_PANEL_DOWNLOAD',
      kind: 'DOWNLOAD_MEDIA_STREAM',
      url: 'https://other.fixture.invalid/account/export-secrets',
    },
    {
      tab: { id: 5, url: 'https://fixture.invalid/page', incognito: false },
    },
  )) as { ok: boolean; accepted: boolean; outcome: string };

  assert.equal(blocked.ok, false);
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.outcome, 'unauthorized_sender');
  assert.equal(cookieCalls, 0);
  assert.equal(nativeCalls, 0);

  // Actual direct MP4 video when desktop host disconnects -> graceful offline message
  const doc = new FakeDocument();
  const container = new FakeElement('div', doc);
  const overlay = createVideoOverlayController({
    container,
    pageUrl: 'https://fixture.invalid/video-page',
    runtime: {
      sendMessage: (msg) =>
        background.handleRuntimeMessage(msg, {
          tab: { id: 5, url: 'https://fixture.invalid/video-page', incognito: false },
        }),
    },
    getVideos: () => [
      {
        currentSrc: 'https://fixture.invalid/media/sample.mp4',
        readyState: 4,
        getBoundingClientRect: () => ({ width: 640, height: 360 }),
      },
    ],
  });

  assert.equal(await overlay.refresh(), 1);
  const host = container.children[0]!;
  const shadow = closedShadowRoots.get(host)!;
  const elements = collectElements(shadow);
  const button = elements.find(
    (el) => el.getAttribute('data-velocitydm-action') === 'DOWNLOAD_MEDIA_STREAM',
  )!;
  const statusEl = elements.find((el) => el.getAttribute('role') === 'status')!;

  button.dispatchClick();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(nativeCalls, 1);
  assert.equal(statusEl.textContent, 'VelocityDM unavailable — kept in browser');

  overlay.dispose();
  assert.equal(container.children.length, 0);
});
