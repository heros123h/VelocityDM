import type { NativeCookie } from './native-messaging.ts';

export const MAX_SCOPED_COOKIES = 64;
export const MAX_SCOPED_COOKIES_BYTES = 32_768;
export const MAX_USER_AGENT_LENGTH = 512;

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const DRM_PATH_SEGMENT_RE =
  /(?:^|\/)(?:widevine|playready|fairplay|drm|eme|license|licensetoken|getlicense|clearkey)(?:\/|$|\.)/i;
const DRM_EXTENSION_RE = /\.(?:lic|key|drm|wvm|ismv)$/i;

export interface BrowserCookieLike {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly hostOnly?: boolean;
  readonly secure?: boolean;
  readonly expirationDate?: number;
  readonly storeId?: string;
}

export interface BrowserCookieStoreLike {
  readonly id: string;
  readonly tabIds: readonly number[];
}

export interface CookiesApiLike {
  getAll(details: {
    readonly url: string;
    readonly storeId?: string;
  }): Promise<readonly BrowserCookieLike[]>;
  getAllCookieStores?(): Promise<readonly BrowserCookieStoreLike[]>;
}

export interface PermissionsApiLike {
  contains(permissions: {
    readonly origins?: readonly string[];
    readonly permissions?: readonly string[];
  }): Promise<boolean>;
}

export interface ScopedCookieRequestContext {
  readonly url: string;
  readonly cookiesApi: CookiesApiLike | null | undefined;
  readonly permissionsApi: PermissionsApiLike | null | undefined;
  readonly tabId?: number;
  readonly cookieStoreId?: string;
  readonly incognito?: boolean;
  readonly nowMs?: number;
}

export interface PermittedCookieStoreResolution {
  readonly allowed: boolean;
  readonly storeId?: string;
}

export function parseAuthorizedHttpUrl(rawUrl: unknown): URL | null {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    CONTROL_CHAR_RE.test(rawUrl)
  ) {
    return null;
  }

  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.hostname.length === 0
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isDrmOrProtectedMusicUrl(url: URL): boolean {
  const pathname = url.pathname;
  if (DRM_PATH_SEGMENT_RE.test(pathname) || DRM_EXTENSION_RE.test(pathname)) {
    return true;
  }

  const host = url.hostname.toLowerCase();
  if (
    host === 'license.widevine.com' ||
    host.endsWith('.widevine.com') ||
    host.includes('playready')
  ) {
    return true;
  }

  return false;
}

export async function hasOriginPermission(
  permissionsApi: PermissionsApiLike | null | undefined,
  url: URL,
): Promise<boolean> {
  if (!permissionsApi || typeof permissionsApi.contains !== 'function') {
    return false;
  }

  try {
    const originPattern = `${url.origin}/*`;
    const granted = await permissionsApi.contains({
      origins: [originPattern],
    });
    return granted === true;
  } catch {
    return false;
  }
}

function isDefaultNonPrivateStoreId(storeId: string): boolean {
  return storeId === '0' || storeId === 'firefox-default';
}

function isLikelyPrivateStoreId(storeId: string): boolean {
  const lower = storeId.toLowerCase();
  return (
    lower === '1' ||
    lower === 'firefox-private' ||
    lower.includes('private') ||
    lower.includes('incognito')
  );
}

export async function resolvePermittedCookieStoreId(
  cookiesApi: CookiesApiLike | null | undefined,
  context: {
    readonly tabId?: number;
    readonly cookieStoreId?: string;
    readonly incognito?: boolean;
  },
): Promise<PermittedCookieStoreResolution> {
  if (!cookiesApi || typeof cookiesApi.getAll !== 'function') {
    return { allowed: false };
  }

  const explicitStoreId =
    typeof context.cookieStoreId === 'string' && context.cookieStoreId.length > 0
      ? context.cookieStoreId
      : undefined;
  const tabId =
    typeof context.tabId === 'number' && Number.isInteger(context.tabId) && context.tabId >= 0
      ? context.tabId
      : undefined;
  const incognito = context.incognito === true;

  if (typeof cookiesApi.getAllCookieStores === 'function') {
    let stores: readonly BrowserCookieStoreLike[];
    try {
      stores = await cookiesApi.getAllCookieStores();
    } catch {
      return { allowed: false };
    }

    if (!Array.isArray(stores) || stores.length === 0) {
      return { allowed: false };
    }

    if (explicitStoreId !== undefined) {
      const matched = stores.find((store) => store.id === explicitStoreId);
      if (!matched) {
        return { allowed: false };
      }

      if (incognito && !isLikelyPrivateStoreId(matched.id)) {
        return { allowed: false };
      }

      if (!incognito && isLikelyPrivateStoreId(matched.id)) {
        return { allowed: false };
      }

      if (
        tabId !== undefined &&
        Array.isArray(matched.tabIds) &&
        matched.tabIds.length > 0 &&
        !matched.tabIds.includes(tabId)
      ) {
        return { allowed: false };
      }

      return { allowed: true, storeId: matched.id };
    }

    if (tabId !== undefined) {
      const matched = stores.find(
        (store) => Array.isArray(store.tabIds) && store.tabIds.includes(tabId),
      );
      if (!matched) {
        return { allowed: false };
      }

      if (incognito && !isLikelyPrivateStoreId(matched.id)) {
        return { allowed: false };
      }

      if (!incognito && isLikelyPrivateStoreId(matched.id)) {
        return { allowed: false };
      }

      return { allowed: true, storeId: matched.id };
    }

    // Without a tabId or explicit storeId, never read cookies for incognito/private contexts.
    if (incognito) {
      return { allowed: false };
    }

    const defaultStore = stores.find((store) =>
      isDefaultNonPrivateStoreId(store.id),
    );
    if (defaultStore) {
      return { allowed: true, storeId: defaultStore.id };
    }

    if (stores.length === 1 && !isLikelyPrivateStoreId(stores[0]!.id)) {
      return { allowed: true, storeId: stores[0]!.id };
    }

    return { allowed: false };
  }

  // Fallback when getAllCookieStores is unavailable:
  if (incognito) {
    if (explicitStoreId && isLikelyPrivateStoreId(explicitStoreId)) {
      return { allowed: true, storeId: explicitStoreId };
    }
    return { allowed: false };
  }

  if (explicitStoreId) {
    if (isLikelyPrivateStoreId(explicitStoreId)) {
      return { allowed: false };
    }
    return { allowed: true, storeId: explicitStoreId };
  }

  return { allowed: true };
}

export function cookieDomainMatchesHost(
  cookieDomain: string,
  hostname: string,
  hostOnly?: boolean,
): boolean {
  if (
    typeof cookieDomain !== 'string' ||
    typeof hostname !== 'string' ||
    cookieDomain.length === 0 ||
    hostname.length === 0
  ) {
    return false;
  }

  const normalizedHost = hostname.toLowerCase().replace(/\.$/, '');
  const rawDomain = cookieDomain.toLowerCase().replace(/\.$/, '');

  if (rawDomain.length === 0) {
    return false;
  }

  if (hostOnly === true) {
    return !rawDomain.startsWith('.') && normalizedHost === rawDomain;
  }

  const domain = rawDomain.startsWith('.') ? rawDomain.slice(1) : rawDomain;
  if (domain.length === 0) {
    return false;
  }

  return normalizedHost === domain || normalizedHost.endsWith(`.${domain}`);
}

export function cookiePathMatchesPath(
  cookiePath: string,
  requestPathname: string,
): boolean {
  if (
    typeof cookiePath !== 'string' ||
    typeof requestPathname !== 'string' ||
    !cookiePath.startsWith('/') ||
    !requestPathname.startsWith('/')
  ) {
    return false;
  }

  if (requestPathname === cookiePath) {
    return true;
  }

  if (cookiePath.endsWith('/')) {
    return requestPathname.startsWith(cookiePath);
  }

  return requestPathname.startsWith(`${cookiePath}/`);
}

/**
 * Collects scoped cookies ONLY for the exact user-selected or intercepted
 * HTTP/HTTPS request URL and permitted cookie store.
 *
 * Security invariants:
 * - Never calls `cookies.getAll({})` or iterates over all cookie stores.
 * - Requires origin permission via `permissions.contains` for the exact origin.
 * - Fails closed (returns `[]`) for incognito/private requests when the
 *   permitted private store cannot be positively verified.
 * - Enforces RFC 6265 domain/hostOnly/path/secure/expiry/storeId defense-in-depth
 *   filtering on every returned cookie.
 * - Never logs or persists cookies.
 */
export async function getScopedCookiesForRequest(
  context: ScopedCookieRequestContext,
): Promise<readonly NativeCookie[]> {
  const parsedUrl = parseAuthorizedHttpUrl(context.url);
  if (!parsedUrl || isDrmOrProtectedMusicUrl(parsedUrl)) {
    return [];
  }

  const permittedOrigin = await hasOriginPermission(
    context.permissionsApi,
    parsedUrl,
  );
  if (!permittedOrigin) {
    return [];
  }

  const storeResolution = await resolvePermittedCookieStoreId(
    context.cookiesApi,
    {
      ...(context.tabId !== undefined ? { tabId: context.tabId } : {}),
      ...(context.cookieStoreId !== undefined
        ? { cookieStoreId: context.cookieStoreId }
        : {}),
      ...(context.incognito !== undefined
        ? { incognito: context.incognito }
        : {}),
    },
  );
  if (!storeResolution.allowed || !context.cookiesApi) {
    return [];
  }

  const query =
    storeResolution.storeId !== undefined
      ? { url: parsedUrl.href, storeId: storeResolution.storeId }
      : { url: parsedUrl.href };

  let rawCookies: readonly BrowserCookieLike[];
  try {
    rawCookies = await context.cookiesApi.getAll(query);
  } catch {
    return [];
  }

  if (!Array.isArray(rawCookies) || rawCookies.length === 0) {
    return [];
  }

  const nowMs = context.nowMs ?? Date.now();
  const scoped: NativeCookie[] = [];
  let totalBytes = 0;

  for (const cookie of rawCookies) {
    if (scoped.length >= MAX_SCOPED_COOKIES) {
      break;
    }

    if (
      !cookie ||
      typeof cookie.name !== 'string' ||
      cookie.name.length === 0 ||
      typeof cookie.value !== 'string' ||
      typeof cookie.domain !== 'string' ||
      typeof cookie.path !== 'string' ||
      CONTROL_CHAR_RE.test(cookie.name) ||
      CONTROL_CHAR_RE.test(cookie.value)
    ) {
      continue;
    }

    if (
      storeResolution.storeId !== undefined &&
      cookie.storeId !== undefined &&
      cookie.storeId !== storeResolution.storeId
    ) {
      continue;
    }

    if (cookie.secure === true && parsedUrl.protocol !== 'https:') {
      continue;
    }

    if (
      typeof cookie.expirationDate === 'number' &&
      Number.isFinite(cookie.expirationDate) &&
      cookie.expirationDate * 1000 <= nowMs
    ) {
      continue;
    }

    if (
      !cookieDomainMatchesHost(
        cookie.domain,
        parsedUrl.hostname,
        cookie.hostOnly,
      )
    ) {
      continue;
    }

    if (!cookiePathMatchesPath(cookie.path, parsedUrl.pathname)) {
      continue;
    }

    const projected: NativeCookie = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
    };

    const entryBytes =
      projected.name.length +
      projected.value.length +
      projected.domain.length +
      projected.path.length;
    if (totalBytes + entryBytes > MAX_SCOPED_COOKIES_BYTES) {
      break;
    }

    totalBytes += entryBytes;
    scoped.push(projected);
  }

  return scoped;
}

export function buildSafeRequestHeaders(input: {
  readonly requestUrl: string;
  readonly pageUrl?: string;
  readonly userAgent?: string;
}): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {};
  const parsedRequest = parseAuthorizedHttpUrl(input.requestUrl);

  if (
    typeof input.userAgent === 'string' &&
    input.userAgent.trim().length > 0 &&
    !CONTROL_CHAR_RE.test(input.userAgent)
  ) {
    headers['User-Agent'] = input.userAgent.trim().slice(0, MAX_USER_AGENT_LENGTH);
  }

  if (parsedRequest && input.pageUrl !== undefined) {
    const parsedPage = parseAuthorizedHttpUrl(input.pageUrl);
    if (parsedPage) {
      // Avoid leaking an HTTPS page referrer to a plain HTTP request.
      const isDowngrade =
        parsedPage.protocol === 'https:' && parsedRequest.protocol === 'http:';
      if (!isDowngrade) {
        const sanitizedPage = new URL(parsedPage.href);
        sanitizedPage.hash = '';
        headers.Referer = sanitizedPage.href;
      }
    }
  }

  return headers;
}
