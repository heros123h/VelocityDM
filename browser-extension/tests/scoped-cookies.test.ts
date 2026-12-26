import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSafeRequestHeaders,
  getScopedCookiesForRequest,
  MAX_SCOPED_COOKIES,
  type BrowserCookieLike,
  type BrowserCookieStoreLike,
  type CookiesApiLike,
  type PermissionsApiLike,
} from '../utils/scoped-cookies.ts';

function createPermissionsMock(allowedOrigins: readonly string[]): PermissionsApiLike {
  const allowed = new Set(allowedOrigins);
  return {
    async contains(query) {
      return (query.origins ?? []).every((origin) => allowed.has(origin));
    },
  };
}

test('scopes synthetic cookies strictly to exact request URL, RFC 6265 domain/path/secure/expiry, and permitted store', async () => {
  const seenQueries: Array<{ url: string; storeId?: string }> = [];
  const syntheticCookies: BrowserCookieLike[] = [
    {
      name: 'syn_valid_exact',
      value: 'v1',
      domain: 'cdn.fixture.invalid',
      path: '/releases',
      hostOnly: true,
      secure: true,
      storeId: '0',
    },
    {
      name: 'syn_valid_parent',
      value: 'v2',
      domain: '.fixture.invalid',
      path: '/',
      secure: true,
      storeId: '0',
    },
    // Must be rejected: wrong host suffix boundary
    {
      name: 'syn_evil_domain',
      value: 'nope',
      domain: 'evil-fixture.invalid',
      path: '/',
      storeId: '0',
    },
    // Must be rejected: hostOnly parent cookie on subdomain
    {
      name: 'syn_hostonly_parent',
      value: 'nope',
      domain: 'fixture.invalid',
      path: '/',
      hostOnly: true,
      storeId: '0',
    },
    // Must be rejected: path mismatch
    {
      name: 'syn_wrong_path',
      value: 'nope',
      domain: '.fixture.invalid',
      path: '/releases-other',
      storeId: '0',
    },
    // Must be rejected: expired cookie
    {
      name: 'syn_expired',
      value: 'nope',
      domain: '.fixture.invalid',
      path: '/',
      expirationDate: 1_000,
      storeId: '0',
    },
    // Must be rejected: different storeId leaked in mock response
    {
      name: 'syn_wrong_store',
      value: 'nope',
      domain: '.fixture.invalid',
      path: '/',
      storeId: '1',
    },
  ];

  const cookiesApi: CookiesApiLike = {
    async getAllCookieStores(): Promise<readonly BrowserCookieStoreLike[]> {
      return [
        { id: '0', tabIds: [10] },
        { id: '1', tabIds: [99] },
      ];
    },
    async getAll(details) {
      seenQueries.push(details);
      return syntheticCookies;
    },
  };

  const result = await getScopedCookiesForRequest({
    url: 'https://cdn.fixture.invalid/releases/archive.zip',
    cookiesApi,
    permissionsApi: createPermissionsMock(['https://cdn.fixture.invalid/*']),
    tabId: 10,
    incognito: false,
    nowMs: 2_000_000,
  });

  assert.deepEqual(seenQueries, [
    {
      url: 'https://cdn.fixture.invalid/releases/archive.zip',
      storeId: '0',
    },
  ]);

  assert.deepEqual(result, [
    {
      name: 'syn_valid_exact',
      value: 'v1',
      domain: 'cdn.fixture.invalid',
      path: '/releases',
    },
    {
      name: 'syn_valid_parent',
      value: 'v2',
      domain: '.fixture.invalid',
      path: '/',
    },
  ]);
});

test('never queries cookies when origin permission is missing or URL is non-HTTP/DRM', async () => {
  let getAllCalls = 0;
  const cookiesApi: CookiesApiLike = {
    async getAllCookieStores() {
      return [{ id: '0', tabIds: [1] }];
    },
    async getAll() {
      getAllCalls += 1;
      return [];
    },
  };

  const denied = await getScopedCookiesForRequest({
    url: 'https://unauthorized.invalid/archive.zip',
    cookiesApi,
    permissionsApi: createPermissionsMock(['https://authorized.invalid/*']),
    tabId: 1,
  });
  assert.deepEqual(denied, []);
  assert.equal(getAllCalls, 0);

  const drm = await getScopedCookiesForRequest({
    url: 'https://authorized.invalid/widevine/license',
    cookiesApi,
    permissionsApi: createPermissionsMock(['https://authorized.invalid/*']),
    tabId: 1,
  });
  assert.deepEqual(drm, []);
  assert.equal(getAllCalls, 0);

  const nonHttp = await getScopedCookiesForRequest({
    url: 'file:///C:/Users/fixture/archive.zip',
    cookiesApi,
    permissionsApi: createPermissionsMock(['file:///*']),
    tabId: 1,
  });
  assert.deepEqual(nonHttp, []);
  assert.equal(getAllCalls, 0);
});

test('enforces strict incognito/private and Firefox container cookie store isolation', async () => {
  const seenQueries: Array<{ url: string; storeId?: string }> = [];
  const cookiesApi: CookiesApiLike = {
    async getAllCookieStores() {
      return [
        { id: 'firefox-default', tabIds: [1] },
        { id: 'firefox-container-2', tabIds: [2] },
        { id: 'firefox-private', tabIds: [3] },
      ];
    },
    async getAll(details) {
      seenQueries.push(details);
      return [
        {
          name: `cookie_${details.storeId}`,
          value: 'syn',
          domain: 'fixture.invalid',
          path: '/',
          storeId: details.storeId,
        },
      ];
    },
  };

  const permissions = createPermissionsMock(['https://fixture.invalid/*']);

  // Incognito request without verifiable private tab/store MUST fail closed (never read default store!)
  const incognitoUnknown = await getScopedCookiesForRequest({
    url: 'https://fixture.invalid/file.zip',
    cookiesApi,
    permissionsApi: permissions,
    incognito: true,
  });
  assert.deepEqual(incognitoUnknown, []);
  assert.equal(seenQueries.length, 0);

  // Incognito request attempting to pass default storeId MUST fail closed
  const incognitoSpoofedDefault = await getScopedCookiesForRequest({
    url: 'https://fixture.invalid/file.zip',
    cookiesApi,
    permissionsApi: permissions,
    cookieStoreId: 'firefox-default',
    incognito: true,
  });
  assert.deepEqual(incognitoSpoofedDefault, []);
  assert.equal(seenQueries.length, 0);

  // Incognito request with verified private store succeeds and stays in private store
  const incognitoVerified = await getScopedCookiesForRequest({
    url: 'https://fixture.invalid/file.zip',
    cookiesApi,
    permissionsApi: permissions,
    tabId: 3,
    cookieStoreId: 'firefox-private',
    incognito: true,
  });
  assert.deepEqual(incognitoVerified, [
    {
      name: 'cookie_firefox-private',
      value: 'syn',
      domain: 'fixture.invalid',
      path: '/',
    },
  ]);

  // Firefox container tab gets ONLY its container store
  const containerCookies = await getScopedCookiesForRequest({
    url: 'https://fixture.invalid/file.zip',
    cookiesApi,
    permissionsApi: permissions,
    tabId: 2,
    cookieStoreId: 'firefox-container-2',
    incognito: false,
  });
  assert.deepEqual(containerCookies, [
    {
      name: 'cookie_firefox-container-2',
      value: 'syn',
      domain: 'fixture.invalid',
      path: '/',
    },
  ]);

  // Mismatched tabId vs container storeId fails closed
  const mismatchedTabStore = await getScopedCookiesForRequest({
    url: 'https://fixture.invalid/file.zip',
    cookiesApi,
    permissionsApi: permissions,
    tabId: 1,
    cookieStoreId: 'firefox-container-2',
    incognito: false,
  });
  assert.deepEqual(mismatchedTabStore, []);
});

test('drops Secure cookies over plain HTTP and bounds total scoped cookies', async () => {
  const manyCookies: BrowserCookieLike[] = [];
  for (let i = 0; i < MAX_SCOPED_COOKIES + 20; i += 1) {
    manyCookies.push({
      name: `syn_${i}`,
      value: 'v',
      domain: 'fixture.invalid',
      path: '/',
      secure: i === 0,
      storeId: '0',
    });
  }

  const cookiesApi: CookiesApiLike = {
    async getAllCookieStores() {
      return [{ id: '0', tabIds: [5] }];
    },
    async getAll() {
      return manyCookies;
    },
  };

  const httpResult = await getScopedCookiesForRequest({
    url: 'http://fixture.invalid/file.zip',
    cookiesApi,
    permissionsApi: createPermissionsMock(['http://fixture.invalid/*']),
    tabId: 5,
  });

  assert.equal(httpResult.length, MAX_SCOPED_COOKIES);
  assert.equal(
    httpResult.some((c) => c.name === 'syn_0'),
    false,
    'Secure cookie must never be sent over plain HTTP',
  );
});

test('buildSafeRequestHeaders strips Referer fragment and prevents HTTPS-to-HTTP Referer downgrade', () => {
  const sameHttps = buildSafeRequestHeaders({
    requestUrl: 'https://cdn.fixture.invalid/archive.zip',
    pageUrl: 'https://fixture.invalid/releases#secret-hash',
    userAgent: 'SyntheticBrowser/1.0',
  });
  assert.deepEqual(sameHttps, {
    'User-Agent': 'SyntheticBrowser/1.0',
    Referer: 'https://fixture.invalid/releases',
  });

  const downgraded = buildSafeRequestHeaders({
    requestUrl: 'http://cdn.fixture.invalid/archive.zip',
    pageUrl: 'https://fixture.invalid/private',
    userAgent: 'SyntheticBrowser/1.0',
  });
  assert.deepEqual(downgraded, {
    'User-Agent': 'SyntheticBrowser/1.0',
  });
});
