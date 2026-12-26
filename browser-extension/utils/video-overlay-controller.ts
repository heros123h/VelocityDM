import type {
  ExtensionRuntimeMessage,
  PanelDownloadMessageResponse,
  TabMediaMessageResponse,
} from './background-controller.ts';
import {
  mountFloatingVideoPanel,
  type FloatingVideoPanelActionItem,
  type FloatingVideoPanelCleanup,
  type FloatingVideoPanelDownloadResult,
  type PanelContainerLike,
} from './floating-video-panel.ts';
import type { DiscoveredMediaCandidate } from './media-discovery.ts';
import {
  isDrmOrProtectedMusicUrl,
  parseAuthorizedHttpUrl,
} from './scoped-cookies.ts';

export const MIN_VIDEO_WIDTH_PX = 240;
export const MIN_VIDEO_HEIGHT_PX = 140;

export interface VideoRectLike {
  readonly width: number;
  readonly height: number;
  readonly top?: number;
  readonly left?: number;
}

export interface VideoSourceElementLike {
  readonly src?: string;
  readonly type?: string;
  getAttribute?(name: string): string | null;
}

export interface VideoElementLike {
  readonly currentSrc?: string;
  readonly src?: string;
  readonly readyState?: number;
  readonly hidden?: boolean;
  readonly mediaKeys?: unknown | null;
  readonly isConnected?: boolean;
  getBoundingClientRect(): VideoRectLike;
  querySelectorAll?(selector: string): Iterable<VideoSourceElementLike>;
  getAttribute?(name: string): string | null;
}

export interface OverlayRuntimeLike {
  sendMessage(message: ExtensionRuntimeMessage): Promise<unknown>;
}

export interface VideoOverlayControllerOptions {
  readonly container: Element | PanelContainerLike;
  readonly pageUrl: string;
  readonly pageTitle?: string;
  readonly runtime: OverlayRuntimeLike;
  readonly getVideos: () => readonly VideoElementLike[];
  readonly cwsCompliant?: boolean;
  readonly isElementVisible?: (video: VideoElementLike) => boolean;
}

export interface VideoOverlayController {
  refresh(): Promise<number>;
  getMountedCount(): number;
  dispose(): void;
}

export function isCwsExcludedHost(
  hostname: string,
  cwsCompliant: boolean,
): boolean {
  if (!cwsCompliant) {
    return false;
  }

  const lower = hostname.toLowerCase().replace(/\.$/, '');
  return (
    lower === 'youtube.com' ||
    lower.endsWith('.youtube.com') ||
    lower === 'youtu.be' ||
    lower === 'youtube-nocookie.com' ||
    lower.endsWith('.youtube-nocookie.com')
  );
}

export function isDrmProtectedVideoElement(video: VideoElementLike): boolean {
  if (video.mediaKeys !== null && video.mediaKeys !== undefined) {
    return true;
  }

  const candidateUrls = collectRawVideoUrls(video);
  for (const rawUrl of candidateUrls) {
    const parsed = parseAuthorizedHttpUrl(rawUrl);
    if (parsed && isDrmOrProtectedMusicUrl(parsed)) {
      return true;
    }
  }

  return false;
}

function collectRawVideoUrls(video: VideoElementLike): string[] {
  const urls: string[] = [];
  if (typeof video.currentSrc === 'string' && video.currentSrc.length > 0) {
    urls.push(video.currentSrc);
  }
  if (typeof video.src === 'string' && video.src.length > 0) {
    urls.push(video.src);
  }
  const srcAttr = video.getAttribute?.('src');
  if (typeof srcAttr === 'string' && srcAttr.length > 0) {
    urls.push(srcAttr);
  }
  if (typeof video.querySelectorAll === 'function') {
    for (const source of video.querySelectorAll('source')) {
      if (typeof source.src === 'string' && source.src.length > 0) {
        urls.push(source.src);
      }
      const attr = source.getAttribute?.('src');
      if (typeof attr === 'string' && attr.length > 0) {
        urls.push(attr);
      }
    }
  }
  return urls;
}

function hasActualMediaSource(
  video: VideoElementLike,
  discoveredCandidates: readonly DiscoveredMediaCandidate[],
): boolean {
  if (typeof video.readyState === 'number' && video.readyState >= 1) {
    return true;
  }

  const rawUrls = collectRawVideoUrls(video);
  if (rawUrls.some((value) => value.trim().length > 0)) {
    return true;
  }

  return discoveredCandidates.length > 0;
}

export function isActualVisibleVideo(
  video: VideoElementLike,
  discoveredCandidates: readonly DiscoveredMediaCandidate[],
  isElementVisible?: (video: VideoElementLike) => boolean,
): boolean {
  if (!video || video.hidden === true || video.isConnected === false) {
    return false;
  }

  if (isDrmProtectedVideoElement(video)) {
    return false;
  }

  const rect = video.getBoundingClientRect();
  if (
    !rect ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < MIN_VIDEO_WIDTH_PX ||
    rect.height < MIN_VIDEO_HEIGHT_PX
  ) {
    return false;
  }

  if (typeof isElementVisible === 'function' && !isElementVisible(video)) {
    return false;
  }

  return hasActualMediaSource(video, discoveredCandidates);
}

function resolveAbsoluteUrl(rawUrl: string, baseUrl: string): URL | null {
  try {
    const resolved = new URL(rawUrl, baseUrl);
    return parseAuthorizedHttpUrl(resolved.href);
  } catch {
    return null;
  }
}

function extractFileNameFromUrl(url: URL): string {
  const segment = url.pathname.split('/').pop() ?? '';
  return segment.slice(0, 120) || 'video';
}

export function buildVideoActionItems(input: {
  readonly video: VideoElementLike;
  readonly pageUrl: string;
  readonly pageTitle?: string;
  readonly discoveredCandidates: readonly DiscoveredMediaCandidate[];
}): readonly FloatingVideoPanelActionItem[] {
  const items: FloatingVideoPanelActionItem[] = [];
  const seenUrls = new Set<string>();

  for (const candidate of input.discoveredCandidates) {
    const parsed = parseAuthorizedHttpUrl(candidate.url);
    if (!parsed || isDrmOrProtectedMusicUrl(parsed) || seenUrls.has(parsed.href)) {
      continue;
    }
    seenUrls.add(parsed.href);
    items.push({
      id: candidate.id,
      label: candidate.label,
      url: parsed.href,
      kind: 'DOWNLOAD_MEDIA_STREAM',
      suggestedFileName: candidate.fileName,
      ...(candidate.contentType !== undefined
        ? { mimeType: candidate.contentType }
        : {}),
      ...(candidate.contentLength !== undefined
        ? { fileSize: candidate.contentLength }
        : {}),
    });
  }

  const rawUrls = collectRawVideoUrls(input.video);
  let hasBlobSource = false;

  for (const rawUrl of rawUrls) {
    if (rawUrl.startsWith('blob:')) {
      hasBlobSource = true;
      continue;
    }
    const parsed = resolveAbsoluteUrl(rawUrl, input.pageUrl);
    if (!parsed || isDrmOrProtectedMusicUrl(parsed) || seenUrls.has(parsed.href)) {
      continue;
    }
    seenUrls.add(parsed.href);
    const fileName = extractFileNameFromUrl(parsed);
    items.push({
      id: `direct:${parsed.href}`,
      label: `Video — ${fileName}`,
      url: parsed.href,
      kind: 'DOWNLOAD_MEDIA_STREAM',
      suggestedFileName: fileName,
    });
  }

  // If the actual visible non-DRM <video> plays via MSE (blob:) and no direct
  // HTTP/S stream has been captured yet, offer page-level handoff.
  if (items.length === 0 && hasBlobSource) {
    const parsedPage = parseAuthorizedHttpUrl(input.pageUrl);
    if (parsedPage && !isDrmOrProtectedMusicUrl(parsedPage)) {
      const cleanPage = new URL(parsedPage.href);
      cleanPage.hash = '';
      items.push({
        id: `page:${cleanPage.href}`,
        label:
          typeof input.pageTitle === 'string' && input.pageTitle.trim().length > 0
            ? input.pageTitle.trim().slice(0, 48)
            : 'Page Video',
        url: cleanPage.href,
        kind: 'DOWNLOAD_SOCIAL_VIDEO',
      });
    }
  }

  return items;
}

/**
 * Production controller for mounting closed Shadow DOM Floating Video Panels
 * strictly for actual, visible, non-DRM `<video>` elements and forwarding
 * download actions to the MV3 background's real production native client.
 */
export function createVideoOverlayController(
  options: VideoOverlayControllerOptions,
): VideoOverlayController {
  const parsedPage = parseAuthorizedHttpUrl(options.pageUrl);
  const cwsCompliant = options.cwsCompliant === true;
  const mountedByVideo = new Map<
    VideoElementLike,
    { readonly key: string; readonly cleanup: FloatingVideoPanelCleanup }
  >();
  const dismissedVideos = new WeakSet<VideoElementLike>();
  let disposed = false;

  async function queryTabMedia(): Promise<readonly DiscoveredMediaCandidate[]> {
    try {
      const response = (await options.runtime.sendMessage({
        type: 'VELOCITYDM_GET_TAB_MEDIA',
      })) as TabMediaMessageResponse | undefined;
      if (response && response.ok === true && Array.isArray(response.candidates)) {
        return response.candidates;
      }
      return [];
    } catch {
      return [];
    }
  }

  async function triggerPanelDownload(
    item: FloatingVideoPanelActionItem,
  ): Promise<FloatingVideoPanelDownloadResult> {
    try {
      const response = (await options.runtime.sendMessage({
        type: 'VELOCITYDM_PANEL_DOWNLOAD',
        kind: item.kind,
        url: item.url,
        pageUrl: options.pageUrl,
        ...(options.pageTitle !== undefined ? { pageTitle: options.pageTitle } : {}),
        ...(item.suggestedFileName !== undefined
          ? { suggestedFileName: item.suggestedFileName }
          : {}),
        ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
        ...(item.fileSize !== undefined ? { fileSize: item.fileSize } : {}),
      })) as PanelDownloadMessageResponse | undefined;

      if (response && response.ok === true && response.accepted === true) {
        return {
          accepted: true,
          ...(response.appVersion !== undefined
            ? { appVersion: response.appVersion }
            : {}),
          ...(response.outcome !== undefined ? { outcome: response.outcome } : {}),
        };
      }

      return {
        accepted: false,
        outcome: response?.outcome ?? 'disconnected',
      };
    } catch {
      return {
        accepted: false,
        outcome: 'disconnected',
      };
    }
  }

  async function refresh(): Promise<number> {
    if (disposed) {
      return 0;
    }

    if (
      !parsedPage ||
      isDrmOrProtectedMusicUrl(parsedPage) ||
      isCwsExcludedHost(parsedPage.hostname, cwsCompliant)
    ) {
      for (const mounted of mountedByVideo.values()) {
        mounted.cleanup();
      }
      mountedByVideo.clear();
      return 0;
    }

    const discoveredCandidates = await queryTabMedia();
    if (disposed) {
      return 0;
    }

    const videos = options.getVideos();
    const activeVideoSet = new Set<VideoElementLike>();

    for (const video of videos) {
      if (
        dismissedVideos.has(video) ||
        !isActualVisibleVideo(video, discoveredCandidates, options.isElementVisible)
      ) {
        continue;
      }

      const actionItems = buildVideoActionItems({
        video,
        pageUrl: parsedPage.href,
        pageTitle: options.pageTitle,
        discoveredCandidates,
      });
      if (actionItems.length === 0) {
        continue;
      }

      activeVideoSet.add(video);
      const nextKey = actionItems.map((item) => `${item.kind}:${item.url}`).join('|');
      const existing = mountedByVideo.get(video);
      if (existing && existing.key === nextKey) {
        continue;
      }

      if (existing) {
        existing.cleanup();
        mountedByVideo.delete(video);
      }

      const cleanup = mountFloatingVideoPanel({
        container: options.container,
        candidateCount: actionItems.length,
        items: actionItems,
        onDownload: triggerPanelDownload,
        onDismiss: () => {
          dismissedVideos.add(video);
          mountedByVideo.delete(video);
        },
      });

      mountedByVideo.set(video, { key: nextKey, cleanup });
    }

    // Tear down panels for videos that disappeared, shrank, or became DRM-protected.
    for (const [video, mounted] of mountedByVideo.entries()) {
      if (!activeVideoSet.has(video)) {
        mounted.cleanup();
        mountedByVideo.delete(video);
      }
    }

    return mountedByVideo.size;
  }

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const mounted of mountedByVideo.values()) {
      mounted.cleanup();
    }
    mountedByVideo.clear();
  }

  return {
    refresh,
    getMountedCount() {
      return mountedByVideo.size;
    },
    dispose,
  };
}
