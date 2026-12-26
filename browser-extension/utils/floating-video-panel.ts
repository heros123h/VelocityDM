export const FLOATING_VIDEO_PANEL_LABEL = 'VelocityDM Video Panel';
export const FLOATING_VIDEO_PANEL_MAX_CANDIDATES = 99;
export const FLOATING_VIDEO_PANEL_MAX_VISIBLE_ACTIONS = 4;

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const MAX_ACTION_LABEL_LENGTH = 64;

export interface PanelShadowRootLike {
  readonly mode: 'open' | 'closed';
  appendChild(child: PanelElementLike): PanelElementLike;
}

export interface PanelElementLike {
  textContent: string | null;
  appendChild(child: PanelElementLike): PanelElementLike;
  remove(): void;
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'click', listener: () => void): void;
  removeEventListener(type: 'click', listener: () => void): void;
  attachShadow(init: { mode: 'closed' }): PanelShadowRootLike;
}

export interface PanelDocumentLike {
  createElement(tagName: string): PanelElementLike;
}

export interface PanelContainerLike {
  readonly ownerDocument: PanelDocumentLike | null;
  appendChild(child: PanelElementLike): PanelElementLike;
  removeChild(child: PanelElementLike): PanelElementLike;
}

export interface FloatingVideoPanelActionItem {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly kind: 'DOWNLOAD_MEDIA_STREAM' | 'DOWNLOAD_SOCIAL_VIDEO';
  readonly suggestedFileName?: string;
  readonly mimeType?: string;
  readonly fileSize?: number;
}

export interface FloatingVideoPanelDownloadResult {
  readonly accepted: boolean;
  readonly appVersion?: string;
  readonly outcome?: string;
}

export interface FloatingVideoPanelInteractiveOptions {
  readonly items?: readonly FloatingVideoPanelActionItem[];
  readonly onDownload?: (
    item: FloatingVideoPanelActionItem,
  ) => Promise<FloatingVideoPanelDownloadResult> | FloatingVideoPanelDownloadResult;
  readonly onDismiss?: () => void;
  readonly maxVisibleActions?: number;
}

export interface NativeFloatingVideoPanelOptions
  extends FloatingVideoPanelInteractiveOptions {
  container: Element;
  candidateCount: number;
}

export interface PanelLikeFloatingVideoPanelOptions
  extends FloatingVideoPanelInteractiveOptions {
  container: PanelContainerLike;
  candidateCount: number;
}

export interface MountFloatingVideoPanelOptions
  extends FloatingVideoPanelInteractiveOptions {
  container: Element | PanelContainerLike;
  candidateCount: number;
}

export type FloatingVideoPanelCleanup = () => void;

interface PanelShadowRootContract<TElement> {
  readonly mode: 'open' | 'closed';
  appendChild(child: TElement): unknown;
}

interface PanelElementContract<
  TElement,
  TShadowRoot extends PanelShadowRootContract<TElement>,
> {
  textContent: string | null;
  appendChild(child: TElement): unknown;
  remove(): void;
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'click', listener: () => void): void;
  removeEventListener(type: 'click', listener: () => void): void;
  attachShadow(init: { mode: 'closed' }): TShadowRoot;
}

interface PanelDocumentContract<
  TElement extends PanelElementContract<TElement, TShadowRoot>,
  TShadowRoot extends PanelShadowRootContract<TElement>,
> {
  createElement(tagName: string): TElement;
}

interface PanelContainerContract<
  TElement extends PanelElementContract<TElement, TShadowRoot>,
  TShadowRoot extends PanelShadowRootContract<TElement>,
> {
  readonly ownerDocument: PanelDocumentContract<TElement, TShadowRoot> | null;
  appendChild(child: TElement): unknown;
}

const DISMISS_BUTTON_TEXT = 'Dismiss';
const DISMISS_BUTTON_ARIA_LABEL = 'Dismiss panel';

const PANEL_STYLE_TEXT = [
  ':host {',
  '  all: initial;',
  '  display: block;',
  '  font-family: system-ui, -apple-system, sans-serif;',
  '  font-size: 13px;',
  '  line-height: 1.4;',
  '  color: #111827;',
  '}',
  '.panel {',
  '  display: inline-flex;',
  '  flex-wrap: wrap;',
  '  align-items: center;',
  '  gap: 8px;',
  '  padding: 6px 10px;',
  '  border: 1px solid #d1d5db;',
  '  border-radius: 8px;',
  '  background: #ffffff;',
  '  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.16);',
  '}',
  '.title {',
  '  font-weight: 600;',
  '}',
  '.status {',
  '  color: #374151;',
  '}',
  '.actions {',
  '  display: inline-flex;',
  '  flex-wrap: wrap;',
  '  gap: 6px;',
  '}',
  '.action {',
  '  border: 1px solid #0369a1;',
  '  border-radius: 4px;',
  '  background: #0284c7;',
  '  color: #ffffff;',
  '  padding: 2px 8px;',
  '  font: inherit;',
  '  font-weight: 600;',
  '  cursor: pointer;',
  '}',
  '.action[aria-disabled="true"] {',
  '  opacity: 0.6;',
  '  cursor: wait;',
  '}',
  '.dismiss {',
  '  border: 1px solid #d1d5db;',
  '  border-radius: 4px;',
  '  background: #f9fafb;',
  '  color: #111827;',
  '  padding: 2px 8px;',
  '  font: inherit;',
  '  cursor: pointer;',
  '}',
].join('\n');

function normalizeCandidateCount(candidateCount: number): number {
  if (typeof candidateCount !== 'number' || !Number.isFinite(candidateCount)) {
    return 0;
  }

  if (candidateCount <= 0) {
    return 0;
  }

  const floored = Math.floor(candidateCount);
  if (floored >= FLOATING_VIDEO_PANEL_MAX_CANDIDATES) {
    return FLOATING_VIDEO_PANEL_MAX_CANDIDATES;
  }

  return floored;
}

function formatStatusText(boundedCount: number): string {
  return boundedCount === 1
    ? '1 video candidate'
    : `${boundedCount} video candidates`;
}

function isSafeHttpUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || CONTROL_CHAR_RE.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function sanitizeActionLabel(rawLabel: unknown): string {
  if (typeof rawLabel !== 'string') {
    return 'Download video';
  }
  const cleaned = rawLabel.replace(CONTROL_CHAR_RE, '').trim();
  if (cleaned.length === 0) {
    return 'Download video';
  }
  return cleaned.slice(0, MAX_ACTION_LABEL_LENGTH);
}

function filterActionItems(
  items: readonly FloatingVideoPanelActionItem[] | undefined,
  maxVisibleActions: number | undefined,
): readonly FloatingVideoPanelActionItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const limit =
    typeof maxVisibleActions === 'number' &&
    Number.isInteger(maxVisibleActions) &&
    maxVisibleActions > 0
      ? Math.min(maxVisibleActions, FLOATING_VIDEO_PANEL_MAX_CANDIDATES)
      : FLOATING_VIDEO_PANEL_MAX_VISIBLE_ACTIONS;

  const result: FloatingVideoPanelActionItem[] = [];
  const seenUrls = new Set<string>();

  for (const item of items) {
    if (result.length >= limit) {
      break;
    }
    if (
      !item ||
      typeof item !== 'object' ||
      (item.kind !== 'DOWNLOAD_MEDIA_STREAM' &&
        item.kind !== 'DOWNLOAD_SOCIAL_VIDEO') ||
      !isSafeHttpUrl(item.url) ||
      seenUrls.has(item.url)
    ) {
      continue;
    }
    seenUrls.add(item.url);
    result.push({
      id: typeof item.id === 'string' && item.id.length > 0 ? item.id : item.url,
      label: sanitizeActionLabel(item.label),
      url: item.url,
      kind: item.kind,
      ...(item.suggestedFileName !== undefined
        ? { suggestedFileName: item.suggestedFileName }
        : {}),
      ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
      ...(item.fileSize !== undefined ? { fileSize: item.fileSize } : {}),
    });
  }

  return result;
}

function mountFloatingVideoPanelIntoContainer<
  TElement extends PanelElementContract<TElement, TShadowRoot>,
  TShadowRoot extends PanelShadowRootContract<TElement>,
>(
  container: PanelContainerContract<TElement, TShadowRoot>,
  candidateCount: number,
  interactive: FloatingVideoPanelInteractiveOptions,
): FloatingVideoPanelCleanup {
  const ownerDocument = container.ownerDocument;
  if (ownerDocument === null || ownerDocument === undefined) {
    return () => {};
  }

  const actionItems =
    typeof interactive.onDownload === 'function'
      ? filterActionItems(interactive.items, interactive.maxVisibleActions)
      : [];
  const effectiveCount =
    actionItems.length > 0
      ? normalizeCandidateCount(Math.max(candidateCount, actionItems.length))
      : normalizeCandidateCount(candidateCount);

  const host = ownerDocument.createElement('div');
  host.setAttribute('data-velocitydm-panel', 'host');

  const shadow = host.attachShadow({ mode: 'closed' });

  const style = ownerDocument.createElement('style');
  style.textContent = PANEL_STYLE_TEXT;

  const panel = ownerDocument.createElement('div');
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', FLOATING_VIDEO_PANEL_LABEL);
  panel.setAttribute('class', 'panel');

  const title = ownerDocument.createElement('span');
  title.setAttribute('class', 'title');
  title.textContent = FLOATING_VIDEO_PANEL_LABEL;

  const status = ownerDocument.createElement('span');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('class', 'status');
  status.textContent = formatStatusText(effectiveCount);

  const dismissButton = ownerDocument.createElement('button');
  dismissButton.setAttribute('type', 'button');
  dismissButton.setAttribute('class', 'dismiss');
  dismissButton.setAttribute('aria-label', DISMISS_BUTTON_ARIA_LABEL);
  dismissButton.textContent = DISMISS_BUTTON_TEXT;

  const attachedListeners: Array<{
    readonly element: TElement;
    readonly listener: () => void;
  }> = [];

  let cleanedUp = false;
  let requestInFlight = false;

  const actionButtons: TElement[] = [];

  function setBusy(busy: boolean): void {
    requestInFlight = busy;
    for (const button of actionButtons) {
      button.setAttribute('aria-disabled', busy ? 'true' : 'false');
    }
  }

  function onDismissClick(): void {
    cleanup();
    try {
      interactive.onDismiss?.();
    } catch {
      // Never allow callback errors to break panel teardown.
    }
  }

  function cleanup(): void {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    for (const entry of attachedListeners) {
      entry.element.removeEventListener('click', entry.listener);
    }
    attachedListeners.length = 0;
    host.remove();
  }

  panel.appendChild(title);
  panel.appendChild(status);

  if (typeof interactive.onDownload === 'function' && actionItems.length > 0) {
    const onDownload = interactive.onDownload;
    const actionsRow = ownerDocument.createElement('div');
    actionsRow.setAttribute('class', 'actions');

    for (const item of actionItems) {
      const actionButton = ownerDocument.createElement('button');
      actionButton.setAttribute('type', 'button');
      actionButton.setAttribute('class', 'action');
      actionButton.setAttribute('aria-disabled', 'false');
      actionButton.setAttribute('data-velocitydm-action', item.kind);
      actionButton.textContent = `Download: ${item.label}`;

      const onActionClick = (): void => {
        if (cleanedUp || requestInFlight) {
          return;
        }
        setBusy(true);
        status.textContent = 'Sending to VelocityDM...';

        Promise.resolve()
          .then(() => onDownload(item))
          .then(
            (result) => {
              if (cleanedUp) {
                return;
              }
              if (result && result.accepted === true) {
                const version =
                  typeof result.appVersion === 'string' &&
                  result.appVersion.trim().length > 0 &&
                  !CONTROL_CHAR_RE.test(result.appVersion)
                    ? ` (v${result.appVersion.trim()})`
                    : '';
                status.textContent = `Sent to VelocityDM${version}`;
              } else {
                status.textContent = 'VelocityDM unavailable — kept in browser';
              }
            },
            () => {
              if (cleanedUp) {
                return;
              }
              status.textContent = 'VelocityDM unavailable — kept in browser';
            },
          )
          .finally(() => {
            if (!cleanedUp) {
              setBusy(false);
            }
          });
      };

      actionButtons.push(actionButton);
      actionsRow.appendChild(actionButton);
      actionButton.addEventListener('click', onActionClick);
      attachedListeners.push({ element: actionButton, listener: onActionClick });
    }

    panel.appendChild(actionsRow);
  }

  panel.appendChild(dismissButton);

  shadow.appendChild(style);
  shadow.appendChild(panel);

  container.appendChild(host);
  dismissButton.addEventListener('click', onDismissClick);
  attachedListeners.push({ element: dismissButton, listener: onDismissClick });

  return cleanup;
}

/**
 * Mounts the VelocityDM Floating Video Panel inside a caller-supplied container
 * using a closed Shadow DOM for style isolation, and returns an idempotent
 * cleanup function (SPEC 5.3).
 *
 * - When called without `onDownload`/`items`, mounts an inert status+dismiss
 *   panel (preserving full compatibility with standalone fixture tests).
 * - When called with `onDownload` and verified HTTP/HTTPS `items`, mounts
 *   accessible action buttons wired to the real production native handoff.
 * - Uses only safe DOM creation (`createElement`, `textContent`, `setAttribute`)
 *   with zero `innerHTML` or untrusted markup injection.
 */
export function mountFloatingVideoPanel(
  options: MountFloatingVideoPanelOptions,
): FloatingVideoPanelCleanup {
  if (
    typeof options !== 'object' ||
    options === null ||
    typeof options.container !== 'object' ||
    options.container === null
  ) {
    return () => {};
  }

  const { container, candidateCount, items, onDownload, onDismiss, maxVisibleActions } =
    options;
  const interactive: FloatingVideoPanelInteractiveOptions = {
    ...(items !== undefined ? { items } : {}),
    ...(onDownload !== undefined ? { onDownload } : {}),
    ...(onDismiss !== undefined ? { onDismiss } : {}),
    ...(maxVisibleActions !== undefined ? { maxVisibleActions } : {}),
  };

  if ('nodeType' in container) {
    return mountFloatingVideoPanelIntoContainer<HTMLElement, ShadowRoot>(
      container,
      candidateCount,
      interactive,
    );
  }

  return mountFloatingVideoPanelIntoContainer<
    PanelElementLike,
    PanelShadowRootLike
  >(container, candidateCount, interactive);
}
