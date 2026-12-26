/**
 * Media tools client (Milestone B, SPEC 4.2 / UI-07).
 *
 * Wraps the two existing commands behind an injected transport (the public
 * Tauri `invoke` / `listen` in the app, in-memory fakes in tests):
 *
 * - `getStatus()` -> `get_media_tools_status` (read-only: versions of the
 *   verified app-owned sidecars; an empty string means missing or failed
 *   verification);
 * - `updateYtdlp(onProgress)` -> `update_ytdlp_verified`, with
 *   `media://ytdlp-update-progress` events forwarded while it runs.
 *
 * Rules (covered by `media-tools-client.test.ts`):
 * - Nothing runs at construction. There is no timer, no retry and no
 *   automatic update: `update_ytdlp_verified` is invoked only from an explicit
 *   `updateYtdlp()` call, at most one at a time (a second call while one is
 *   in flight resolves `UpdateInProgress` without invoking anything).
 * - The progress listener is registered before the command is invoked and is
 *   released exactly once when the update settles (also when registering
 *   fails, in which case the command is not invoked).
 * - Every response and event is validated; versions must be short printable
 *   tokens. Failures resolve `{ ok: false, code }` with an identifier-shaped
 *   engine code or a fixed fallback; free text is never surfaced. Nothing
 *   here throws or rejects.
 *
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax and type-only imports.
 */

import type { TauriCommands, TauriEvents } from 'contracts/tauri-ipc';

export const STATUS_COMMAND = 'get_media_tools_status';
export const UPDATE_COMMAND = 'update_ytdlp_verified';
export const UPDATE_PROGRESS_EVENT = 'media://ytdlp-update-progress';

export type MediaToolsInvoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;
export type MediaToolsListen = (
  event: string,
  handler: (event: { readonly payload: unknown }) => void,
) => Promise<() => unknown>;

export interface MediaToolsTransport {
  readonly invoke: MediaToolsInvoke;
  readonly listen: MediaToolsListen;
}

export type MediaToolsStatus = TauriCommands['get_media_tools_status']['result'];
export type YtdlpUpdateProgress = TauriEvents['media://ytdlp-update-progress'];
export type YtdlpUpdateStage = YtdlpUpdateProgress['stage'];

export type MediaToolsStatusOutcome =
  | { readonly ok: true; readonly status: MediaToolsStatus }
  | { readonly ok: false; readonly code: string };

export type YtdlpUpdateOutcome =
  | { readonly ok: true; readonly oldVersion: string; readonly newVersion: string; readonly upToDate: boolean }
  | { readonly ok: false; readonly code: string };

export interface MediaToolsClient {
  readonly getStatus: () => Promise<MediaToolsStatusOutcome>;
  readonly updateYtdlp: (onProgress?: (progress: YtdlpUpdateProgress) => void) => Promise<YtdlpUpdateOutcome>;
}

const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Printable ASCII, no spaces; the engine's version tokens are like this. */
const VERSION_PATTERN = /^[\x21-\x7e]{1,64}$/;
const STAGES: ReadonlySet<string> = new Set<YtdlpUpdateStage>(['fetching', 'verifying_sha256', 'completed', 'error']);

function code(reason: unknown, fallback: string): string {
  return typeof reason === 'string' && CODE_PATTERN.test(reason) ? reason : fallback;
}

/** Empty (missing tool) or a version token; anything else is invalid. */
function readVersion(value: unknown): string | null {
  if (value === '') return '';
  return typeof value === 'string' && VERSION_PATTERN.test(value) ? value : null;
}

function readObject(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

/** Validated, frozen progress event, or null. */
export function readUpdateProgress(payload: unknown): YtdlpUpdateProgress | null {
  try {
    const record = readObject(payload);
    if (record === null) return null;
    const stage = record.stage;
    const percent = record.percent;
    const message = record.message;
    if (typeof stage !== 'string' || !STAGES.has(stage)) return null;
    if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 0 || percent > 100) return null;
    if (typeof message !== 'string' || !(message === '' || CODE_PATTERN.test(message))) return null;
    return Object.freeze({ stage: stage as YtdlpUpdateStage, percent, message });
  } catch {
    return null;
  }
}

export function createMediaToolsClient(transport: MediaToolsTransport): MediaToolsClient {
  let updating = false;

  const call = (command: string): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      try {
        Promise.resolve(transport.invoke(command, {})).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });

  const getStatus = (): Promise<MediaToolsStatusOutcome> =>
    call(STATUS_COMMAND).then(
      (result): MediaToolsStatusOutcome => {
        try {
          const record = readObject(result);
          if (record === null) return { ok: false, code: 'InvalidResponse' };
          const ytdlpVersion = readVersion(record.ytdlpVersion);
          const ffmpegVersion = readVersion(record.ffmpegVersion);
          if (ytdlpVersion === null || ffmpegVersion === null) return { ok: false, code: 'InvalidResponse' };
          return { ok: true, status: Object.freeze({ ytdlpVersion, ffmpegVersion }) };
        } catch {
          return { ok: false, code: 'InvalidResponse' };
        }
      },
      (reason: unknown): MediaToolsStatusOutcome => ({ ok: false, code: code(reason, 'Failed') }),
    );

  const updateYtdlp = (onProgress?: (progress: YtdlpUpdateProgress) => void): Promise<YtdlpUpdateOutcome> => {
    if (updating) return Promise.resolve({ ok: false, code: 'UpdateInProgress' });
    updating = true;

    let released = false;
    let unlisten: (() => unknown) | null = null;
    const release = (): void => {
      if (released) return;
      released = true;
      const fn = unlisten;
      unlisten = null;
      if (fn === null) return;
      try {
        const result = fn();
        if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
          Promise.resolve(result).then(
            () => {},
            () => {},
          );
        }
      } catch {
        // An unlisten that throws must not break the update result.
      }
    };
    const finish = (outcome: YtdlpUpdateOutcome): YtdlpUpdateOutcome => {
      release();
      updating = false;
      return outcome;
    };

    const handler = (event: { readonly payload: unknown }): void => {
      if (released) return;
      let payload: unknown;
      try {
        payload = event.payload;
      } catch {
        return;
      }
      const progress = readUpdateProgress(payload);
      if (progress === null || onProgress === undefined) return;
      try {
        onProgress(progress);
      } catch {
        // A faulty progress callback must not affect the update.
      }
    };

    const registered = new Promise<void>((resolve, reject) => {
      try {
        Promise.resolve(transport.listen(UPDATE_PROGRESS_EVENT, handler)).then((fn) => {
          if (typeof fn !== 'function') {
            reject(new Error('listen failed'));
            return;
          }
          unlisten = fn as () => unknown;
          resolve();
        }, reject);
      } catch (error) {
        reject(error);
      }
    });

    return registered.then(
      () =>
        call(UPDATE_COMMAND).then(
          (result): YtdlpUpdateOutcome => {
            try {
              const record = readObject(result);
              const oldVersion = record === null ? null : readVersion(record.oldVersion);
              const newVersion = record === null ? null : readVersion(record.newVersion);
              if (oldVersion === null || newVersion === null || newVersion === '') {
                return finish({ ok: false, code: 'InvalidResponse' });
              }
              return finish({ ok: true, oldVersion, newVersion, upToDate: oldVersion === newVersion });
            } catch {
              return finish({ ok: false, code: 'InvalidResponse' });
            }
          },
          (reason: unknown): YtdlpUpdateOutcome => finish({ ok: false, code: code(reason, 'Failed') }),
        ),
      (): YtdlpUpdateOutcome => finish({ ok: false, code: 'EventsUnavailable' }),
    );
  };

  return Object.freeze({ getStatus, updateYtdlp });
}
