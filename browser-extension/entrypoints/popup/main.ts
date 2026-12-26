import { browser } from 'wxt/browser';
import type {
  ExtensionRuntimeMessage,
  StatusMessageResponse,
} from '../../utils/background-controller';
import { parseAuthorizedHttpUrl } from '../../utils/scoped-cookies';
import { decodeOptIn, OPT_IN_STORAGE_KEY } from '../../utils/settings';

export interface PassivePopupStatus {
  readonly heading: string;
  readonly detail: string;
}

export interface OptInStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface PopupRuntime {
  sendMessage(message: ExtensionRuntimeMessage): Promise<unknown>;
}

export interface PopupPermissions {
  contains(permissions: { readonly origins: readonly string[] }): Promise<boolean>;
  request(permissions: { readonly origins: readonly string[] }): Promise<boolean>;
}

export interface PopupTabInfo {
  readonly id?: number;
  readonly url?: string;
}

export const POPUP_STATUS: PassivePopupStatus = {
  heading: 'Desktop app offline',
  detail:
    'VelocityDM desktop host (org.velocitydm.nmh) is unavailable. Browser downloads fail open and remain unaffected.',
};

export const OPT_IN_MESSAGES = {
  on: 'Opt-in is On. Matching downloads hand off to VelocityDM when desktop is connected (hold Alt to bypass).',
  off: 'Opt-in is Off. Browser downloads remain unaffected.',
  readError:
    'Local storage unavailable. Opt-in is off and disabled; browser downloads are unaffected.',
  writeError:
    'Could not save preference locally. Opt-in is off and disabled; browser downloads are unaffected.',
} as const;

function getDefaultStorage(): OptInStorage | null {
  try {
    const area = browser?.storage?.local;
    if (!area || typeof area.get !== 'function' || typeof area.set !== 'function') {
      return null;
    }
    return {
      get: (key: string) => area.get(key) as Promise<Record<string, unknown>>,
      set: (items: Record<string, unknown>) => area.set(items),
    };
  } catch {
    return null;
  }
}

function getDefaultRuntime(): PopupRuntime | null {
  try {
    if (!browser?.runtime || typeof browser.runtime.sendMessage !== 'function') {
      return null;
    }
    return {
      sendMessage: (message: ExtensionRuntimeMessage) =>
        Promise.resolve(browser.runtime.sendMessage(message)),
    };
  } catch {
    return null;
  }
}

function getDefaultPermissions(): PopupPermissions | null {
  try {
    if (
      !browser?.permissions ||
      typeof browser.permissions.contains !== 'function' ||
      typeof browser.permissions.request !== 'function'
    ) {
      return null;
    }
    return {
      contains: (p) => browser.permissions.contains({ origins: [...p.origins] }),
      request: (p) => browser.permissions.request({ origins: [...p.origins] }),
    };
  } catch {
    return null;
  }
}

async function getDefaultActiveTab(): Promise<PopupTabInfo | null> {
  try {
    if (!browser?.tabs || typeof browser.tabs.query !== 'function') {
      return null;
    }
    const tabs = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    const first = tabs[0];
    return first ? { id: first.id, url: first.url } : null;
  } catch {
    return null;
  }
}

function setStatusMessage(
  element: HTMLElement | null,
  message: string,
  isError: boolean,
): void {
  if (!element) {
    return;
  }
  element.textContent = message;
  element.classList.toggle('setting-status--error', isError);
}

function failClosed(
  checkbox: HTMLInputElement,
  statusEl: HTMLElement | null,
  message: string,
): void {
  checkbox.checked = false;
  checkbox.disabled = true;
  setStatusMessage(statusEl, message, true);
}

function formatMediaSummary(count: number): string {
  const safe = Number.isInteger(count) && count > 0 ? count : 0;
  return safe === 1
    ? '1 video candidate on this tab'
    : `${safe} video candidates on this tab`;
}

export async function initPopup(
  doc: Document = document,
  win: Window = window,
  storage: OptInStorage | null = getDefaultStorage(),
  runtime: PopupRuntime | null = getDefaultRuntime(),
  permissions: PopupPermissions | null = getDefaultPermissions(),
  getActiveTab: () => Promise<PopupTabInfo | null> = getDefaultActiveTab,
): Promise<void> {
  const heading = doc.getElementById('status-heading');
  const detail = doc.getElementById('status-detail');
  const indicator = doc.getElementById('status-indicator');
  const mediaSummary = doc.getElementById('media-summary');
  const grantSiteButton = doc.getElementById(
    'grant-site-access',
  ) as HTMLButtonElement | null;

  const setOfflineStatus = (): void => {
    if (heading) {
      heading.textContent = POPUP_STATUS.heading;
    }
    if (detail) {
      detail.textContent = POPUP_STATUS.detail;
    }
    if (indicator) {
      indicator.classList.remove('status-indicator--connected');
    }
  };

  setOfflineStatus();

  const closeButton = doc.getElementById('close-popup');
  if (closeButton) {
    closeButton.addEventListener('click', () => {
      win.close();
    });
  }

  doc.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      win.close();
    }
  });

  const activeTab = await getActiveTab();

  // Check optional site host permission for Firefox MV3 / restricted Chromium profiles.
  if (grantSiteButton && permissions && activeTab?.url) {
    const parsedTabUrl = parseAuthorizedHttpUrl(activeTab.url);
    if (parsedTabUrl) {
      const originPattern = `${parsedTabUrl.origin}/*`;
      try {
        const alreadyGranted = await permissions.contains({
          origins: [originPattern],
        });
        if (!alreadyGranted) {
          grantSiteButton.hidden = false;
          grantSiteButton.addEventListener('click', () => {
            void permissions
              .request({ origins: [originPattern] })
              .then((granted) => {
                if (granted) {
                  grantSiteButton.hidden = true;
                }
              })
              .catch(() => {
                // Keep button visible if permission request failed or was denied.
              });
          });
        }
      } catch {
        // Ignore permission query errors.
      }
    }
  }

  if (runtime) {
    try {
      const statusResponse = (await runtime.sendMessage({
        type: 'VELOCITYDM_GET_STATUS',
        ...(typeof activeTab?.id === 'number' ? { tabId: activeTab.id } : {}),
      })) as StatusMessageResponse | undefined;

      if (statusResponse && statusResponse.connected === true) {
        const version =
          typeof statusResponse.appVersion === 'string' &&
          statusResponse.appVersion.length > 0
            ? ` (v${statusResponse.appVersion})`
            : '';
        if (heading) {
          heading.textContent = `Connected${version}`;
        }
        if (detail) {
          detail.textContent =
            'Connected locally to VelocityDM via org.velocitydm.nmh.';
        }
        if (indicator) {
          indicator.classList.add('status-indicator--connected');
        }
      }

      if (mediaSummary && typeof statusResponse?.mediaCount === 'number') {
        mediaSummary.textContent = formatMediaSummary(statusResponse.mediaCount);
      }
    } catch {
      setOfflineStatus();
    }
  }

  const checkboxEl = doc.getElementById('opt-in-checkbox') as HTMLInputElement | null;
  const statusEl = doc.getElementById('opt-in-status');
  if (!checkboxEl) {
    return;
  }

  checkboxEl.checked = false;
  checkboxEl.disabled = true;

  if (!storage) {
    failClosed(checkboxEl, statusEl, OPT_IN_MESSAGES.readError);
    return;
  }

  try {
    const stored = await storage.get(OPT_IN_STORAGE_KEY);
    const rawValue =
      stored &&
      typeof stored === 'object' &&
      Object.prototype.hasOwnProperty.call(stored, OPT_IN_STORAGE_KEY)
        ? stored[OPT_IN_STORAGE_KEY]
        : undefined;
    const optedIn = decodeOptIn(rawValue);
    checkboxEl.checked = optedIn;
    checkboxEl.disabled = false;
    setStatusMessage(statusEl, optedIn ? OPT_IN_MESSAGES.on : OPT_IN_MESSAGES.off, false);
  } catch {
    failClosed(checkboxEl, statusEl, OPT_IN_MESSAGES.readError);
    return;
  }

  let isWriting = false;
  let hasPendingWrite = false;
  let pendingValue = false;

  const flushWrites = async (): Promise<void> => {
    if (isWriting) {
      return;
    }

    isWriting = true;
    try {
      while (hasPendingWrite) {
        const nextValue = pendingValue;
        hasPendingWrite = false;

        try {
          await storage.set({ [OPT_IN_STORAGE_KEY]: nextValue });
          if (hasPendingWrite) {
            continue;
          }
          checkboxEl.checked = nextValue;
          setStatusMessage(
            statusEl,
            nextValue ? OPT_IN_MESSAGES.on : OPT_IN_MESSAGES.off,
            false,
          );
        } catch {
          if (hasPendingWrite) {
            continue;
          }
          failClosed(checkboxEl, statusEl, OPT_IN_MESSAGES.writeError);
          return;
        }
      }
    } finally {
      isWriting = false;
    }
  };

  checkboxEl.addEventListener('change', () => {
    if (checkboxEl.disabled) {
      return;
    }

    pendingValue = decodeOptIn(checkboxEl.checked);
    hasPendingWrite = true;
    void flushWrites();
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        void initPopup();
      },
      { once: true },
    );
  } else {
    void initPopup();
  }
}
