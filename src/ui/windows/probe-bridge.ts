/**
 * UI-06 probe adapter (SPEC 4.2): turns an injected, typed `invoke` callback
 * into the Add Download window's `AddDownloadProbeHandler`.
 *
 * Not wired to any transport. The app may pass the real Tauri `invoke` later;
 * this module imports no runtime code, touches no globals, keeps no state
 * between probes and logs nothing.
 *
 * Rules (all covered by `probe-bridge.test.ts`):
 * - Call the injected `invoke` exactly once per probe, with exactly
 *   `('probe_url', { req: { url } })`. The URL is passed through untouched.
 * - Resolve with only the fields the window displays (`suggestedFileName`,
 *   `suggestedSaveDir`, `totalBytes`, `resumable`) in a fresh, frozen object.
 *   `url`, `finalUrl` and every other field of the response are dropped.
 *   Exception (Milestone B): when `engineKind` is `hls_dash` / `ytdlp` the
 *   summary also carries `media` (engine, title, duration and the decoded
 *   `formats`); see `decodeMediaSummary`. A malformed media part rejects with
 *   `invalidResponse`.
 * - `totalBytes` must be `null` or a non-negative safe integer; the two
 *   strings must be primitive strings and `resumable` a primitive boolean.
 *   Each field is read once, so the value checked is the value returned.
 *   Anything else (including a response that throws while being read)
 *   rejects with `invalidResponse`.
 * - A signal that is already aborted rejects with `aborted` without calling
 *   `invoke`. An abort after the call has started rejects with `aborted`
 *   straight away; the pending `invoke` is left to settle on its own and its
 *   late outcome is ignored. No Rust-side cancellation is claimed or sent.
 *   If the abort event never reaches the adapter (an earlier listener
 *   stopped it), the probe still rejects with `aborted` once `invoke`
 *   settles: `signal.aborted` is checked again before any outcome.
 * - Any `invoke` failure (synchronous throw, rejection, or a throw while
 *   attaching the Promise handlers) rejects with `failed`. When attaching
 *   throws, the underlying native Promise is still marked handled through
 *   the intrinsic `Promise.prototype.then` (captured at load), so an already
 *   rejected one never becomes an unhandled rejection; its value or reason
 *   is discarded and `invoke` is not called again.
 * - Every rejection is a `ProbeBridgeError` carrying a fixed message from the
 *   frozen `PROBE_BRIDGE_ERROR_MESSAGES` table. The
 *   URL, the abort reason and provider/engine error text are never copied
 *   into it (no `cause` either).
 *
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax and type-only imports.
 */

import type { TauriCommands } from 'contracts/tauri-ipc';
import type { AddDownloadProbeHandler, AddDownloadProbeSummary } from './add-download-model';

/** The frozen `probe_url` command entry from the IPC contract. */
type ProbeUrlCommand = TauriCommands['probe_url'];

/** The one command name this adapter may send. */
const PROBE_URL_COMMAND = 'probe_url';

/**
 * Injected IPC callback, narrowed to the one command this adapter may send.
 * The app wires the real Tauri `invoke` to this later (not part of UI-06).
 */
export type ProbeUrlInvoke = (
  command: 'probe_url',
  args: ProbeUrlCommand['args'],
) => Promise<ProbeUrlCommand['result']>;

export type ProbeBridgeErrorCode = 'aborted' | 'failed' | 'invalidResponse';

/**
 * Fixed rejection messages. None of them include the URL or provider text.
 * `aborted` only says the UI stopped waiting; it does not claim the engine
 * cancelled anything.
 */
export const PROBE_BRIDGE_ERROR_MESSAGES: Readonly<Record<ProbeBridgeErrorCode, string>> = Object.freeze({
  aborted: 'Stopped waiting for the link check.',
  failed: 'Link check failed.',
  invalidResponse: 'Link check returned an unexpected response.',
});

/** The only error type the adapter rejects with. */
export class ProbeBridgeError extends Error {
  readonly code: ProbeBridgeErrorCode;

  constructor(code: ProbeBridgeErrorCode) {
    super(PROBE_BRIDGE_ERROR_MESSAGES[code]);
    this.name = 'ProbeBridgeError';
    this.code = code;
  }
}

/**
 * Intrinsics captured once at module load, before any provider code runs, so
 * a Promise that shadows `then` (own method or getter) cannot redirect them.
 */
const nativePromiseThen = Promise.prototype.then;
const reflectApply = Reflect.apply;
const ignore = (): void => {};

/**
 * Marks a branded native Promise as handled through the intrinsic
 * `Promise.prototype.then`, bypassing any shadowed `then`, so a rejection the
 * adapter could not attach to is never reported as unhandled. Both handlers
 * discard their argument: nothing is copied, logged or rethrown, and the
 * provider is not called again. Anything that is not a native Promise (or
 * whose species lookup throws) is left alone; the throw is swallowed.
 */
function observeQuietly(value: unknown): void {
  try {
    reflectApply(nativePromiseThen, value, [ignore, ignore]);
  } catch {
    // Not a branded native Promise, or its constructor/species lookup threw.
  }
}

// ---------------------------------------------------------------------------
// Media formats (Milestone B)
//
// For `engineKind` `hls_dash` / `ytdlp` the response must also carry typed
// `formats` (frozen `MediaFormatOption[]`). They are decoded field by field
// (each read once) into fresh frozen objects; anything malformed rejects the
// whole response with `invalidResponse`, nothing is repaired. Multipart
// responses are unchanged: their summary keeps exactly the four fields.
// ---------------------------------------------------------------------------

type MediaSummary = NonNullable<AddDownloadProbeSummary['media']>;
type MediaFormat = MediaSummary['formats'][number];

const MEDIA_ENGINES: ReadonlySet<string> = new Set<MediaSummary['engineKind']>(['hls_dash', 'ytdlp']);
/** Upper bound on decoded options (the engine offers at most 12). */
export const MAX_MEDIA_FORMATS = 32;
const MAX_LABEL_LENGTH = 200;
const MAX_TITLE_LENGTH = 1000;
/** Mirrors the engine's safe format-id token (`media::formats`). */
const FORMAT_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._=-]{0,47}$/;
const FORMAT_EXT = /^[a-z0-9]{1,8}$/;
const RESOLUTION = /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** One safe token, or two joined by a single `+` (same grammar as the engine). */
export function isSafeMediaFormatId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('+');
  return parts.length <= 2 && parts.every((part) => FORMAT_TOKEN.test(part));
}

function optionalNumber(value: unknown, valid: (n: number) => boolean): number | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' && valid(value) ? value : undefined;
}

function decodeMediaFormat(raw: unknown): MediaFormat | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Readonly<Record<string, unknown>>;
  const formatId = record.formatId;
  const label = record.label;
  const ext = record.ext;
  const resolutionRaw = record.resolution;
  const fps = optionalNumber(record.fps, (n) => Number.isFinite(n) && n > 0 && n <= 1000);
  const estimatedBytes = optionalNumber(record.estimatedBytes, (n) => Number.isSafeInteger(n) && n >= 0);
  const audioOnly = record.audioOnly;

  if (!isSafeMediaFormatId(formatId)) return null;
  if (
    typeof label !== 'string' ||
    label.length === 0 ||
    label.length > MAX_LABEL_LENGTH ||
    CONTROL_CHARACTER.test(label)
  ) {
    return null;
  }
  if (typeof ext !== 'string' || !FORMAT_EXT.test(ext)) return null;
  let resolution: string | null;
  if (resolutionRaw === undefined || resolutionRaw === null) {
    resolution = null;
  } else if (typeof resolutionRaw === 'string' && RESOLUTION.test(resolutionRaw)) {
    resolution = resolutionRaw;
  } else {
    return null;
  }
  if (fps === undefined || estimatedBytes === undefined) return null;
  if (typeof audioOnly !== 'boolean') return null;
  return Object.freeze({ formatId, label, ext, resolution, fps, estimatedBytes, audioOnly });
}

/**
 * Decodes the media part of a probe response. Returns null when anything is
 * malformed: `formats` missing, empty, too long, a duplicate id, or one bad
 * entry; `title` / `durationSec` present with the wrong type.
 */
export function decodeMediaSummary(
  engineKind: unknown,
  title: unknown,
  durationSec: unknown,
  formats: unknown,
): MediaSummary | null {
  try {
    if (typeof engineKind !== 'string' || !MEDIA_ENGINES.has(engineKind)) return null;
    if (!Array.isArray(formats)) return null;
    const length: unknown = formats.length;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > MAX_MEDIA_FORMATS) {
      return null;
    }
    const decoded: MediaFormat[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < length; index += 1) {
      const format = decodeMediaFormat(formats[index]);
      if (format === null || seen.has(format.formatId)) return null;
      seen.add(format.formatId);
      decoded.push(format);
    }
    let titleValue: string | null;
    if (title === undefined || title === null) {
      titleValue = null;
    } else if (typeof title === 'string' && title.length <= MAX_TITLE_LENGTH && !CONTROL_CHARACTER.test(title)) {
      titleValue = title;
    } else {
      return null;
    }
    const duration = optionalNumber(durationSec, (n) => Number.isFinite(n) && n >= 0);
    if (duration === undefined) return null;
    return Object.freeze({
      engineKind: engineKind as MediaSummary['engineKind'],
      title: titleValue,
      durationSec: duration,
      formats: Object.freeze(decoded),
    });
  } catch {
    return null;
  }
}

/**
 * Validates an untrusted `probe_url` response and copies out only the
 * displayed fields. Returns null when the shape is wrong or reading it throws.
 */
function toSummary(response: unknown): AddDownloadProbeSummary | null {
  try {
    if (typeof response !== 'object' || response === null || Array.isArray(response)) {
      return null;
    }
    const record = response as Readonly<Record<string, unknown>>;

    // Read each field exactly once so a getter cannot change it after the check.
    const suggestedFileName = record.suggestedFileName;
    const suggestedSaveDir = record.suggestedSaveDir;
    const totalBytes = record.totalBytes;
    const resumable = record.resumable;
    const engineKind = record.engineKind;

    if (typeof suggestedFileName !== 'string' || typeof suggestedSaveDir !== 'string') {
      return null;
    }
    if (totalBytes !== null && !(Number.isSafeInteger(totalBytes) && (totalBytes as number) >= 0)) {
      return null;
    }
    if (typeof resumable !== 'boolean') {
      return null;
    }

    const base = {
      suggestedFileName,
      suggestedSaveDir,
      totalBytes: totalBytes as number | null,
      resumable,
    };
    if (typeof engineKind !== 'string' || !MEDIA_ENGINES.has(engineKind)) {
      return Object.freeze(base);
    }
    const media = decodeMediaSummary(engineKind, record.title, record.durationSec, record.formats);
    if (media === null) return null;
    return Object.freeze({ ...base, media });
  } catch {
    return null;
  }
}

/**
 * Builds an `AddDownloadProbeHandler` backed by the injected `invoke`.
 * Each call is independent; aborting one probe never affects another.
 */
export function createProbeBridge(invoke: ProbeUrlInvoke): AddDownloadProbeHandler {
  return (url: string, signal: AbortSignal): Promise<AddDownloadProbeSummary> =>
    new Promise<AddDownloadProbeSummary>((resolve, reject) => {
      if (signal.aborted) {
        reject(new ProbeBridgeError('aborted'));
        return;
      }

      let settled = false;

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(new ProbeBridgeError('aborted'));
      };

      const finish = (summary: AddDownloadProbeSummary | null, failure: ProbeBridgeErrorCode | null): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        // The abort event can be hidden from `onAbort` (an earlier listener
        // may call `stopImmediatePropagation()`), so check the signal itself
        // before either outcome: an aborted probe never succeeds.
        if (signal.aborted) {
          reject(new ProbeBridgeError('aborted'));
          return;
        }
        if (summary !== null) {
          resolve(summary);
        } else {
          reject(new ProbeBridgeError(failure ?? 'failed'));
        }
      };

      signal.addEventListener('abort', onAbort);

      // `invoke` is called exactly once; its raw return value is kept so it can
      // still be observed if wrapping it fails below.
      let raw: unknown;
      try {
        raw = invoke(PROBE_URL_COMMAND, { req: { url } });
      } catch {
        finish(null, 'failed');
        return;
      }

      let pending: Promise<unknown>;
      try {
        // Can throw for a native Promise with a hostile `constructor` getter.
        pending = Promise.resolve(raw);
      } catch {
        observeQuietly(raw);
        finish(null, 'failed');
        return;
      }

      // Both branches are handled, so a late rejection after abort is never
      // reported as unhandled; `finish` ignores anything after settlement.
      // Attaching the handlers can itself throw (a hostile `then` method or
      // getter); that maps to the fixed `failed` error and removes the
      // listener, and the thrown text is never copied. The underlying native
      // Promise is then observed through the intrinsic `then` so an already
      // rejected one does not surface as an unhandled rejection. This happens
      // even when it fulfilled: the outcome stays the fixed `failed`.
      try {
        pending.then(
          (response: unknown) => {
            if (settled) return;
            const summary = toSummary(response);
            finish(summary, summary === null ? 'invalidResponse' : null);
          },
          () => {
            finish(null, 'failed');
          },
        );
      } catch {
        observeQuietly(pending);
        finish(null, 'failed');
      }
    });
}
