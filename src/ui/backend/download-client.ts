/**
 * Shipping download client (Milestone A, SPEC 4.2 + additive commands).
 *
 * Turns an injected transport (`invoke` + `listen`, the public
 * `@tauri-apps/api/core` / `@tauri-apps/api/event` functions in the app, or
 * in-memory fakes in tests) into:
 *
 * - an external store for React (`subscribe` / `getSnapshot`) holding every
 *   download the engine reported, restored from `list_downloads` and kept
 *   current by `download://tick` (DownloadItemDto[]) and
 *   `download://state-changed` (one DownloadItemDto);
 * - controls (pause/resume, global and per-download speed limits, queue
 *   start/stop and queue config) that never reject and never throw;
 * - typed `probe_url` / `create_download` invoke callbacks for the existing
 *   probe and create bridges, plus a validated `CreateDownloadInput` builder.
 *
 * Rules (session order, StrictMode retain, buffered-event reconciliation,
 * controls and the probe → draft → create path are exercised by
 * src/ui/app-wiring.test.mjs; the rest is enforced by the code below):
 * - Nothing runs at construction. `retain()` starts a session; the session
 *   registers BOTH event listeners first and only then calls
 *   `list_downloads`, so no event emitted after the list snapshot is lost.
 *   Events that arrive while the list is in flight are buffered and replayed
 *   in arrival order on top of the list. The connection is `connected` only
 *   after both listeners are registered and the list has been applied.
 * - `retain()` is reference counted and returns an idempotent release. When
 *   the count drops to zero the session is torn down on a microtask, so a
 *   React StrictMode unmount/remount (synchronous) keeps one session and one
 *   pair of listeners. Teardown calls every unlisten exactly once, including
 *   ones whose `listen` promise settles after teardown. A rejected unlisten
 *   promise is observed, never left unhandled.
 * - Every payload is validated; invalid items are dropped, never repaired or
 *   guessed. Items are only ever backend DTOs: no progress, status or id is
 *   synthesized. A `create_download` result is inserted only if events have
 *   not already reported that id (events are authoritative).
 * - Controls validate their arguments locally and refuse ids the engine has
 *   not reported (`UnknownDownload`) or calls while not connected
 *   (`NotConnected`), without invoking anything. A command failure resolves
 *   `{ ok: false, code }` where `code` is the engine's identifier-shaped code
 *   or `Failed`; free text from the engine is never surfaced. Success never
 *   mutates local state: the engine's events report the result.
 *
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax and type-only imports.
 */

import type {
  CreateDownloadInput,
  DownloadCategory,
  DownloadItemDto,
  DownloadStatus,
  EngineKind,
  ProbeResult,
  SegmentSnapshot,
} from 'contracts';
import type { AddDownloadProbeHandler, AddDownloadProbeSummary } from '../windows/add-download-model';
import type { CreateDownloadHandler, CreateDownloadInvoke } from '../windows/create-download-bridge';
import type { ProbeUrlInvoke } from '../windows/probe-bridge';

// ---------------------------------------------------------------------------
// Wire names and limits
// ---------------------------------------------------------------------------

export const TICK_EVENT = 'download://tick';
export const STATE_EVENT = 'download://state-changed';

/** Default queue seeded by the engine's migration. */
export const MAIN_QUEUE_ID = 'main';
/** Engine default and upper bound for `maxConnections` (validated as 1..=32). */
export const DEFAULT_MAX_CONNECTIONS = 8;
export const MAX_CONNECTIONS_LIMIT = 32;
/** Upper bound offered for the queue's concurrent downloads. */
export const MAX_QUEUE_CONCURRENT = 10;
/** Speed samples kept per download (about 24 s of 200 ms ticks). */
export const MAX_SPEED_SAMPLES = 120;

const MAX_SEGMENTS = 4096;
const MAX_ITEMS = 100_000;
const MAX_BUFFERED_EVENTS = 2000;
const PROBE_CACHE_LIMIT = 16;
const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const CATEGORIES: ReadonlySet<string> = new Set<DownloadCategory>([
  'video',
  'music',
  'compressed',
  'programs',
  'documents',
  'general',
]);
const ENGINES: ReadonlySet<string> = new Set<EngineKind>(['multipart', 'hls_dash', 'ytdlp']);
const STATUSES: ReadonlySet<string> = new Set<DownloadStatus>([
  'probing',
  'awaiting_confirmation',
  'queued',
  'downloading',
  'paused',
  'expired_link',
  'merging',
  'verifying',
  'completed',
  'failed',
]);
const SEGMENT_STATES: ReadonlySet<string> = new Set<SegmentSnapshot['state']>([
  'idle',
  'active',
  'completed',
  'error',
]);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Injected transport. In the app these are thin wrappers over the public
 * Tauri `invoke` and `listen`; in tests they are in-memory fakes.
 */
export type TransportInvoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;
export interface TransportEvent {
  readonly payload: unknown;
}
export type TransportListen = (
  event: string,
  handler: (event: TransportEvent) => void,
) => Promise<() => unknown>;
export interface DownloadTransport {
  readonly invoke: TransportInvoke;
  readonly listen: TransportListen;
}

export type DownloadConnection = 'disconnected' | 'connecting' | 'connected';

/** One reported download plus the speeds seen in its recent ticks. */
export interface DownloadEntry {
  readonly item: DownloadItemDto;
  /** `speedBps` from recent `download://tick` events, oldest first. */
  readonly speedSamples: readonly number[];
}

export interface DownloadsSnapshot {
  readonly connection: DownloadConnection;
  /** Stable code of the last failed connection attempt, or null. */
  readonly failure: string | null;
  /** Every reported download, newest first. */
  readonly entries: readonly DownloadEntry[];
}

export type ActionOutcome = { readonly ok: true } | { readonly ok: false; readonly code: string };

export type QueueAction = 'start' | 'stop';

/**
 * UI-side queue configuration. Sent as `update_queue_config({ config })`.
 * `QueueConfigDto` is still provisional in the contracts, so the field names
 * here are the UI's proposal (`queueId`, `maxConcurrent`).
 */
export interface QueueConfigInput {
  readonly queueId: string;
  readonly maxConcurrent: number;
}

export interface DownloadControls {
  readonly pause: (id: string) => Promise<ActionOutcome>;
  readonly resume: (id: string) => Promise<ActionOutcome>;
  readonly setGlobalSpeedLimit: (bytesPerSec: number) => Promise<ActionOutcome>;
  readonly setDownloadSpeedLimit: (id: string, bytesPerSec: number) => Promise<ActionOutcome>;
  readonly controlQueue: (queueId: string, action: QueueAction) => Promise<ActionOutcome>;
  readonly updateQueueConfig: (config: QueueConfigInput) => Promise<ActionOutcome>;
  /** Starts a new session after a failed one, while retained. */
  readonly reconnect: () => void;
}

export interface DownloadStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => DownloadsSnapshot;
  /** Keeps a session alive; returns an idempotent release. */
  readonly retain: () => () => void;
}

/** What the add dialog asks for once a link check has succeeded. */
export interface CreateDraftRequest {
  readonly url: string;
  readonly summary: AddDownloadProbeSummary;
  readonly startImmediately: boolean;
  readonly maxConnections: number;
  /**
   * Media links (Milestone B): the selected format id, which must be one the
   * engine's latest check of exactly this URL offered. Null / absent for
   * ordinary links.
   */
  readonly mediaFormatId?: string | null | undefined;
}

export interface CreateDraftBinding {
  /** A frozen, validated input for the checked link, or null. Calls nothing. */
  readonly build: (request: CreateDraftRequest) => CreateDownloadInput | null;
  readonly onCreate: CreateDownloadHandler;
  readonly maxConnections: { readonly default: number; readonly max: number };
}

export interface DownloadClient extends DownloadControls, DownloadStore {
  /** `probe_url` callback for `createProbeBridge`; remembers validated results. */
  readonly probeInvoke: ProbeUrlInvoke;
  /** `create_download` callback for `createCreateDownloadBridge`. */
  readonly createInvoke: CreateDownloadInvoke;
  readonly buildCreateInput: (request: CreateDraftRequest) => CreateDownloadInput | null;
}

export const INERT_DOWNLOADS_SNAPSHOT: DownloadsSnapshot = Object.freeze({
  connection: 'disconnected',
  failure: null,
  entries: Object.freeze([]) as readonly DownloadEntry[],
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ignore = (): void => {};
const OK: ActionOutcome = Object.freeze({ ok: true });
const EMPTY_SAMPLES: readonly number[] = Object.freeze([]);

function failure(code: string): ActionOutcome {
  return Object.freeze({ ok: false, code });
}

/** Identifier-shaped engine code, or the fallback. Free text is never kept. */
export function toErrorCode(reason: unknown, fallback = 'Failed'): string {
  return typeof reason === 'string' && CODE_PATTERN.test(reason) ? reason : fallback;
}

/** Calls an unlisten once; a throw or a rejected returned promise is swallowed. */
function callQuietly(fn: () => unknown): void {
  try {
    const result = fn();
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
      Promise.resolve(result).then(ignore, ignore);
    }
  } catch {
    // An unlisten that throws must not break teardown.
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function optionalString(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : null;
}

function readSegment(raw: unknown): SegmentSnapshot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const segmentIndex = r.segmentIndex;
  const startByte = r.startByte;
  const currentByte = r.currentByte;
  const endByte = r.endByte;
  const state = r.state;
  if (
    !isNonNegativeSafeInteger(segmentIndex) ||
    !isNonNegativeSafeInteger(startByte) ||
    !isNonNegativeSafeInteger(currentByte) ||
    !isNonNegativeSafeInteger(endByte) ||
    typeof state !== 'string' ||
    !SEGMENT_STATES.has(state)
  ) {
    return null;
  }
  return Object.freeze({
    segmentIndex,
    startByte,
    currentByte,
    endByte,
    state: state as SegmentSnapshot['state'],
  });
}

/**
 * Validates one untrusted `DownloadItemDto` and returns a frozen copy of the
 * contract fields only, or null. Each field is read once.
 */
export function readDownloadItem(raw: unknown): DownloadItemDto | null {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const id = r.id;
    const url = r.url;
    const pageUrl = optionalString(r.pageUrl);
    const fileName = r.fileName;
    const saveDir = r.saveDir;
    const category = r.category;
    const engineKind = r.engineKind;
    const status = r.status;
    const totalBytes = r.totalBytes;
    const downloadedBytes = r.downloadedBytes;
    const speedBps = r.speedBps;
    const etaSeconds = r.etaSeconds;
    const resumable = r.resumable;
    const maxConnections = r.maxConnections;
    const queueId = r.queueId;
    const expectedChecksum = optionalString(r.expectedChecksum);
    const computedChecksum = optionalString(r.computedChecksum);
    const errorMessage = optionalString(r.errorMessage);
    const createdAt = r.createdAt;
    const completedAt = r.completedAt;
    const segments = r.segments;

    if (typeof id !== 'string' || id.length === 0 || id.length > 256) return null;
    if (typeof url !== 'string' || typeof fileName !== 'string' || typeof saveDir !== 'string') return null;
    if (pageUrl === null || expectedChecksum === null || computedChecksum === null || errorMessage === null) {
      return null;
    }
    if (typeof category !== 'string' || !CATEGORIES.has(category)) return null;
    if (typeof engineKind !== 'string' || !ENGINES.has(engineKind)) return null;
    if (typeof status !== 'string' || !STATUSES.has(status)) return null;
    if (totalBytes !== null && !isNonNegativeSafeInteger(totalBytes)) return null;
    if (!isNonNegativeSafeInteger(downloadedBytes)) return null;
    if (!isNonNegativeFinite(speedBps)) return null;
    if (etaSeconds !== null && etaSeconds !== undefined && !isNonNegativeFinite(etaSeconds)) return null;
    if (typeof resumable !== 'boolean') return null;
    if (!isNonNegativeSafeInteger(maxConnections)) return null;
    if (typeof queueId !== 'string') return null;
    if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt)) return null;
    if (completedAt !== undefined && completedAt !== null && !(typeof completedAt === 'number' && Number.isSafeInteger(completedAt))) {
      return null;
    }
    if (!Array.isArray(segments) || segments.length > MAX_SEGMENTS) return null;
    const segmentCopies: SegmentSnapshot[] = [];
    for (const segment of segments) {
      const copy = readSegment(segment);
      if (copy === null) return null;
      segmentCopies.push(copy);
    }

    const item: DownloadItemDto = {
      id,
      url,
      fileName,
      saveDir,
      category: category as DownloadCategory,
      engineKind: engineKind as EngineKind,
      status: status as DownloadStatus,
      totalBytes: totalBytes as number | null,
      downloadedBytes,
      speedBps,
      etaSeconds: (etaSeconds ?? null) as number | null,
      resumable,
      maxConnections,
      queueId,
      createdAt,
      segments: Object.freeze(segmentCopies) as SegmentSnapshot[],
    };
    if (pageUrl !== undefined) item.pageUrl = pageUrl;
    if (expectedChecksum !== undefined) item.expectedChecksum = expectedChecksum;
    if (computedChecksum !== undefined) item.computedChecksum = computedChecksum;
    if (errorMessage !== undefined) item.errorMessage = errorMessage;
    if (typeof completedAt === 'number') item.completedAt = completedAt;
    return Object.freeze(item);
  } catch {
    return null;
  }
}

/** Validated items of an array payload, or null when it is not an array. Invalid items are dropped. */
export function readDownloadItems(raw: unknown): DownloadItemDto[] | null {
  try {
    if (!Array.isArray(raw) || raw.length > MAX_ITEMS) return null;
    const out: DownloadItemDto[] = [];
    for (const entry of raw) {
      const item = readDownloadItem(entry);
      if (item !== null) out.push(item);
    }
    return out;
  } catch {
    return null;
  }
}

/** One offered media format, as far as a create request needs it. */
interface PreparedMediaFormat {
  readonly audioOnly: boolean;
  readonly ext: string;
}

/** Media part of a remembered check (engines `hls_dash` / `ytdlp`). */
interface PreparedMedia {
  readonly formats: ReadonlyMap<string, PreparedMediaFormat>;
}

/** The parts of a `ProbeResult` a create request needs. */
interface PreparedProbe {
  readonly suggestedFileName: string;
  readonly suggestedSaveDir: string;
  readonly totalBytes: number | null;
  readonly resumable: boolean;
  readonly category: DownloadCategory;
  readonly engineKind: EngineKind;
  /** Offered formats for media engines; null for multipart. */
  readonly media: PreparedMedia | null;
}

const MAX_MEDIA_FORMATS = 32;
/** Same safe format-id grammar as the engine (`media::formats`). */
const FORMAT_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._=-]{0,47}$/;
const FORMAT_EXT = /^[a-z0-9]{1,8}$/;

function isSafeFormatId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('+');
  return parts.length <= 2 && parts.every((part) => FORMAT_TOKEN.test(part));
}

/** Offered ids of a media probe, or null when `formats` is malformed. */
function readPreparedMedia(raw: unknown): PreparedMedia | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_MEDIA_FORMATS) return null;
  const formats = new Map<string, PreparedMediaFormat>();
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    const formatId = e.formatId;
    const audioOnly = e.audioOnly;
    const ext = e.ext;
    if (!isSafeFormatId(formatId) || formats.has(formatId)) return null;
    if (typeof audioOnly !== 'boolean' || typeof ext !== 'string' || !FORMAT_EXT.test(ext)) return null;
    formats.set(formatId, Object.freeze({ audioOnly, ext }));
  }
  return Object.freeze({ formats });
}

function readPreparedProbe(raw: unknown): PreparedProbe | null {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const suggestedFileName = r.suggestedFileName;
    const suggestedSaveDir = r.suggestedSaveDir;
    const totalBytes = r.totalBytes;
    const resumable = r.resumable;
    const category = r.category;
    const engineKind = r.engineKind;
    if (typeof suggestedFileName !== 'string' || typeof suggestedSaveDir !== 'string') return null;
    if (totalBytes !== null && !isNonNegativeSafeInteger(totalBytes)) return null;
    if (typeof resumable !== 'boolean') return null;
    if (typeof category !== 'string' || !CATEGORIES.has(category)) return null;
    if (typeof engineKind !== 'string' || !ENGINES.has(engineKind)) return null;
    let media: PreparedMedia | null = null;
    if (engineKind !== 'multipart') {
      media = readPreparedMedia(r.formats);
      if (media === null) return null;
    }
    return Object.freeze({
      suggestedFileName,
      suggestedSaveDir,
      totalBytes: totalBytes as number | null,
      resumable,
      category: category as DownloadCategory,
      engineKind: engineKind as EngineKind,
      media,
    });
  } catch {
    return null;
  }
}

function compareEntries(a: DownloadEntry, b: DownloadEntry): number {
  if (a.item.createdAt !== b.item.createdAt) return b.item.createdAt - a.item.createdAt;
  return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

type PendingEvent =
  | { readonly kind: 'tick'; readonly items: readonly DownloadItemDto[] }
  | { readonly kind: 'state'; readonly item: DownloadItemDto }
  | { readonly kind: 'created'; readonly item: DownloadItemDto };

interface Session {
  closed: boolean;
  buffering: boolean;
  buffered: PendingEvent[];
  readonly unlisteners: Array<() => void>;
}

export function createDownloadClient(transport: DownloadTransport): DownloadClient {
  const entries = new Map<string, DownloadEntry>();
  const listeners = new Set<() => void>();
  let connection: DownloadConnection = 'disconnected';
  let lastFailure: string | null = null;
  let snapshot: DownloadsSnapshot = INERT_DOWNLOADS_SNAPSHOT;
  let session: Session | null = null;
  let retainCount = 0;
  let stopTicket = 0;

  // Probe results for create requests, keyed by the exact checked URL. Only
  // the most recently started probe of a URL may write its entry.
  const probeCache = new Map<string, PreparedProbe>();
  const probeSequence = new Map<string, number>();
  let probeCounter = 0;

  // ---- store -------------------------------------------------------------

  const publish = (): void => {
    const list = [...entries.values()].sort(compareEntries);
    snapshot = Object.freeze({
      connection,
      failure: lastFailure,
      entries: Object.freeze(list),
    });
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A faulty listener must not break the store or other listeners.
      }
    }
  };

  const upsert = (item: DownloadItemDto, sample: boolean): void => {
    const previous = entries.get(item.id);
    let samples = previous === undefined ? EMPTY_SAMPLES : previous.speedSamples;
    if (sample) {
      const next = [...samples, item.speedBps];
      samples = Object.freeze(next.length > MAX_SPEED_SAMPLES ? next.slice(-MAX_SPEED_SAMPLES) : next);
    }
    entries.set(item.id, Object.freeze({ item, speedSamples: samples }));
  };

  const applyEvent = (event: PendingEvent): void => {
    if (event.kind === 'tick') {
      for (const item of event.items) upsert(item, true);
    } else if (event.kind === 'state') {
      upsert(event.item, false);
    } else if (!entries.has(event.item.id)) {
      // A create result never overrides what events already reported.
      upsert(event.item, false);
    }
  };

  const route = (event: PendingEvent): void => {
    const current = session;
    if (current !== null && current.buffering) {
      if (current.buffered.length >= MAX_BUFFERED_EVENTS) current.buffered.shift();
      current.buffered.push(event);
      return;
    }
    applyEvent(event);
    publish();
  };

  // ---- session -----------------------------------------------------------

  const teardown = (s: Session): void => {
    s.closed = true;
    s.buffering = false;
    s.buffered = [];
    for (const unlisten of s.unlisteners.splice(0)) unlisten();
    if (session === s) session = null;
  };

  const failSession = (s: Session, code: string): void => {
    if (s.closed) return;
    teardown(s);
    connection = 'disconnected';
    lastFailure = code;
    publish();
  };

  /** Resolves once the listener is registered; rejects (no reason) on failure. */
  const register = (s: Session, eventName: string, onPayload: (payload: unknown) => void): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const handler = (event: TransportEvent): void => {
        if (s.closed) return;
        let payload: unknown;
        try {
          payload = event.payload;
        } catch {
          return;
        }
        onPayload(payload);
      };
      let pending: unknown;
      try {
        pending = transport.listen(eventName, handler);
      } catch {
        reject(new Error('listen failed'));
        return;
      }
      let wrapped: Promise<unknown>;
      try {
        wrapped = Promise.resolve(pending);
      } catch {
        reject(new Error('listen failed'));
        return;
      }
      wrapped.then(
        (unlisten) => {
          if (typeof unlisten !== 'function') {
            reject(new Error('listen failed'));
            return;
          }
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true;
            callQuietly(unlisten as () => unknown);
          };
          if (s.closed) {
            // Torn down while registering: unlisten straight away.
            release();
          } else {
            s.unlisteners.push(release);
          }
          resolve();
        },
        () => reject(new Error('listen failed')),
      );
    });

  const callTransport = (command: string, args: Record<string, unknown>): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      try {
        Promise.resolve(transport.invoke(command, args)).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });

  const startSession = (): void => {
    const s: Session = { closed: false, buffering: true, buffered: [], unlisteners: [] };
    session = s;
    connection = 'connecting';
    lastFailure = null;
    publish();

    const onTick = (payload: unknown): void => {
      const items = readDownloadItems(payload);
      if (items !== null && items.length > 0) route({ kind: 'tick', items });
    };
    const onState = (payload: unknown): void => {
      const item = readDownloadItem(payload);
      if (item !== null) route({ kind: 'state', item });
    };

    Promise.all([register(s, TICK_EVENT, onTick), register(s, STATE_EVENT, onState)])
      .then(
        () => {
          if (s.closed) return undefined;
          return callTransport('list_downloads', {}).then(
            (result) => {
              if (s.closed) return;
              const items = readDownloadItems(result);
              if (items === null) {
                failSession(s, 'InvalidResponse');
                return;
              }
              // The list is the persisted baseline: it replaces what was known,
              // keeping speed history for ids that are still present.
              const previous = new Map(entries);
              entries.clear();
              for (const item of items) {
                const old = previous.get(item.id);
                entries.set(
                  item.id,
                  Object.freeze({ item, speedSamples: old === undefined ? EMPTY_SAMPLES : old.speedSamples }),
                );
              }
              // Then everything reported while the list was in flight, in order.
              const buffered = s.buffered;
              s.buffered = [];
              s.buffering = false;
              for (const event of buffered) applyEvent(event);
              connection = 'connected';
              lastFailure = null;
              publish();
            },
            (reason: unknown) => failSession(s, toErrorCode(reason)),
          );
        },
        () => failSession(s, 'EventsUnavailable'),
      )
      .then(undefined, () => failSession(s, 'Failed'));
  };

  const retain = (): (() => void) => {
    retainCount += 1;
    stopTicket += 1; // cancels a pending stop
    if (session === null) startSession();
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      retainCount -= 1;
      if (retainCount > 0) return;
      const ticket = (stopTicket += 1);
      queueMicrotask(() => {
        if (ticket !== stopTicket || retainCount > 0) return;
        const current = session;
        if (current !== null) teardown(current);
        if (connection !== 'disconnected' || lastFailure !== null) {
          connection = 'disconnected';
          lastFailure = null;
          publish();
        }
      });
    };
  };

  const reconnect = (): void => {
    if (retainCount > 0 && session === null) startSession();
  };

  // ---- controls ----------------------------------------------------------

  const run = (command: string, args: Record<string, unknown>): Promise<ActionOutcome> =>
    callTransport(command, args).then(
      () => OK,
      (reason: unknown) => failure(toErrorCode(reason)),
    );

  const precheck = (id: string | null): ActionOutcome | null => {
    if (connection !== 'connected') return failure('NotConnected');
    if (id !== null && (typeof id !== 'string' || !entries.has(id))) return failure('UnknownDownload');
    return null;
  };

  const validLimit = (bytesPerSec: unknown): bytesPerSec is number => isNonNegativeSafeInteger(bytesPerSec);

  const controls: DownloadControls = {
    pause: (id) => Promise.resolve(precheck(id) ?? run('pause_download', { id })),
    resume: (id) => Promise.resolve(precheck(id) ?? run('resume_download', { id })),
    setGlobalSpeedLimit: (bytesPerSec) => {
      if (!validLimit(bytesPerSec)) return Promise.resolve(failure('InvalidSpeedLimit'));
      return Promise.resolve(precheck(null) ?? run('set_global_speed_limit', { bytesPerSec }));
    },
    setDownloadSpeedLimit: (id, bytesPerSec) => {
      if (!validLimit(bytesPerSec)) return Promise.resolve(failure('InvalidSpeedLimit'));
      return Promise.resolve(precheck(id) ?? run('set_download_speed_limit', { id, bytesPerSec }));
    },
    controlQueue: (queueId, action) => {
      if (typeof queueId !== 'string' || queueId.length === 0 || (action !== 'start' && action !== 'stop')) {
        return Promise.resolve(failure('InvalidQueue'));
      }
      return Promise.resolve(precheck(null) ?? run('control_queue', { queueId, action }));
    },
    updateQueueConfig: (config) => {
      let queueId: unknown;
      let maxConcurrent: unknown;
      try {
        queueId = config.queueId;
        maxConcurrent = config.maxConcurrent;
      } catch {
        return Promise.resolve(failure('InvalidQueue'));
      }
      if (
        typeof queueId !== 'string' ||
        queueId.length === 0 ||
        typeof maxConcurrent !== 'number' ||
        !Number.isSafeInteger(maxConcurrent) ||
        maxConcurrent < 1 ||
        maxConcurrent > MAX_QUEUE_CONCURRENT
      ) {
        return Promise.resolve(failure('InvalidQueue'));
      }
      return Promise.resolve(
        precheck(null) ?? run('update_queue_config', { config: { queueId, maxConcurrent } }),
      );
    },
    reconnect,
  };

  // ---- probe / create ----------------------------------------------------

  const rememberProbe = (url: string, prepared: PreparedProbe): void => {
    probeCache.delete(url);
    probeCache.set(url, prepared);
    while (probeCache.size > PROBE_CACHE_LIMIT) {
      const oldest = probeCache.keys().next().value;
      if (oldest === undefined) break;
      probeCache.delete(oldest);
      probeSequence.delete(oldest);
    }
  };

  const probeInvoke: ProbeUrlInvoke = (command, args) => {
    if (command !== 'probe_url') return Promise.reject(new Error('unsupported command'));
    let url: unknown;
    try {
      url = args.req.url;
    } catch {
      url = undefined;
    }
    let sequence = 0;
    if (typeof url === 'string') {
      probeCounter += 1;
      sequence = probeCounter;
      probeSequence.set(url, sequence);
      // A new check withdraws the previous result for this URL until it succeeds.
      probeCache.delete(url);
    }
    return callTransport('probe_url', args).then((result) => {
      if (typeof url === 'string' && probeSequence.get(url) === sequence) {
        const prepared = readPreparedProbe(result);
        if (prepared !== null) rememberProbe(url, prepared);
      }
      // The bridge validates and narrows the response itself.
      return result as ProbeResult;
    });
  };

  const createInvoke: CreateDownloadInvoke = (command, args) => {
    if (command !== 'create_download') return Promise.reject(new Error('unsupported command'));
    return callTransport('create_download', args).then((result) => {
      const item = readDownloadItem(result);
      if (item !== null) route({ kind: 'created', item });
      return result as DownloadItemDto;
    });
  };

  const buildCreateInput = (request: CreateDraftRequest): CreateDownloadInput | null => {
    try {
      const url = request.url;
      const summary = request.summary;
      const startImmediately = request.startImmediately;
      const maxConnections = request.maxConnections;
      if (typeof url !== 'string' || url.length === 0) return null;
      if (typeof startImmediately !== 'boolean') return null;
      if (
        typeof maxConnections !== 'number' ||
        !Number.isSafeInteger(maxConnections) ||
        maxConnections < 1 ||
        maxConnections > MAX_CONNECTIONS_LIMIT
      ) {
        return null;
      }
      const prepared = probeCache.get(url);
      if (prepared === undefined) return null;
      // The dialog's displayed result must be exactly the remembered one.
      if (
        summary.suggestedFileName !== prepared.suggestedFileName ||
        summary.suggestedSaveDir !== prepared.suggestedSaveDir ||
        summary.totalBytes !== prepared.totalBytes ||
        summary.resumable !== prepared.resumable
      ) {
        return null;
      }
      if (prepared.suggestedFileName === '' || prepared.suggestedSaveDir === '') return null;
      const mediaFormatId = request.mediaFormatId;
      const displayedMedia = summary.media;
      if (prepared.media === null) {
        // Ordinary multipart link: unchanged Milestone A request, never a
        // media field.
        if (displayedMedia !== undefined) return null;
        if (mediaFormatId !== undefined && mediaFormatId !== null) return null;
        const input: CreateDownloadInput = {
          url,
          fileName: prepared.suggestedFileName,
          saveDir: prepared.suggestedSaveDir,
          category: prepared.category,
          engineKind: prepared.engineKind,
          startImmediately,
          maxConnections,
        };
        return Object.freeze(input);
      }
      // Media link: the id must be offered by the remembered check of exactly
      // this URL and by the displayed one, with the same audio/extension.
      if (displayedMedia === undefined || displayedMedia.engineKind !== prepared.engineKind) return null;
      if (!isSafeFormatId(mediaFormatId)) return null;
      const offered = prepared.media.formats.get(mediaFormatId);
      if (offered === undefined) return null;
      const shown = displayedMedia.formats.find((format) => format.formatId === mediaFormatId);
      if (shown === undefined || shown.audioOnly !== offered.audioOnly || shown.ext !== offered.ext) return null;
      // `fileName` is the probe's stem; the engine appends the extension of
      // the chosen format. Media engines take no connection count.
      const input: CreateDownloadInput = {
        url,
        fileName: prepared.suggestedFileName,
        saveDir: prepared.suggestedSaveDir,
        category: offered.audioOnly ? 'music' : 'video',
        engineKind: prepared.engineKind,
        startImmediately,
        mediaFormatId,
      };
      return Object.freeze(input);
    } catch {
      return null;
    }
  };

  return Object.freeze({
    ...controls,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
    getSnapshot: (): DownloadsSnapshot => snapshot,
    retain,
    probeInvoke,
    createInvoke,
    buildCreateInput,
  });
}

// ---------------------------------------------------------------------------
// Shipping composition
// ---------------------------------------------------------------------------

/** The existing bridge factories, injected so this module stays import-free at runtime. */
export interface BridgeFactories {
  readonly createProbeBridge: (invoke: ProbeUrlInvoke) => AddDownloadProbeHandler;
  readonly createCreateDownloadBridge: (invoke: CreateDownloadInvoke) => CreateDownloadHandler;
}

/** The dialog's check/add bindings for one browser hand-off (QA-02). */
export interface HandoffDialogBindings {
  readonly onProbe: AddDownloadProbeHandler;
  readonly createDraft: CreateDraftBinding;
}

export interface ShippingBindings {
  readonly client: DownloadClient;
  readonly onProbe: AddDownloadProbeHandler;
  readonly createDraft: CreateDraftBinding;
  /**
   * QA-02: the same bindings, scoped to one accepted, browser-authorized
   * hand-off. Every `probe_url` / `create_download` they send carries that
   * `requestId` as the separate `handoffRequestId` argument, so the desktop
   * uses that hand-off's in-memory browser cookies for exactly its URL (or
   * refuses). The page never holds the cookies. Null for a malformed ID.
   * Builds only; calls nothing.
   */
  readonly forHandoff: (requestId: string) => HandoffDialogBindings | null;
}

/** Same acceptance as the desktop: UUID v1-5, RFC 4122 variant. */
const HANDOFF_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Everything `main.tsx` hands to `<App>`: the client (store + controls), the
 * dialog's link check through the existing probe bridge, and its create
 * binding through the existing create bridge. Builds only; calls nothing.
 */
export function createShippingBindings(transport: DownloadTransport, factories: BridgeFactories): ShippingBindings {
  const client = createDownloadClient(transport);
  const maxConnections = Object.freeze({ default: DEFAULT_MAX_CONNECTIONS, max: MAX_CONNECTIONS_LIMIT });
  const onProbe = factories.createProbeBridge(client.probeInvoke);
  const onCreate = factories.createCreateDownloadBridge(client.createInvoke);
  const createDraft: CreateDraftBinding = Object.freeze({
    build: client.buildCreateInput,
    onCreate,
    maxConnections,
  });
  const forHandoff = (requestId: string): HandoffDialogBindings | null => {
    if (typeof requestId !== 'string' || !HANDOFF_REQUEST_ID.test(requestId)) return null;
    // Only the envelope changes: the same request plus the hand-off's ID.
    const scopedProbeInvoke: ProbeUrlInvoke = (command, args) =>
      client.probeInvoke(command, { req: args.req, handoffRequestId: requestId });
    const scopedCreateInvoke: CreateDownloadInvoke = (command, args) =>
      client.createInvoke(command, { input: args.input, handoffRequestId: requestId });
    return Object.freeze({
      onProbe: factories.createProbeBridge(scopedProbeInvoke),
      createDraft: Object.freeze({
        build: client.buildCreateInput,
        onCreate: factories.createCreateDownloadBridge(scopedCreateInvoke),
        maxConnections,
      }),
    });
  };
  return Object.freeze({ client, onProbe, createDraft, forHandoff });
}
