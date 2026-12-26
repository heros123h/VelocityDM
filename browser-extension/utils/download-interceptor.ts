import {
  evaluateInterceptionPolicy,
  type DesktopAcknowledgementRecord,
  type InterceptionDecision,
} from './interception-policy.ts';
import {
  generateRequestId,
  type NativeHandoffOutcome,
  type NativeMessagingClient,
} from './native-messaging.ts';
import {
  buildSafeRequestHeaders,
  getScopedCookiesForRequest,
  isDrmOrProtectedMusicUrl,
  parseAuthorizedHttpUrl,
  type CookiesApiLike,
  type PermissionsApiLike,
} from './scoped-cookies.ts';
import {
  decodeInterceptSuffixes,
  decodeOptIn,
  hasAllowedInterceptSuffix,
  INTERCEPT_SUFFIXES_STORAGE_KEY,
  OPT_IN_STORAGE_KEY,
} from './settings.ts';

export const ALT_RELEASE_GRACE_MS = 1_500;
export const ALT_HELD_STALE_MS = 15_000;
const MAX_HANDLED_DOWNLOAD_IDS = 500;

export interface DownloadItemLike {
  readonly id: number;
  readonly url: string;
  readonly finalUrl?: string;
  readonly referrer?: string;
  readonly filename?: string;
  readonly mime?: string;
  readonly fileSize?: number;
  readonly totalBytes?: number;
  readonly state?: 'in_progress' | 'interrupted' | 'complete' | string;
  readonly incognito?: boolean;
  readonly tabId?: number;
  readonly cookieStoreId?: string;
}

export interface DownloadDeltaLike {
  readonly id: number;
  readonly state?: {
    readonly previous?: string;
    readonly current?: string;
  };
}

export interface DownloadsApiLike {
  cancel(downloadId: number): Promise<void> | void;
  erase(query: { readonly id: number }): Promise<unknown> | void;
  search?(query: { readonly id: number }): Promise<readonly DownloadItemLike[]>;
}

export interface LocalStorageReadLike {
  get(keys: string | readonly string[]): Promise<Record<string, unknown>>;
}

export interface ActiveTabLookupLike {
  readonly id?: number;
  readonly url?: string;
  readonly incognito?: boolean;
  readonly cookieStoreId?: string;
}

export interface AltTabState {
  altHeld: boolean;
  updatedAt: number;
  bypassUntil: number;
}

export interface AltBypassTracker {
  recordState(
    tabId: number,
    state: { readonly altHeld: boolean; readonly clickBypass?: boolean },
  ): void;
  isBypassActive(tabId?: number): boolean;
  clearTab(tabId: number): void;
}

export interface DownloadInterceptionResult {
  readonly decision: InterceptionDecision;
  readonly reason:
    | 'opt_in_disabled'
    | 'alt_bypass'
    | 'invalid_url'
    | 'drm_excluded'
    | 'suffix_not_allowed'
    | 'already_handled'
    | 'not_live'
    | 'policy_rejected'
    | 'handoff_accepted'
    | NativeHandoffOutcome;
  readonly downloadId: number;
  readonly requestId?: string;
  readonly appVersion?: string;
}

export interface DownloadInterceptorOptions {
  readonly storage: LocalStorageReadLike | null | undefined;
  readonly downloadsApi: DownloadsApiLike | null | undefined;
  readonly cookiesApi: CookiesApiLike | null | undefined;
  readonly permissionsApi: PermissionsApiLike | null | undefined;
  readonly nativeClient: NativeMessagingClient;
  readonly altBypass: AltBypassTracker;
  readonly getActiveTab?: () => Promise<ActiveTabLookupLike | null>;
  readonly getUserAgent?: () => string | undefined;
  readonly createRequestId?: () => string;
  readonly nowFn?: () => number;
}

export interface DownloadInterceptor {
  handleDownloadCreated(
    item: DownloadItemLike,
  ): Promise<DownloadInterceptionResult>;
  handleDeterminingFilename(
    item: DownloadItemLike,
  ): Promise<DownloadInterceptionResult>;
  handleDownloadChanged(delta: DownloadDeltaLike): void;
  handleDownloadErased(downloadId: number): void;
  getInFlightCount(): number;
}

interface InFlightDownload {
  readonly downloadId: number;
  readonly requestId: string;
  readonly url: string;
  live: boolean;
}

export function createAltBypassTracker(
  nowFn: () => number = Date.now,
): AltBypassTracker {
  const tabStates = new Map<number, AltTabState>();

  function isEntryActive(entry: AltTabState, now: number): boolean {
    if (entry.bypassUntil > now) {
      return true;
    }
    if (entry.altHeld && now - entry.updatedAt <= ALT_HELD_STALE_MS) {
      return true;
    }
    return false;
  }

  return {
    recordState(tabId, state) {
      if (!Number.isInteger(tabId) || tabId < 0) {
        return;
      }

      const now = nowFn();
      const existing = tabStates.get(tabId);
      const nextAltHeld = state.altHeld === true;
      let nextBypassUntil = existing?.bypassUntil ?? 0;

      if (state.clickBypass === true || nextAltHeld) {
        nextBypassUntil = Math.max(nextBypassUntil, now + ALT_RELEASE_GRACE_MS);
      } else if (existing?.altHeld === true && !nextAltHeld) {
        // Keep short grace window right after Alt release so click->onCreated race still bypasses.
        nextBypassUntil = Math.max(nextBypassUntil, now + ALT_RELEASE_GRACE_MS);
      }

      tabStates.set(tabId, {
        altHeld: nextAltHeld,
        updatedAt: now,
        bypassUntil: nextBypassUntil,
      });
    },

    isBypassActive(tabId?: number): boolean {
      const now = nowFn();

      if (typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0) {
        const entry = tabStates.get(tabId);
        return entry !== undefined && isEntryActive(entry, now);
      }

      for (const [id, entry] of tabStates.entries()) {
        if (isEntryActive(entry, now)) {
          return true;
        }
        if (now - entry.updatedAt > ALT_HELD_STALE_MS && entry.bypassUntil <= now) {
          tabStates.delete(id);
        }
      }

      return false;
    },

    clearTab(tabId: number) {
      tabStates.delete(tabId);
    },
  };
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

function extractCandidateFileName(
  item: DownloadItemLike,
  parsedUrl: URL,
): string {
  if (typeof item.filename === 'string' && item.filename.trim().length > 0) {
    const base = item.filename.split(/[\\/]/).pop()?.trim() ?? '';
    if (base.length > 0) {
      return base;
    }
  }

  const pathBase = parsedUrl.pathname.split('/').pop() ?? '';
  if (pathBase.length > 0) {
    try {
      return decodeURIComponent(pathBase);
    } catch {
      return pathBase;
    }
  }

  return '';
}

function resolveDownloadSize(item: DownloadItemLike): number | undefined {
  if (
    typeof item.fileSize === 'number' &&
    Number.isSafeInteger(item.fileSize) &&
    item.fileSize >= 0
  ) {
    return item.fileSize;
  }
  if (
    typeof item.totalBytes === 'number' &&
    Number.isSafeInteger(item.totalBytes) &&
    item.totalBytes >= 0
  ) {
    return item.totalBytes;
  }
  return undefined;
}

/**
 * Production MV3 download interceptor with explicit opt-in, Alt bypass,
 * strict UUID request correlation, live-request verification, and fail-open
 * behavior on every error path.
 *
 * Compatible with both Chromium (`onCreated` + `onDeterminingFilename` fallback)
 * and Firefox (`onCreated` only).
 */
export function createDownloadInterceptor(
  options: DownloadInterceptorOptions,
): DownloadInterceptor {
  const createId = options.createRequestId ?? generateRequestId;
  const nowFn = options.nowFn ?? Date.now;
  const inFlight = new Map<number, InFlightDownload>();
  const handledDownloadIds = new Set<number>();

  function rememberHandled(downloadId: number): void {
    handledDownloadIds.add(downloadId);
    if (handledDownloadIds.size > MAX_HANDLED_DOWNLOAD_IDS) {
      const oldest = handledDownloadIds.values().next().value;
      if (oldest !== undefined) {
        handledDownloadIds.delete(oldest);
      }
    }
  }

  async function readInterceptionConfig(): Promise<{
    readonly optIn: boolean;
    readonly allowedSuffixes: readonly string[];
  }> {
    if (!options.storage || typeof options.storage.get !== 'function') {
      return { optIn: false, allowedSuffixes: [] };
    }

    try {
      const stored = await options.storage.get([
        OPT_IN_STORAGE_KEY,
        INTERCEPT_SUFFIXES_STORAGE_KEY,
      ]);
      const optIn = decodeOptIn(stored?.[OPT_IN_STORAGE_KEY]);
      const allowedSuffixes = decodeInterceptSuffixes(
        stored?.[INTERCEPT_SUFFIXES_STORAGE_KEY],
      );
      return { optIn, allowedSuffixes };
    } catch {
      return { optIn: false, allowedSuffixes: [] };
    }
  }

  async function isDownloadStillLive(
    downloadId: number,
    entry: InFlightDownload,
  ): Promise<boolean> {
    const currentEntry = inFlight.get(downloadId);
    if (
      !currentEntry ||
      currentEntry !== entry ||
      currentEntry.requestId !== entry.requestId ||
      currentEntry.live !== true
    ) {
      return false;
    }

    if (options.downloadsApi && typeof options.downloadsApi.search === 'function') {
      try {
        const matches = await options.downloadsApi.search({ id: downloadId });
        const matched = Array.isArray(matches) ? matches[0] : undefined;
        if (!matched || matched.state !== 'in_progress') {
          entry.live = false;
          return false;
        }
      } catch {
        entry.live = false;
        return false;
      }
    }

    const afterSearch = inFlight.get(downloadId);
    return (
      afterSearch !== undefined &&
      afterSearch === entry &&
      afterSearch.requestId === entry.requestId &&
      afterSearch.live === true
    );
  }

  async function processDownload(
    item: DownloadItemLike,
    source: 'created' | 'determining_filename',
  ): Promise<DownloadInterceptionResult> {
    const downloadId = item?.id;
    if (typeof downloadId !== 'number' || !Number.isInteger(downloadId)) {
      return {
        decision: 'keep-browser',
        reason: 'invalid_url',
        downloadId: -1,
      };
    }

    if (inFlight.has(downloadId) || handledDownloadIds.has(downloadId)) {
      return {
        decision: 'keep-browser',
        reason: 'already_handled',
        downloadId,
      };
    }

    if (item.state !== undefined && item.state !== 'in_progress') {
      return {
        decision: 'keep-browser',
        reason: 'not_live',
        downloadId,
      };
    }

    const { optIn, allowedSuffixes } = await readInterceptionConfig();
    if (optIn !== true) {
      return {
        decision: 'keep-browser',
        reason: 'opt_in_disabled',
        downloadId,
      };
    }

    const rawUrl =
      typeof item.finalUrl === 'string' && item.finalUrl.length > 0
        ? item.finalUrl
        : item.url;
    const parsedUrl = parseAuthorizedHttpUrl(rawUrl);
    if (!parsedUrl) {
      return {
        decision: 'keep-browser',
        reason: 'invalid_url',
        downloadId,
      };
    }

    if (isDrmOrProtectedMusicUrl(parsedUrl)) {
      return {
        decision: 'keep-browser',
        reason: 'drm_excluded',
        downloadId,
      };
    }

    const fileName = extractCandidateFileName(item, parsedUrl);
    if (!hasAllowedInterceptSuffix(fileName, allowedSuffixes)) {
      // If triggered onCreated without a resolved filename, allow Chromium's
      // onDeterminingFilename to inspect once Content-Disposition is resolved.
      if (source === 'determining_filename' || (item.filename && item.filename.length > 0)) {
        rememberHandled(downloadId);
      }
      return {
        decision: 'keep-browser',
        reason: 'suffix_not_allowed',
        downloadId,
      };
    }

    // Resolve tab/cookie context conservatively without leaking another tab or container's store.
    const knownTabId =
      typeof item.tabId === 'number' && Number.isInteger(item.tabId) && item.tabId >= 0
        ? item.tabId
        : undefined;
    const knownCookieStoreId =
      typeof item.cookieStoreId === 'string' && item.cookieStoreId.length > 0
        ? item.cookieStoreId
        : undefined;
    const tabId = knownTabId;
    let cookieStoreId = knownCookieStoreId;
    let pageUrl =
      typeof item.referrer === 'string' && item.referrer.length > 0
        ? item.referrer
        : undefined;
    const incognito = item.incognito === true;

    if (
      knownTabId !== undefined &&
      cookieStoreId === undefined &&
      typeof options.getActiveTab === 'function'
    ) {
      try {
        const activeTab = await options.getActiveTab();
        const activeTabId =
          typeof activeTab?.id === 'number' &&
          Number.isInteger(activeTab.id) &&
          activeTab.id >= 0
            ? activeTab.id
            : undefined;
        // Only adopt active tab metadata when activeTab is verified to be the exact source tab
        // in the same incognito context; never copy a different tab/container's cookieStoreId.
        if (
          activeTab &&
          activeTabId === knownTabId &&
          Boolean(activeTab.incognito) === incognito
        ) {
          if (
            typeof activeTab.cookieStoreId === 'string' &&
            activeTab.cookieStoreId.length > 0
          ) {
            cookieStoreId = activeTab.cookieStoreId;
          }
          if (
            pageUrl === undefined &&
            typeof activeTab.url === 'string' &&
            parseAuthorizedHttpUrl(activeTab.url) !== null
          ) {
            pageUrl = activeTab.url;
          }
        }
      } catch {
        // Proceed without active tab metadata; unresolved cookie identity skips cookie forwarding.
      }
    }

    const altHeld = options.altBypass.isBypassActive(tabId);
    if (altHeld) {
      rememberHandled(downloadId);
      return {
        decision: 'keep-browser',
        reason: 'alt_bypass',
        downloadId,
      };
    }

    // Re-check deduplication after async lookups to prevent races between
    // onCreated and onDeterminingFilename on Chromium.
    if (inFlight.has(downloadId) || handledDownloadIds.has(downloadId)) {
      return {
        decision: 'keep-browser',
        reason: 'already_handled',
        downloadId,
      };
    }

    const requestId = createId();
    const entry: InFlightDownload = {
      downloadId,
      requestId,
      url: parsedUrl.href,
      live: true,
    };
    inFlight.set(downloadId, entry);
    rememberHandled(downloadId);

    try {
      let resolvedCookieStoreId = cookieStoreId;
      let canForwardCookies = true;

      if (resolvedCookieStoreId === undefined) {
        if (tabId !== undefined) {
          // Known source tabId without an explicit cookieStoreId can only be resolved
          // safely when cookiesApi.getAllCookieStores maps tabId to its exact store.
          if (typeof options.cookiesApi?.getAllCookieStores !== 'function') {
            canForwardCookies = false;
          }
        } else if (incognito) {
          // Unresolved incognito identity must never forward cookies.
          canForwardCookies = false;
        } else if (typeof options.cookiesApi?.getAllCookieStores === 'function') {
          // Without tabId or cookieStoreId (e.g., Chromium onCreated), only allow cookie
          // forwarding when a single unambiguous default non-private store exists
          // (skip when multiple Firefox containers exist and identity is unresolved).
          try {
            const stores = await options.cookiesApi.getAllCookieStores();
            const nonPrivateStores = Array.isArray(stores)
              ? stores.filter(
                  (store) =>
                    typeof store?.id === 'string' &&
                    store.id.length > 0 &&
                    !isLikelyPrivateStoreId(store.id),
                )
              : [];
            if (
              nonPrivateStores.length === 1 &&
              isDefaultNonPrivateStoreId(nonPrivateStores[0]!.id)
            ) {
              resolvedCookieStoreId = nonPrivateStores[0]!.id;
            } else {
              canForwardCookies = false;
            }
          } catch {
            canForwardCookies = false;
          }
        } else {
          canForwardCookies = false;
        }
      }

      const scopedCookies = canForwardCookies
        ? await getScopedCookiesForRequest({
            url: parsedUrl.href,
            cookiesApi: options.cookiesApi,
            permissionsApi: options.permissionsApi,
            ...(tabId !== undefined ? { tabId } : {}),
            ...(resolvedCookieStoreId !== undefined
              ? { cookieStoreId: resolvedCookieStoreId }
              : {}),
            incognito,
            nowMs: nowFn(),
          })
        : [];

      const userAgent = options.getUserAgent?.();
      const headers = buildSafeRequestHeaders({
        requestUrl: parsedUrl.href,
        ...(pageUrl !== undefined ? { pageUrl } : {}),
        ...(userAgent !== undefined ? { userAgent } : {}),
      });

      const fileSize = resolveDownloadSize(item);
      const nativeResult = await options.nativeClient.send(
        'INTERCEPT_DOWNLOAD',
        {
          url: parsedUrl.href,
          ...(pageUrl !== undefined ? { pageUrl } : {}),
          suggestedFileName: fileName,
          ...(typeof item.mime === 'string' && item.mime.length > 0
            ? { mimeType: item.mime }
            : {}),
          ...(fileSize !== undefined ? { fileSize } : {}),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(scopedCookies.length > 0 ? { cookies: scopedCookies } : {}),
        },
        { requestId },
      );

      const correlatedAcceptance =
        nativeResult.outcome === 'accepted' &&
        nativeResult.accepted === true &&
        nativeResult.response !== undefined &&
        nativeResult.response.requestId === requestId &&
        nativeResult.response.ok === true &&
        nativeResult.response.accepted === true;

      const stillLiveBeforePolicy =
        entry.live === true &&
        inFlight.get(downloadId)?.requestId === requestId;

      const acknowledgement: DesktopAcknowledgementRecord | null =
        correlatedAcceptance && stillLiveBeforePolicy
          ? {
              downloadId: String(downloadId),
              online: true,
              accepted: true,
              fresh: true,
            }
          : null;

      const decision = evaluateInterceptionPolicy({
        config: {
          optIn,
          allowedSuffixes,
        },
        download: {
          downloadId: String(downloadId),
          fileName,
          altHeld,
        },
        acknowledgement,
      });

      if (decision !== 'handoff-accepted') {
        return {
          decision: 'keep-browser',
          reason: !stillLiveBeforePolicy
            ? 'not_live'
            : correlatedAcceptance
              ? 'policy_rejected'
              : nativeResult.outcome,
          downloadId,
          requestId,
        };
      }

      const stillLive = await isDownloadStillLive(downloadId, entry);
      if (!stillLive) {
        return {
          decision: 'keep-browser',
          reason: 'not_live',
          downloadId,
          requestId,
        };
      }

      if (options.downloadsApi) {
        try {
          await options.downloadsApi.cancel(downloadId);
        } catch {
          // If cancel fails because browser already finished/erased, fail safe without throwing.
          return {
            decision: 'keep-browser',
            reason: 'not_live',
            downloadId,
            requestId,
          };
        }

        try {
          await options.downloadsApi.erase({ id: downloadId });
        } catch {
          // Non-fatal if browser already erased the cancelled item.
        }
      }

      return {
        decision: 'handoff-accepted',
        reason: 'handoff_accepted',
        downloadId,
        requestId,
        appVersion: nativeResult.response?.appVersion,
      };
    } finally {
      if (inFlight.get(downloadId) === entry) {
        inFlight.delete(downloadId);
      }
    }
  }

  return {
    handleDownloadCreated(item) {
      return processDownload(item, 'created');
    },
    handleDeterminingFilename(item) {
      return processDownload(item, 'determining_filename');
    },
    handleDownloadChanged(delta) {
      if (!delta || typeof delta.id !== 'number') {
        return;
      }
      const nextState = delta.state?.current;
      if (nextState === 'complete' || nextState === 'interrupted') {
        const entry = inFlight.get(delta.id);
        if (entry) {
          entry.live = false;
        }
      }
    },
    handleDownloadErased(downloadId) {
      const entry = inFlight.get(downloadId);
      if (entry) {
        entry.live = false;
      }
      handledDownloadIds.delete(downloadId);
    },
    getInFlightCount() {
      return inFlight.size;
    },
  };
}
