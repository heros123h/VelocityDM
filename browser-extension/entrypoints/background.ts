import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import {
  createBackgroundController,
  type MessageSenderLike,
} from '../utils/background-controller';
import type {
  ActiveTabLookupLike,
  DownloadDeltaLike,
  DownloadItemLike,
  DownloadsApiLike,
  LocalStorageReadLike,
} from '../utils/download-interceptor';
import type {
  BadgeActionLike,
  SessionStorageLike,
  WebRequestHeadersDetailsLike,
} from '../utils/media-discovery';
import {
  createNativeMessagingClient,
  type NativeRuntimeLike,
} from '../utils/native-messaging';
import type {
  CookiesApiLike,
  PermissionsApiLike,
} from '../utils/scoped-cookies';

interface DeterminingFilenameEventLike {
  addListener(
    callback: (
      item: DownloadItemLike,
      suggest: () => void,
    ) => boolean | void,
  ): void;
}

export default defineBackground(() => {
  const runtimeApi = browser.runtime as unknown as NativeRuntimeLike;
  const nativeClient = createNativeMessagingClient(runtimeApi);

  const localStorageApi = (browser.storage?.local ??
    null) as unknown as LocalStorageReadLike | null;
  const sessionStorageApi = ((
    browser.storage as unknown as { session?: SessionStorageLike }
  )?.session ?? null);
  const downloadsApi = (browser.downloads ??
    null) as unknown as DownloadsApiLike | null;
  const cookiesApi = (browser.cookies ??
    null) as unknown as CookiesApiLike | null;
  const permissionsApi = (browser.permissions ??
    null) as unknown as PermissionsApiLike | null;
  const actionApi = (browser.action ??
    null) as unknown as BadgeActionLike | null;

  const getActiveTab = async (): Promise<ActiveTabLookupLike | null> => {
    try {
      const tabs = await browser.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      const active = tabs[0] as unknown as ActiveTabLookupLike | undefined;
      return active ?? null;
    } catch {
      return null;
    }
  };

  const controller = createBackgroundController({
    localStorage: localStorageApi,
    sessionStorage: sessionStorageApi,
    downloadsApi,
    cookiesApi,
    permissionsApi,
    actionApi,
    nativeClient,
    getActiveTab,
    getUserAgent: () =>
      typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
  });

  if (browser.downloads?.onCreated) {
    browser.downloads.onCreated.addListener((item) => {
      void controller.downloadInterceptor.handleDownloadCreated(
        item as unknown as DownloadItemLike,
      );
    });
  }

  // Chromium supports onDeterminingFilename for Content-Disposition filenames;
  // Firefox relies on onCreated above.
  const determiningFilenameEvent = (
    browser.downloads as unknown as {
      onDeterminingFilename?: DeterminingFilenameEventLike;
    }
  )?.onDeterminingFilename;

  if (determiningFilenameEvent) {
    determiningFilenameEvent.addListener((item, suggest) => {
      void controller.downloadInterceptor
        .handleDeterminingFilename(item)
        .finally(() => {
          try {
            suggest();
          } catch {
            // Ignore if download was already cancelled or finalized.
          }
        });
      return true;
    });
  }

  if (browser.downloads?.onChanged) {
    browser.downloads.onChanged.addListener((delta) => {
      controller.downloadInterceptor.handleDownloadChanged(
        delta as unknown as DownloadDeltaLike,
      );
    });
  }

  if (browser.downloads?.onErased) {
    browser.downloads.onErased.addListener((downloadId) => {
      controller.downloadInterceptor.handleDownloadErased(downloadId);
    });
  }

  if (browser.webRequest?.onHeadersReceived) {
    browser.webRequest.onHeadersReceived.addListener(
      (details) => {
        void controller.mediaDiscovery.inspectResponseHeaders(
          details as unknown as WebRequestHeadersDetailsLike,
        );
        return undefined;
      },
      { urls: ['http://*/*', 'https://*/*'] },
      ['responseHeaders'],
    );
  }

  if (browser.tabs?.onRemoved) {
    browser.tabs.onRemoved.addListener((tabId) => {
      void controller.handleTabRemoved(tabId);
    });
  }

  if (browser.tabs?.onUpdated) {
    browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
      void controller.handleTabUpdated(tabId, {
        ...(typeof changeInfo.url === 'string' ? { url: changeInfo.url } : {}),
        ...(typeof changeInfo.status === 'string'
          ? { status: changeInfo.status }
          : {}),
      });
    });
  }

  if (browser.runtime?.onMessage) {
    browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
      void controller
        .handleRuntimeMessage(message, sender as unknown as MessageSenderLike)
        .then(
          (response) => {
            sendResponse(response);
          },
          () => {
            sendResponse({ ok: false });
          },
        );
      return true;
    });
  }
});
