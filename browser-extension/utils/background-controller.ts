import {
  createAltBypassTracker,
  createDownloadInterceptor,
  type ActiveTabLookupLike,
  type AltBypassTracker,
  type DownloadInterceptor,
  type DownloadsApiLike,
  type LocalStorageReadLike,
} from './download-interceptor.ts';
import {
  createMediaDiscoveryStore,
  type BadgeActionLike,
  type DiscoveredMediaCandidate,
  type MediaDiscoveryStore,
  type SessionStorageLike,
} from './media-discovery.ts';
import type {
  NativeHandoffOutcome,
  NativeMessagingClient,
} from './native-messaging.ts';
import {
  buildSafeRequestHeaders,
  getScopedCookiesForRequest,
  isDrmOrProtectedMusicUrl,
  parseAuthorizedHttpUrl,
  type CookiesApiLike,
  type PermissionsApiLike,
} from './scoped-cookies.ts';
import { decodeOptIn, OPT_IN_STORAGE_KEY } from './settings.ts';

export type ExtensionRuntimeMessage =
  | { readonly type: 'VELOCITYDM_PING' }
  | { readonly type: 'VELOCITYDM_GET_STATUS'; readonly tabId?: number }
  | {
      readonly type: 'VELOCITYDM_ALT_STATE';
      readonly altHeld: boolean;
      readonly clickBypass?: boolean;
    }
  | { readonly type: 'VELOCITYDM_GET_TAB_MEDIA' }
  | {
      readonly type: 'VELOCITYDM_PANEL_DOWNLOAD';
      readonly kind: 'DOWNLOAD_MEDIA_STREAM' | 'DOWNLOAD_SOCIAL_VIDEO';
      readonly url: string;
      readonly pageUrl?: string;
      readonly pageTitle?: string;
      readonly suggestedFileName?: string;
      readonly mimeType?: string;
      readonly fileSize?: number;
    };

export interface MessageSenderTabLike {
  readonly id?: number;
  readonly url?: string;
  readonly title?: string;
  readonly incognito?: boolean;
  readonly cookieStoreId?: string;
}

export interface MessageSenderLike {
  readonly tab?: MessageSenderTabLike;
  readonly url?: string;
}

export interface PingMessageResponse {
  readonly ok: boolean;
  readonly connected: boolean;
  readonly outcome: NativeHandoffOutcome;
  readonly appVersion?: string;
}

export interface StatusMessageResponse {
  readonly ok: boolean;
  readonly optIn: boolean;
  readonly connected: boolean;
  readonly outcome: NativeHandoffOutcome;
  readonly appVersion?: string;
  readonly mediaCount: number;
}

export interface TabMediaMessageResponse {
  readonly ok: boolean;
  readonly candidates: readonly DiscoveredMediaCandidate[];
}

export interface PanelDownloadMessageResponse {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly outcome: NativeHandoffOutcome | 'unauthorized_sender' | 'drm_excluded';
  readonly requestId?: string;
  readonly appVersion?: string;
}

export interface BackgroundControllerDeps {
  readonly localStorage: LocalStorageReadLike | null | undefined;
  readonly sessionStorage?: SessionStorageLike | null;
  readonly downloadsApi: DownloadsApiLike | null | undefined;
  readonly cookiesApi: CookiesApiLike | null | undefined;
  readonly permissionsApi: PermissionsApiLike | null | undefined;
  readonly actionApi?: BadgeActionLike | null;
  readonly nativeClient: NativeMessagingClient;
  readonly getActiveTab?: () => Promise<ActiveTabLookupLike | null>;
  readonly getUserAgent?: () => string | undefined;
  readonly createRequestId?: () => string;
  readonly nowFn?: () => number;
}

export interface BackgroundController {
  readonly altBypass: AltBypassTracker;
  readonly mediaDiscovery: MediaDiscoveryStore;
  readonly downloadInterceptor: DownloadInterceptor;
  handleRuntimeMessage(
    message: unknown,
    sender: MessageSenderLike,
  ): Promise<unknown>;
  handleTabRemoved(tabId: number): Promise<void>;
  handleTabUpdated(
    tabId: number,
    changeInfo: { readonly url?: string; readonly status?: string },
  ): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ALLOWED_PANEL_MEDIA_EXT_RE =
  /\.(?:m3u8|mpd|mp4|webm|m4v|mov|mkv|ogv)$/i;

function normalizeUrlWithoutFragment(rawUrl: string): string | null {
  const parsed = parseAuthorizedHttpUrl(rawUrl);
  if (!parsed) {
    return null;
  }
  const copy = new URL(parsed.href);
  copy.hash = '';
  return copy.href;
}

function isPermittedPanelMediaUrl(
  parsedTarget: URL,
  normalizedTarget: string,
  discoveredCandidates: readonly DiscoveredMediaCandidate[],
): boolean {
  if (discoveredCandidates.some((candidate) => candidate.url === normalizedTarget)) {
    return true;
  }
  return ALLOWED_PANEL_MEDIA_EXT_RE.test(parsedTarget.pathname);
}

export function createBackgroundController(
  deps: BackgroundControllerDeps,
): BackgroundController {
  const nowFn = deps.nowFn ?? Date.now;
  const altBypass = createAltBypassTracker(nowFn);

  const mediaDiscovery = createMediaDiscoveryStore({
    permissionsApi: deps.permissionsApi,
    sessionStorage: deps.sessionStorage,
    actionApi: deps.actionApi,
    nowFn,
  });

  const downloadInterceptor = createDownloadInterceptor({
    storage: deps.localStorage,
    downloadsApi: deps.downloadsApi,
    cookiesApi: deps.cookiesApi,
    permissionsApi: deps.permissionsApi,
    nativeClient: deps.nativeClient,
    altBypass,
    getActiveTab: deps.getActiveTab,
    getUserAgent: deps.getUserAgent,
    createRequestId: deps.createRequestId,
    nowFn,
  });

  async function readOptIn(): Promise<boolean> {
    if (!deps.localStorage || typeof deps.localStorage.get !== 'function') {
      return false;
    }
    try {
      const stored = await deps.localStorage.get(OPT_IN_STORAGE_KEY);
      return decodeOptIn(stored?.[OPT_IN_STORAGE_KEY]);
    } catch {
      return false;
    }
  }

  async function handlePanelDownload(
    message: Record<string, unknown>,
    sender: MessageSenderLike,
  ): Promise<PanelDownloadMessageResponse> {
    const senderTab = sender?.tab;
    const tabId = senderTab?.id;
    if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
      return {
        ok: false,
        accepted: false,
        outcome: 'unauthorized_sender',
      };
    }

    const kind = message.kind;
    if (kind !== 'DOWNLOAD_MEDIA_STREAM' && kind !== 'DOWNLOAD_SOCIAL_VIDEO') {
      return {
        ok: false,
        accepted: false,
        outcome: 'invalid_request',
      };
    }

    const parsedTargetUrl = parseAuthorizedHttpUrl(message.url);
    if (!parsedTargetUrl) {
      return {
        ok: false,
        accepted: false,
        outcome: 'invalid_request',
      };
    }

    if (isDrmOrProtectedMusicUrl(parsedTargetUrl)) {
      return {
        ok: false,
        accepted: false,
        outcome: 'drm_excluded',
      };
    }

    const senderTabUrl =
      typeof senderTab?.url === 'string'
        ? normalizeUrlWithoutFragment(senderTab.url)
        : null;
    const normalizedTarget = normalizeUrlWithoutFragment(parsedTargetUrl.href);

    if (kind === 'DOWNLOAD_SOCIAL_VIDEO') {
      if (senderTabUrl === null || normalizedTarget !== senderTabUrl) {
        return {
          ok: false,
          accepted: false,
          outcome: 'unauthorized_sender',
        };
      }
    } else {
      const discovered = await mediaDiscovery.getTabCandidates(tabId);
      if (
        normalizedTarget === null ||
        !isPermittedPanelMediaUrl(parsedTargetUrl, normalizedTarget, discovered)
      ) {
        return {
          ok: false,
          accepted: false,
          outcome: 'unauthorized_sender',
        };
      }
    }

    const pageUrl =
      senderTabUrl ??
      (typeof message.pageUrl === 'string' &&
      parseAuthorizedHttpUrl(message.pageUrl) !== null
        ? message.pageUrl
        : undefined);

    const pageTitle =
      typeof senderTab?.title === 'string' && senderTab.title.trim().length > 0
        ? senderTab.title.trim()
        : typeof message.pageTitle === 'string' && message.pageTitle.trim().length > 0
          ? message.pageTitle.trim()
          : undefined;

    const scopedCookies = await getScopedCookiesForRequest({
      url: parsedTargetUrl.href,
      cookiesApi: deps.cookiesApi,
      permissionsApi: deps.permissionsApi,
      tabId,
      ...(senderTab?.cookieStoreId !== undefined
        ? { cookieStoreId: senderTab.cookieStoreId }
        : {}),
      incognito: senderTab?.incognito === true,
      nowMs: nowFn(),
    });

    const userAgent = deps.getUserAgent?.();
    const headers = buildSafeRequestHeaders({
      requestUrl: parsedTargetUrl.href,
      ...(pageUrl !== undefined ? { pageUrl } : {}),
      ...(userAgent !== undefined ? { userAgent } : {}),
    });

    const suggestedFileName =
      typeof message.suggestedFileName === 'string' &&
      message.suggestedFileName.trim().length > 0
        ? message.suggestedFileName.trim()
        : undefined;
    const mimeType =
      typeof message.mimeType === 'string' && message.mimeType.trim().length > 0
        ? message.mimeType.trim()
        : undefined;
    const fileSize =
      typeof message.fileSize === 'number' &&
      Number.isSafeInteger(message.fileSize) &&
      message.fileSize >= 0
        ? message.fileSize
        : undefined;

    const nativeResult = await deps.nativeClient.send(kind, {
      url: parsedTargetUrl.href,
      ...(pageUrl !== undefined ? { pageUrl } : {}),
      ...(pageTitle !== undefined ? { pageTitle } : {}),
      ...(suggestedFileName !== undefined ? { suggestedFileName } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(fileSize !== undefined ? { fileSize } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(scopedCookies.length > 0 ? { cookies: scopedCookies } : {}),
    });

    return {
      ok: nativeResult.outcome === 'accepted' && nativeResult.accepted === true,
      accepted: nativeResult.accepted,
      outcome: nativeResult.outcome,
      requestId: nativeResult.requestId,
      ...(nativeResult.response?.appVersion !== undefined
        ? { appVersion: nativeResult.response.appVersion }
        : {}),
    };
  }

  async function handleRuntimeMessage(
    message: unknown,
    sender: MessageSenderLike,
  ): Promise<unknown> {
    if (!isPlainObject(message) || typeof message.type !== 'string') {
      return { ok: false };
    }

    switch (message.type) {
      case 'VELOCITYDM_PING': {
        const result = await deps.nativeClient.ping();
        const response: PingMessageResponse = {
          ok: result.outcome === 'accepted' && result.accepted === true,
          connected: result.outcome === 'accepted' && result.accepted === true,
          outcome: result.outcome,
          ...(result.response?.appVersion !== undefined
            ? { appVersion: result.response.appVersion }
            : {}),
        };
        return response;
      }

      case 'VELOCITYDM_GET_STATUS': {
        const [optIn, pingResult] = await Promise.all([
          readOptIn(),
          deps.nativeClient.ping(),
        ]);

        let targetTabId =
          typeof message.tabId === 'number' &&
          Number.isInteger(message.tabId) &&
          message.tabId >= 0
            ? message.tabId
            : sender?.tab?.id;

        if (targetTabId === undefined && typeof deps.getActiveTab === 'function') {
          try {
            const active = await deps.getActiveTab();
            if (typeof active?.id === 'number' && active.id >= 0) {
              targetTabId = active.id;
            }
          } catch {
            // Ignore active tab lookup failures.
          }
        }

        const candidates =
          targetTabId !== undefined
            ? await mediaDiscovery.getTabCandidates(targetTabId)
            : [];

        const response: StatusMessageResponse = {
          ok: true,
          optIn,
          connected:
            pingResult.outcome === 'accepted' && pingResult.accepted === true,
          outcome: pingResult.outcome,
          ...(pingResult.response?.appVersion !== undefined
            ? { appVersion: pingResult.response.appVersion }
            : {}),
          mediaCount: candidates.length,
        };
        return response;
      }

      case 'VELOCITYDM_ALT_STATE': {
        const tabId = sender?.tab?.id;
        if (typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0) {
          altBypass.recordState(tabId, {
            altHeld: message.altHeld === true,
            clickBypass: message.clickBypass === true,
          });
        }
        return { ok: true };
      }

      case 'VELOCITYDM_GET_TAB_MEDIA': {
        const tabId = sender?.tab?.id;
        if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
          const empty: TabMediaMessageResponse = { ok: false, candidates: [] };
          return empty;
        }
        const candidates = await mediaDiscovery.getTabCandidates(tabId);
        const response: TabMediaMessageResponse = {
          ok: true,
          candidates,
        };
        return response;
      }

      case 'VELOCITYDM_PANEL_DOWNLOAD':
        return handlePanelDownload(message, sender);

      default:
        return { ok: false };
    }
  }

  async function handleTabRemoved(tabId: number): Promise<void> {
    altBypass.clearTab(tabId);
    await mediaDiscovery.clearTab(tabId);
  }

  async function handleTabUpdated(
    tabId: number,
    changeInfo: { readonly url?: string; readonly status?: string },
  ): Promise<void> {
    await mediaDiscovery.handleTabUpdated(tabId, changeInfo);
  }

  return {
    altBypass,
    mediaDiscovery,
    downloadInterceptor,
    handleRuntimeMessage,
    handleTabRemoved,
    handleTabUpdated,
  };
}
