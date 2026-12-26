import {
  hasOriginPermission,
  isDrmOrProtectedMusicUrl,
  parseAuthorizedHttpUrl,
  type PermissionsApiLike,
} from './scoped-cookies.ts';
import {
  classifyVideoCandidate,
  type VideoCandidateKind,
} from './video-candidate.ts';

export const MEDIA_DISCOVERY_STORAGE_KEY = 'velocitydm.tabMedia';
export const MAX_TRACKED_TABS = 50;
export const MAX_CANDIDATES_PER_TAB = 20;
export const MAX_MEDIA_URL_LENGTH = 2_048;

export interface WebRequestHeaderLike {
  readonly name: string;
  readonly value?: string;
}

export interface WebRequestHeadersDetailsLike {
  readonly tabId: number;
  readonly url: string;
  readonly statusCode?: number;
  readonly responseHeaders?: readonly WebRequestHeaderLike[];
}

export interface SessionStorageLike {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface BadgeActionLike {
  setBadgeText?(details: {
    readonly tabId?: number;
    readonly text: string;
  }): Promise<void> | void;
}

export interface DiscoveredMediaCandidate {
  readonly id: string;
  readonly url: string;
  readonly kind: VideoCandidateKind;
  readonly label: string;
  readonly fileName: string;
  readonly contentType?: string;
  readonly contentLength?: number;
  readonly discoveredAt: number;
}

export interface MediaDiscoveryStoreOptions {
  readonly permissionsApi: PermissionsApiLike | null | undefined;
  readonly sessionStorage?: SessionStorageLike | null;
  readonly actionApi?: BadgeActionLike | null;
  readonly maxTrackedTabs?: number;
  readonly maxCandidatesPerTab?: number;
  readonly nowFn?: () => number;
}

export interface MediaDiscoveryStore {
  inspectResponseHeaders(
    details: WebRequestHeadersDetailsLike,
  ): Promise<DiscoveredMediaCandidate | null>;
  getTabCandidates(tabId: number): Promise<readonly DiscoveredMediaCandidate[]>;
  clearTab(tabId: number): Promise<void>;
  handleTabUpdated(
    tabId: number,
    changeInfo: { readonly url?: string; readonly status?: string },
  ): Promise<void>;
  getTrackedTabCount(): number;
}

function normalizePositiveBound(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  return fallback;
}

function stripUrlFragment(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  return copy.href;
}

function extractSafeFileName(pathname: string): string {
  const lastSlash = pathname.lastIndexOf('/');
  const raw = lastSlash >= 0 ? pathname.slice(lastSlash + 1) : pathname;
  return raw.slice(0, 120) || 'media';
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1_000_000_000) {
    return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  }
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
  }
  if (bytes >= 1_000) {
    return `${Math.round(bytes / 1_000)} KB`;
  }
  return `${bytes} B`;
}

function formatCandidateLabel(
  kind: VideoCandidateKind,
  fileName: string,
  contentLength: number | undefined,
): string {
  const kindLabel =
    kind === 'hls'
      ? 'HLS'
      : kind === 'dash'
        ? 'DASH'
        : kind === 'mp4'
          ? 'MP4'
          : 'WebM';
  const sizeSuffix =
    contentLength !== undefined ? ` (${formatByteSize(contentLength)})` : '';
  return `${kindLabel} — ${fileName}${sizeSuffix}`;
}

function extractResponseMetadata(
  headers: readonly WebRequestHeaderLike[] | undefined,
): {
  readonly contentType?: string;
  readonly contentLength?: number;
} {
  if (!Array.isArray(headers)) {
    return {};
  }

  let contentType: string | undefined;
  let contentLength: number | undefined;

  for (const header of headers) {
    if (!header || typeof header.name !== 'string' || typeof header.value !== 'string') {
      continue;
    }

    const lowerName = header.name.toLowerCase();
    if (lowerName === 'content-type' && contentType === undefined) {
      contentType = header.value;
    } else if (lowerName === 'content-length' && contentLength === undefined) {
      const trimmed = header.value.trim();
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          contentLength = parsed;
        }
      }
    }
  }

  return { contentType, contentLength };
}

function extractMimeEssence(contentType: string | undefined): string | undefined {
  if (typeof contentType !== 'string') {
    return undefined;
  }
  const semi = contentType.indexOf(';');
  const raw = (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
  return raw.length > 0 ? raw : undefined;
}

function isStoredCandidateValid(value: unknown): value is DiscoveredMediaCandidate {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.url === 'string' &&
    parseAuthorizedHttpUrl(candidate.url) !== null &&
    (candidate.kind === 'hls' ||
      candidate.kind === 'dash' ||
      candidate.kind === 'mp4' ||
      candidate.kind === 'webm') &&
    typeof candidate.label === 'string' &&
    typeof candidate.fileName === 'string' &&
    typeof candidate.discoveredAt === 'number' &&
    Number.isFinite(candidate.discoveredAt)
  );
}

/**
 * Bounded per-tab authorized HTTP/HTTPS media discovery store.
 *
 * Security & resource invariants:
 * - Only processes responses for valid tabs (`tabId >= 0`), HTTP/HTTPS URLs
 *   within `MAX_MEDIA_URL_LENGTH`, and origins granted via `permissions.contains`.
 * - Rejects DRM/EME/protected-music endpoints and reuses `classifyVideoCandidate`.
 * - Reads ONLY `Content-Type` and `Content-Length`; never reads, logs, or
 *   persists `Cookie`, `Set-Cookie`, or `Authorization`.
 * - Bounds both tracked tabs (`MAX_TRACKED_TABS`) and per-tab candidates
 *   (`MAX_CANDIDATES_PER_TAB`), mirroring non-secret metadata to `storage.session`
 *   when available with in-memory fallback.
 */
export function createMediaDiscoveryStore(
  options: MediaDiscoveryStoreOptions,
): MediaDiscoveryStore {
  const maxTrackedTabs = normalizePositiveBound(
    options.maxTrackedTabs,
    MAX_TRACKED_TABS,
  );
  const maxCandidatesPerTab = normalizePositiveBound(
    options.maxCandidatesPerTab,
    MAX_CANDIDATES_PER_TAB,
  );
  const nowFn = options.nowFn ?? Date.now;

  const tabCandidates = new Map<number, DiscoveredMediaCandidate[]>();
  const tabLastOriginPath = new Map<number, string>();
  let hydrated = false;

  async function hydrateFromSession(): Promise<void> {
    if (hydrated || !options.sessionStorage) {
      hydrated = true;
      return;
    }
    hydrated = true;

    try {
      const stored = await options.sessionStorage.get(MEDIA_DISCOVERY_STORAGE_KEY);
      const rawMap = stored?.[MEDIA_DISCOVERY_STORAGE_KEY];
      if (typeof rawMap !== 'object' || rawMap === null || Array.isArray(rawMap)) {
        return;
      }

      for (const [tabKey, list] of Object.entries(rawMap as Record<string, unknown>)) {
        const tabId = Number(tabKey);
        if (!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(list)) {
          continue;
        }
        const validItems = list.filter(isStoredCandidateValid).slice(0, maxCandidatesPerTab);
        if (validItems.length > 0 && tabCandidates.size < maxTrackedTabs) {
          tabCandidates.set(tabId, validItems);
        }
      }
    } catch {
      // Fall back to in-memory store if session storage is unavailable.
    }
  }

  async function persistToSession(): Promise<void> {
    if (!options.sessionStorage) {
      return;
    }

    const serialized: Record<string, readonly DiscoveredMediaCandidate[]> = {};
    for (const [tabId, candidates] of tabCandidates.entries()) {
      serialized[String(tabId)] = candidates;
    }

    try {
      await options.sessionStorage.set({
        [MEDIA_DISCOVERY_STORAGE_KEY]: serialized,
      });
    } catch {
      // Gracefully fall back to in-memory state if session storage fails.
    }
  }

  async function updateBadge(tabId: number, count: number): Promise<void> {
    if (!options.actionApi || typeof options.actionApi.setBadgeText !== 'function') {
      return;
    }

    try {
      await options.actionApi.setBadgeText({
        tabId,
        text: count > 0 ? String(Math.min(count, maxCandidatesPerTab)) : '',
      });
    } catch {
      // Ignore badge errors for closed or non-badge tabs.
    }
  }

  function touchTabLru(tabId: number, list: DiscoveredMediaCandidate[]): void {
    tabCandidates.delete(tabId);
    tabCandidates.set(tabId, list);

    while (tabCandidates.size > maxTrackedTabs) {
      const oldestTabId = tabCandidates.keys().next().value;
      if (oldestTabId === undefined) {
        break;
      }
      tabCandidates.delete(oldestTabId);
      tabLastOriginPath.delete(oldestTabId);
    }
  }

  async function inspectResponseHeaders(
    details: WebRequestHeadersDetailsLike,
  ): Promise<DiscoveredMediaCandidate | null> {
    if (
      !details ||
      typeof details.tabId !== 'number' ||
      !Number.isInteger(details.tabId) ||
      details.tabId < 0 ||
      typeof details.url !== 'string' ||
      details.url.length === 0 ||
      details.url.length > MAX_MEDIA_URL_LENGTH
    ) {
      return null;
    }

    if (
      details.statusCode !== undefined &&
      (details.statusCode < 200 || details.statusCode >= 300)
    ) {
      return null;
    }

    const parsedUrl = parseAuthorizedHttpUrl(details.url);
    if (!parsedUrl || isDrmOrProtectedMusicUrl(parsedUrl)) {
      return null;
    }

    const authorized = await hasOriginPermission(
      options.permissionsApi,
      parsedUrl,
    );
    if (!authorized) {
      return null;
    }

    const { contentType, contentLength } = extractResponseMetadata(
      details.responseHeaders,
    );
    const kind = classifyVideoCandidate({
      pathname: parsedUrl.pathname,
      contentType,
      contentLength,
    });
    if (kind === null) {
      return null;
    }

    await hydrateFromSession();

    const cleanUrl = stripUrlFragment(parsedUrl);
    const fileName = extractSafeFileName(parsedUrl.pathname);
    const essence = extractMimeEssence(contentType);
    const discoveredAt = nowFn();

    const candidate: DiscoveredMediaCandidate = {
      id: `${kind}:${cleanUrl}`,
      url: cleanUrl,
      kind,
      label: formatCandidateLabel(kind, fileName, contentLength),
      fileName,
      ...(essence !== undefined ? { contentType: essence } : {}),
      ...(contentLength !== undefined ? { contentLength } : {}),
      discoveredAt,
    };

    const existing = tabCandidates.get(details.tabId) ?? [];
    const filtered = existing.filter((item) => item.url !== cleanUrl);
    filtered.push(candidate);

    while (filtered.length > maxCandidatesPerTab) {
      filtered.shift();
    }

    touchTabLru(details.tabId, filtered);
    await persistToSession();
    await updateBadge(details.tabId, filtered.length);

    return candidate;
  }

  async function getTabCandidates(
    tabId: number,
  ): Promise<readonly DiscoveredMediaCandidate[]> {
    if (!Number.isInteger(tabId) || tabId < 0) {
      return [];
    }

    await hydrateFromSession();
    const list = tabCandidates.get(tabId);
    return list ? [...list] : [];
  }

  async function clearTab(tabId: number): Promise<void> {
    if (!Number.isInteger(tabId) || tabId < 0) {
      return;
    }

    await hydrateFromSession();
    const existed = tabCandidates.delete(tabId);
    tabLastOriginPath.delete(tabId);
    if (existed) {
      await persistToSession();
    }
    await updateBadge(tabId, 0);
  }

  async function handleTabUpdated(
    tabId: number,
    changeInfo: { readonly url?: string; readonly status?: string },
  ): Promise<void> {
    if (!Number.isInteger(tabId) || tabId < 0 || !changeInfo) {
      return;
    }

    if (typeof changeInfo.url === 'string' && changeInfo.url.length > 0) {
      const parsed = parseAuthorizedHttpUrl(changeInfo.url);
      const nextKey = parsed ? `${parsed.origin}${parsed.pathname}${parsed.search}` : changeInfo.url;
      const previousKey = tabLastOriginPath.get(tabId);
      if (previousKey !== undefined && previousKey !== nextKey) {
        await clearTab(tabId);
      }
      tabLastOriginPath.set(tabId, nextKey);
    }
  }

  return {
    inspectResponseHeaders,
    getTabCandidates,
    clearTab,
    handleTabUpdated,
    getTrackedTabCount() {
      return tabCandidates.size;
    },
  };
}
