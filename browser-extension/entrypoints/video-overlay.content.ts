import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import type { ExtensionRuntimeMessage } from '../utils/background-controller';
import {
  createVideoOverlayController,
  type VideoElementLike,
} from '../utils/video-overlay-controller';

function sendRuntimeMessage(message: ExtensionRuntimeMessage): Promise<unknown> {
  return Promise.resolve(browser.runtime.sendMessage(message));
}

function isVideoDomElementVisible(video: VideoElementLike): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return true;
  }

  const style = window.getComputedStyle(video as unknown as Element);
  if (!style) {
    return true;
  }

  return (
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    Number(style.opacity || '1') > 0
  );
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  runAt: 'document_idle',
  main(ctx) {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return;
    }

    const reportAltState = (altHeld: boolean, clickBypass = false): void => {
      void sendRuntimeMessage({
        type: 'VELOCITYDM_ALT_STATE',
        altHeld,
        ...(clickBypass ? { clickBypass: true } : {}),
      }).catch(() => {
        // Ignore transient background wake errors.
      });
    };

    let lastReportedAlt = false;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Alt' || event.altKey) {
        if (!lastReportedAlt) {
          lastReportedAlt = true;
          reportAltState(true);
        }
      }
    };

    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.key === 'Alt' || !event.altKey) {
        if (lastReportedAlt) {
          lastReportedAlt = false;
          reportAltState(false);
        }
      }
    };

    const onPointerEvent = (event: MouseEvent): void => {
      if (event.altKey) {
        lastReportedAlt = true;
        reportAltState(true, true);
      }
    };

    const onWindowBlur = (): void => {
      if (lastReportedAlt) {
        lastReportedAlt = false;
        reportAltState(false);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('mousedown', onPointerEvent, true);
    window.addEventListener('click', onPointerEvent, true);
    window.addEventListener('blur', onWindowBlur);

    const mountHostContainer = document.createElement('div');
    mountHostContainer.setAttribute('data-velocitydm-overlay-root', 'true');
    mountHostContainer.style.position = 'fixed';
    mountHostContainer.style.top = '16px';
    mountHostContainer.style.right = '16px';
    mountHostContainer.style.zIndex = '2147483647';
    mountHostContainer.style.display = 'flex';
    mountHostContainer.style.flexDirection = 'column';
    mountHostContainer.style.gap = '8px';
    mountHostContainer.style.pointerEvents = 'auto';

    const rootTarget = document.body ?? document.documentElement;
    if (rootTarget) {
      rootTarget.appendChild(mountHostContainer);
    }

    const cwsCompliant =
      (import.meta as unknown as { env?: Record<string, string | undefined> })
        .env?.VITE_CWS_COMPLIANT === 'true';

    const controller = createVideoOverlayController({
      container: mountHostContainer,
      pageUrl: window.location.href,
      pageTitle: document.title,
      runtime: {
        sendMessage: sendRuntimeMessage,
      },
      getVideos: () =>
        Array.from(document.querySelectorAll('video')) as unknown as VideoElementLike[],
      cwsCompliant,
      isElementVisible: isVideoDomElementVisible,
    });

    let refreshTimer: number | undefined;
    const scheduleRefresh = (): void => {
      if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer);
      }
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        void controller.refresh();
      }, 150);
    };

    const observedVideos = new WeakSet<Element>();
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        scheduleRefresh();
      });
    }

    const observeCurrentVideos = (): void => {
      if (!resizeObserver) {
        return;
      }
      for (const video of document.querySelectorAll('video')) {
        if (!observedVideos.has(video)) {
          observedVideos.add(video);
          resizeObserver.observe(video);
        }
      }
    };

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver === 'function' && document.documentElement) {
      mutationObserver = new MutationObserver(() => {
        observeCurrentVideos();
        scheduleRefresh();
      });
      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'hidden', 'style', 'class'],
      });
    }

    observeCurrentVideos();
    void controller.refresh();

    const onMediaEvent = (): void => {
      scheduleRefresh();
    };
    document.addEventListener('loadedmetadata', onMediaEvent, true);
    document.addEventListener('playing', onMediaEvent, true);

    ctx.onInvalidated(() => {
      if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer);
        refreshTimer = undefined;
      }
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('mousedown', onPointerEvent, true);
      window.removeEventListener('click', onPointerEvent, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('loadedmetadata', onMediaEvent, true);
      document.removeEventListener('playing', onMediaEvent, true);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      controller.dispose();
      mountHostContainer.remove();
    });
  },
});
