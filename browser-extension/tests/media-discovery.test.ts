import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMediaDiscoveryStore,
  MEDIA_DISCOVERY_STORAGE_KEY,
  type BadgeActionLike,
  type SessionStorageLike,
} from '../utils/media-discovery.ts';
import type { PermissionsApiLike } from '../utils/scoped-cookies.ts';

function createPermissions(allowedOrigins: readonly string[]): PermissionsApiLike {
  const allowed = new Set(allowedOrigins);
  return {
    async contains(query) {
      return (query.origins ?? []).every((origin) => allowed.has(origin));
    },
  };
}

function createMemorySessionStorage(): {
  api: SessionStorageLike;
  snapshot: () => Record<string, unknown>;
} {
  const store: Record<string, unknown> = {};
  return {
    api: {
      async get(key) {
        return { [key]: store[key] };
      },
      async set(items) {
        Object.assign(store, items);
      },
    },
    snapshot: () => ({ ...store }),
  };
}

test('discovers authorized HTTP/S media candidates per tab, updates badge, and never persists secret headers', async () => {
  const session = createMemorySessionStorage();
  const badges: Array<{ tabId?: number; text: string }> = [];
  const actionApi: BadgeActionLike = {
    setBadgeText(details) {
      badges.push(details);
    },
  };

  const store = createMediaDiscoveryStore({
    permissionsApi: createPermissions(['https://media.fixture.invalid/*']),
    sessionStorage: session.api,
    actionApi,
    nowFn: () => 1_700_000_000_000,
  });

  const hls = await store.inspectResponseHeaders({
    tabId: 4,
    url: 'https://media.fixture.invalid/live/master.m3u8#frag',
    statusCode: 200,
    responseHeaders: [
      { name: 'Content-Type', value: 'application/vnd.apple.mpegurl' },
      { name: 'Set-Cookie', value: 'syn_secret=SHOULD_NEVER_BE_STORED; HttpOnly' },
      { name: 'Authorization', value: 'Bearer SHOULD_NEVER_BE_STORED' },
    ],
  });

  assert.ok(hls !== null);
  assert.equal(hls.kind, 'hls');
  assert.equal(hls.url, 'https://media.fixture.invalid/live/master.m3u8');

  const mp4 = await store.inspectResponseHeaders({
    tabId: 4,
    url: 'https://media.fixture.invalid/videos/sample.mp4',
    statusCode: 206,
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '2500000' },
    ],
  });

  assert.ok(mp4 !== null);
  assert.equal(mp4.kind, 'mp4');
  assert.equal(mp4.contentLength, 2_500_000);

  const candidates = await store.getTabCandidates(4);
  assert.equal(candidates.length, 2);
  assert.deepEqual(badges, [
    { tabId: 4, text: '1' },
    { tabId: 4, text: '2' },
  ]);

  const persistedJson = JSON.stringify(session.snapshot());
  assert.equal(persistedJson.includes('SHOULD_NEVER_BE_STORED'), false);
  assert.equal(persistedJson.includes('Set-Cookie'), false);
  assert.equal(persistedJson.includes('Authorization'), false);
  assert.ok(session.snapshot()[MEDIA_DISCOVERY_STORAGE_KEY] !== undefined);
});

test('rejects unauthorized origins, non-HTTP/S schemes, small direct videos, non-2xx responses, and DRM URLs', async () => {
  const store = createMediaDiscoveryStore({
    permissionsApi: createPermissions(['https://allowed.fixture.invalid/*']),
  });

  const rejectedCases = [
    // Unauthorized origin
    {
      tabId: 1,
      url: 'https://unlisted.fixture.invalid/master.m3u8',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    },
    // Non-tab request
    {
      tabId: -1,
      url: 'https://allowed.fixture.invalid/master.m3u8',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    },
    // Non-HTTP/S scheme
    {
      tabId: 1,
      url: 'blob:https://allowed.fixture.invalid/1234',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    },
    // Non-2xx status
    {
      tabId: 1,
      url: 'https://allowed.fixture.invalid/not-found.m3u8',
      statusCode: 404,
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    },
    // Direct MP4 at or below 1,000,000 bytes threshold
    {
      tabId: 1,
      url: 'https://allowed.fixture.invalid/tiny.mp4',
      statusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '1000000' },
      ],
    },
    // DRM / protected endpoints
    {
      tabId: 1,
      url: 'https://allowed.fixture.invalid/widevine/master.m3u8',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    },
    {
      tabId: 1,
      url: 'https://allowed.fixture.invalid/drm/license.key',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/octet-stream' }],
    },
  ];

  for (const details of rejectedCases) {
    const result = await store.inspectResponseHeaders(details);
    assert.equal(result, null, `Expected rejection for ${details.url}`);
  }

  assert.deepEqual(await store.getTabCandidates(1), []);
});

test('bounds candidates per tab and tracked tabs with LRU eviction', async () => {
  const store = createMediaDiscoveryStore({
    permissionsApi: createPermissions(['https://media.fixture.invalid/*']),
    maxTrackedTabs: 2,
    maxCandidatesPerTab: 3,
  });

  for (let i = 1; i <= 5; i += 1) {
    await store.inspectResponseHeaders({
      tabId: 1,
      url: `https://media.fixture.invalid/stream-${i}.m3u8`,
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    });
  }

  const tab1Items = await store.getTabCandidates(1);
  assert.equal(tab1Items.length, 3);
  assert.deepEqual(
    tab1Items.map((item) => item.fileName),
    ['stream-3.m3u8', 'stream-4.m3u8', 'stream-5.m3u8'],
  );

  // Add tab 2 and tab 3 -> oldest tab (tab 1) must be evicted
  await store.inspectResponseHeaders({
    tabId: 2,
    url: 'https://media.fixture.invalid/t2.mpd',
    statusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }],
  });
  await store.inspectResponseHeaders({
    tabId: 3,
    url: 'https://media.fixture.invalid/t3.mpd',
    statusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }],
  });

  assert.equal(store.getTrackedTabCount(), 2);
  assert.deepEqual(await store.getTabCandidates(1), []);
  assert.equal((await store.getTabCandidates(2)).length, 1);
  assert.equal((await store.getTabCandidates(3)).length, 1);
});

test('clears per-tab media on navigation/close and falls back to memory when storage.session fails (Firefox fallback)', async () => {
  const failingSessionStorage: SessionStorageLike = {
    async get() {
      throw new Error('storage.session unavailable');
    },
    async set() {
      throw new Error('storage.session unavailable');
    },
  };

  const badges: Array<{ tabId?: number; text: string }> = [];
  const store = createMediaDiscoveryStore({
    permissionsApi: createPermissions(['https://media.fixture.invalid/*']),
    sessionStorage: failingSessionStorage,
    actionApi: {
      setBadgeText(details) {
        badges.push(details);
      },
    },
  });

  await store.handleTabUpdated(9, { url: 'https://media.fixture.invalid/watch/1' });
  await store.inspectResponseHeaders({
    tabId: 9,
    url: 'https://media.fixture.invalid/video1.m3u8',
    statusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });
  assert.equal((await store.getTabCandidates(9)).length, 1);

  // Fragment-only navigation must keep discovered candidates
  await store.handleTabUpdated(9, { url: 'https://media.fixture.invalid/watch/1#t=30' });
  assert.equal((await store.getTabCandidates(9)).length, 1);

  // Navigating to a new page URL clears stale candidates
  await store.handleTabUpdated(9, { url: 'https://media.fixture.invalid/watch/2' });
  assert.deepEqual(await store.getTabCandidates(9), []);
  assert.equal(badges[badges.length - 1]?.text, '');
});
