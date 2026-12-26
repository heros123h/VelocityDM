/**
 * Browser hand-off client (SPEC 3.3 / 4.3, `bridge://open-add-dialog`).
 *
 * The desktop emits the event to the local main webview only after it has
 * validated the browser request and dropped every cookie and header. This
 * client:
 *
 * - `start(onProposal)`: registers the event listener FIRST and only then
 *   calls `bridge_handoff_ready`, so the desktop never sends a hand-off to a
 *   page that can't receive it. Returns an idempotent stop that unlistens
 *   (also when `listen` settles after the stop). StrictMode's start → stop →
 *   start simply registers again (the desktop declines anything sent to the
 *   earlier registration).
 * - Registration binding (candidate-10). `bridge_handoff_ready` answers
 *   `{ registration }` (a positive safe integer); every event carries the
 *   `registration` it was admitted under. A start delivers an event only if
 *   it carries exactly the registration that start's own ready reply named.
 *   Events that arrive before that reply are held (at most `maxPreReady`, each
 *   for at most `preReadyMaxAgeMs`) and released only once the reply is known;
 *   if the reply fails or is malformed the registration is unknown and every
 *   event is dropped, never guessed. Only the client's most recent start owns
 *   the callback: an earlier start (StrictMode, remount) never delivers again,
 *   whatever registration it holds, and ready calls are serialized so an
 *   earlier start's registration can't overtake a later one at the desktop.
 * - validates every payload again (`readHandoffEvent`): a UUID `requestId`,
 *   a URL that the dialog's own validator accepts unchanged, and display-only
 *   metadata. A payload that carries `headers` or `cookies` at all, an
 *   `authorization` other than `'browser_session'`, or anything malformed,
 *   is dropped and never acknowledged (the desktop then answers "not
 *   accepted" and the browser keeps its download).
 * - Settlement is scoped to one delivery (candidate-11). Every delivered
 *   proposal comes with its own frozen `HandoffSettlement`, bound at delivery
 *   to that exact `requestId` and the exact `registration` it was delivered
 *   under. Only that object can answer the hand-off: there is no lookup by
 *   `requestId`, so a proposal this client never delivered can't be answered
 *   at all, and the client keeps NO per-proposal state (no correlation table,
 *   nothing to evict). Whoever holds the settlement owns the answer: the view
 *   keeps the open dialog's settlement for as long as that dialog lives, and
 *   a busy decline's settlement is dropped once its call settles. Any number
 *   of busy declines, confirmed or not, therefore can never affect the open
 *   dialog's settlement. Once its decline has been confirmed, the settlement
 *   is spent: later calls resolve `false` without sending anything.
 *   `settle(accepted)` resolves `true` only for the desktop's authoritative
 *   receipt echoing that exact `requestId` and `registration` with
 *   disposition `recorded` (acceptance) or `final` (decline). A transport
 *   failure, a refusal, or any other reply (including `null`) is `false`:
 *   never read as confirmation. Never rejects, never surfaces engine text.
 *
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax and type-only imports. The URL
 * validator is injected (the shipping app passes `validateAddDownloadUrl`).
 */

import type { AddDownloadUrlValidation } from '../windows/add-download-model';
import type { DownloadTransport, TransportEvent } from './download-client';

export const HANDOFF_EVENT = 'bridge://open-add-dialog';
export const HANDOFF_READY_COMMAND = 'bridge_handoff_ready';
export const HANDOFF_SETTLE_COMMAND = 'bridge_settle_handoff';

/** The only `authorization` value the desktop sends (QA-02). */
const BROWSER_SESSION = 'browser_session';

/** Same acceptance as the desktop and the extension: UUID v1-5, RFC 4122 variant. */
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIME = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const MAX_TITLE = 256;
const MAX_FILE_NAME = 255;

/** Events held while the ready reply is outstanding (the desktop admits at most 2 pending). */
export const DEFAULT_MAX_PRE_READY = 8;
/** A held event older than this is dropped (the desktop's handler budget is 1.5 s). */
export const DEFAULT_PRE_READY_MAX_AGE_MS = 1_500;
export type HandoffKind = 'download' | 'media_stream' | 'social_video';
const KINDS: ReadonlySet<string> = new Set<HandoffKind>(['download', 'media_stream', 'social_video']);

/** A validated hand-off. Display fields are optional hints only. */
export interface HandoffProposal {
  readonly requestId: string;
  /** Exactly the string the dialog's URL validator accepted. */
  readonly url: string;
  readonly kind: HandoffKind;
  /** Host of the page the download started from (display only; the page URL itself is not kept). */
  readonly pageHost: string | null;
  readonly pageTitle: string | null;
  readonly suggestedFileName: string | null;
  readonly mimeType: string | null;
  readonly fileSize: number | null;
  /**
   * QA-02: the desktop holds the browser's cookies for exactly this URL in
   * memory (`authorization: 'browser_session'`). The page never sees them; it
   * only passes `requestId` as `handoffRequestId` when it probes / creates
   * this download after accepting the hand-off.
   */
  readonly browserSession: boolean;
}

export type HandoffUrlValidator = (raw: string) => AddDownloadUrlValidation;

/**
 * The only handle that can answer one delivered hand-off. Bound at delivery
 * to exactly `requestId` and the `registration` it was delivered under; it
 * never looks anything up and never changes either value.
 */
export interface HandoffSettlement {
  readonly requestId: string;
  readonly registration: number;
  /**
   * `true` only for the desktop's receipt for this exact ID and registration
   * (`recorded` for an acceptance, `final` for a decline); `false` for
   * anything else, and without any call once a decline was confirmed.
   */
  readonly settle: (accepted: boolean) => Promise<boolean>;
}

export interface HandoffSource {
  /**
   * Listener first, then `bridge_handoff_ready`. Returns an idempotent stop.
   * Each delivered proposal comes with its own settlement.
   */
  readonly start: (onProposal: (proposal: HandoffProposal, settlement: HandoffSettlement) => void) => () => void;
}

/** Test seams and bounds; the shipping app passes none. */
export interface HandoffClientOptions {
  readonly maxPreReady?: number;
  readonly preReadyMaxAgeMs?: number;
  /** Monotonic milliseconds. */
  readonly now?: () => number;
}

/** A registration is a positive safe integer (`Number.MAX_SAFE_INTEGER` bound, as on the desktop). */
export function readRegistration(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** `bridge_handoff_ready` reply `{ registration }`; null when malformed. */
export function readReadyReply(raw: unknown): number | null {
  try {
    return isRecord(raw) ? readRegistration(own(raw, 'registration')) : null;
  } catch {
    return null;
  }
}

/** The event's own `registration`; null when missing or malformed. */
function readEventRegistration(raw: unknown): number | null {
  try {
    return isRecord(raw) ? readRegistration(own(raw, 'registration')) : null;
  } catch {
    return null;
  }
}

/**
 * `bridge_settle_handoff` receipt: exactly the sent `requestId` and
 * `registration`, with `recorded` for an acceptance or `final` for a decline.
 */
export function isSettleReceipt(raw: unknown, requestId: string, registration: number, accepted: boolean): boolean {
  try {
    return (
      isRecord(raw) &&
      own(raw, 'requestId') === requestId &&
      own(raw, 'registration') === registration &&
      own(raw, 'disposition') === (accepted ? 'recorded' : 'final')
    );
  } catch {
    return false;
  }
}

function defaultNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function boundedCount(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

const ignore = (): void => {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function optionalText(value: unknown, max: number): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text === '' || text.length > max || UNSAFE_TEXT.test(text)) return false;
  return text;
}

/** Validates an untrusted event payload; null when anything is off. */
export function readHandoffEvent(raw: unknown, validateUrl: HandoffUrlValidator): HandoffProposal | null {
  try {
    if (!isRecord(raw)) return null;
    const requestId = own(raw, 'requestId');
    const probeRequest = own(raw, 'probeRequest');
    const source = own(raw, 'source');
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return null;
    const authorization = own(raw, 'authorization');
    if (authorization !== undefined && authorization !== BROWSER_SESSION) return null;
    if (!isRecord(probeRequest)) return null;
    // Credentials must never reach this page; their mere presence voids it.
    if (own(probeRequest, 'headers') !== undefined || own(probeRequest, 'cookies') !== undefined) return null;

    const url = own(probeRequest, 'url');
    if (typeof url !== 'string') return null;
    const validation = validateUrl(url);
    if (!validation.ok || validation.url !== url) return null;

    let pageHost: string | null = null;
    const pageUrl = own(probeRequest, 'pageUrl');
    if (pageUrl !== undefined) {
      if (typeof pageUrl !== 'string') return null;
      const page = validateUrl(pageUrl);
      if (!page.ok || page.url !== pageUrl) return null;
      pageHost = new URL(pageUrl).host;
    }

    const suggestedFileName = optionalText(own(probeRequest, 'suggestedFileName'), MAX_FILE_NAME);
    if (suggestedFileName === false) return null;

    if (!isRecord(source)) return null;
    const kind = own(source, 'kind');
    if (typeof kind !== 'string' || !KINDS.has(kind)) return null;
    const pageTitle = optionalText(own(source, 'pageTitle'), MAX_TITLE);
    if (pageTitle === false) return null;
    const rawMime = own(source, 'mimeType');
    let mimeType: string | null = null;
    if (rawMime !== undefined) {
      if (typeof rawMime !== 'string' || !MIME.test(rawMime)) return null;
      mimeType = rawMime;
    }
    const rawSize = own(source, 'fileSize');
    let fileSize: number | null = null;
    if (rawSize !== undefined) {
      if (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0) return null;
      fileSize = rawSize;
    }

    return Object.freeze({
      requestId,
      url,
      kind: kind as HandoffKind,
      pageHost,
      pageTitle,
      suggestedFileName,
      mimeType,
      fileSize,
      browserSession: authorization === BROWSER_SESSION,
    });
  } catch {
    return null;
  }
}

function callQuietly(fn: () => unknown): void {
  try {
    const result = fn();
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
      Promise.resolve(result).then(ignore, ignore);
    }
  } catch {
    // A failing unlisten must not break teardown.
  }
}

function callTransport(transport: DownloadTransport, command: string, args: Record<string, unknown>): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    try {
      Promise.resolve(transport.invoke(command, args)).then(resolve, reject);
    } catch (error) {
      reject(error);
    }
  });
}

/** A hand-off received before the start's own registration was known. */
interface HeldEvent {
  readonly proposal: HandoffProposal;
  readonly registration: number;
  readonly at: number;
}

const SKIPPED: unique symbol = Symbol('skipped');

/**
 * The settlement for exactly one delivery. Its identity lives only in this
 * closure: the client keeps no reference, so it is released with its holder.
 */
function createSettlement(transport: DownloadTransport, requestId: string, registration: number): HandoffSettlement {
  // A confirmed decline is the browser's final disposition for this hand-off.
  let spent = false;
  const settle = (accepted: boolean): Promise<boolean> => {
    if (spent || typeof accepted !== 'boolean') return Promise.resolve(false);
    return callTransport(transport, HANDOFF_SETTLE_COMMAND, { requestId, accepted, registration }).then(
      (reply) => {
        const confirmed = isSettleReceipt(reply, requestId, registration, accepted);
        if (confirmed && !accepted) spent = true;
        return confirmed;
      },
      () => false,
    );
  };
  return Object.freeze({ requestId, registration, settle });
}

export function createHandoffClient(
  transport: DownloadTransport,
  validateUrl: HandoffUrlValidator,
  options: HandoffClientOptions = {},
): HandoffSource {
  const maxPreReady = boundedCount(options.maxPreReady, DEFAULT_MAX_PRE_READY);
  const preReadyMaxAgeMs = boundedCount(options.preReadyMaxAgeMs, DEFAULT_PRE_READY_MAX_AGE_MS);
  const now = typeof options.now === 'function' ? options.now : defaultNow;

  // Only the most recent start may deliver to its callback.
  let ownerToken = 0;
  // Ready calls run one after another, in start order.
  let readyChain: Promise<unknown> = Promise.resolve();
  // Highest registration any ready reply of this client named. A start whose
  // own registration is lower has been superseded at the desktop.
  let highestRegistration = 0;
  // No per-proposal state: each delivery's settlement is owned by its receiver.

  const start = (onProposal: (proposal: HandoffProposal, settlement: HandoffSettlement) => void): (() => void) => {
    ownerToken += 1;
    const token = ownerToken;
    let stopped = false;
    let release: (() => void) | null = null;
    // 'listening': listen pending; 'registering': ready pending;
    // 'ready': registration known; 'failed': unknown forever (drop all).
    let phase: 'listening' | 'registering' | 'ready' | 'failed' = 'listening';
    let registration: number | null = null;
    let held: HeldEvent[] = [];

    const owns = (): boolean => !stopped && token === ownerToken;

    const deliver = (proposal: HandoffProposal, eventRegistration: number): void => {
      if (!owns() || registration === null || eventRegistration !== registration) return;
      if (highestRegistration > registration) return;
      const settlement = createSettlement(transport, proposal.requestId, registration);
      try {
        onProposal(proposal, settlement);
      } catch {
        // The view's own failure leaves the hand-off unacknowledged (fail open).
      }
    };

    const handler = (event: TransportEvent): void => {
      if (!owns() || phase === 'failed') return;
      let payload: unknown;
      try {
        payload = event.payload;
      } catch {
        return;
      }
      const eventRegistration = readEventRegistration(payload);
      if (eventRegistration === null) return;
      const proposal = readHandoffEvent(payload, validateUrl);
      if (proposal === null) return;
      if (phase === 'ready') {
        deliver(proposal, eventRegistration);
        return;
      }
      // Not yet known which registration this page holds: hold (bounded).
      if (held.length >= maxPreReady) return;
      held.push({ proposal, registration: eventRegistration, at: now() });
    };

    const fail = (): void => {
      phase = 'failed';
      held = [];
    };

    const onReady = (reply: unknown): void => {
      if (reply === SKIPPED) {
        fail();
        return;
      }
      const value = readReadyReply(reply);
      if (value !== null && value > highestRegistration) highestRegistration = value;
      if (!owns() || value === null || value < highestRegistration) {
        fail();
        return;
      }
      registration = value;
      phase = 'ready';
      const released = held;
      held = [];
      const at = now();
      for (const item of released) {
        if (at - item.at <= preReadyMaxAgeMs) deliver(item.proposal, item.registration);
      }
    };

    let pending: unknown;
    try {
      pending = transport.listen(HANDOFF_EVENT, handler);
    } catch {
      return ignore;
    }
    Promise.resolve(pending).then(
      (unlisten) => {
        if (typeof unlisten !== 'function') return;
        let released = false;
        release = (): void => {
          if (released) return;
          released = true;
          callQuietly(unlisten as () => unknown);
        };
        if (!owns()) {
          release();
          return;
        }
        // Only now can the page receive hand-offs. Serialized behind any
        // earlier start's ready call, and skipped if superseded meanwhile.
        phase = 'registering';
        const answer = readyChain.then(() =>
          owns() ? callTransport(transport, HANDOFF_READY_COMMAND, {}) : SKIPPED,
        );
        readyChain = answer.then(ignore, ignore);
        answer.then(onReady, fail);
      },
      ignore,
    );

    return (): void => {
      if (stopped) return;
      stopped = true;
      held = [];
      if (release !== null) release();
    };
  };

  return Object.freeze({ start });
}
