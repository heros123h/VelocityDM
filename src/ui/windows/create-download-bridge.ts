/**
 * MVP-UI01 create adapter (SPEC 4.2): turns an injected, typed, create-only
 * `invoke` callback into a `CreateDownloadHandler`.
 *
 * Offline only. Not wired to any transport or UI hook. The app may pass the
 * real Tauri `invoke` later; this module imports no runtime code, touches no
 * globals, keeps no state between calls and logs nothing.
 *
 * Rules (all covered by `create-download-bridge.test.ts`):
 * - Building the handler calls nothing. Each handler call invokes the injected
 *   callback exactly once, with exactly `('create_download', { input })`. The
 *   envelope is a fresh, frozen object whose only key is `input`; `input` is
 *   the caller's object, passed through untouched (not copied, not frozen).
 *   There is no retry, batching or fallback command.
 * - On success the handler resolves with the returned `DownloadItemDto`
 *   itself: same reference, not copied, frozen or mutated, and no fields
 *   added. The adapter never reads `status`, progress, checksum or
 *   `completedAt`; a resolved value means only that the backend returned a
 *   record for the request. It never means the file is complete, even when
 *   the DTO says `completed`; completion comes from later state events.
 * - Any invocation failure (synchronous throw, rejection, a throw while
 *   wrapping or attaching to the returned Promise, or a result that is still
 *   a thenable) rejects with a `CreateDownloadBridgeError` carrying the fixed
 *   `CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE`. The URL, the input and the
 *   provider/engine error are never copied into it (no `cause` either) and
 *   never logged.
 * - Handlers are attached through the intrinsic `Promise.prototype.then`
 *   (captured at load), so a shadowed `then` on the returned native Promise
 *   cannot redirect or swallow the outcome, and an already rejected one never
 *   becomes an unhandled rejection.
 *
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax and type-only imports.
 */

import type { TauriCommands } from 'contracts/tauri-ipc';

/** The frozen `create_download` command entry from the IPC contract. */
type CreateDownloadCommand = TauriCommands['create_download'];

/** Exactly `{ input: CreateDownloadInput }`, as frozen in the contract. */
export type CreateDownloadArgs = CreateDownloadCommand['args'];

/** `DownloadItemDto`, as frozen in the contract. */
export type CreateDownloadResult = CreateDownloadCommand['result'];

/** The one command name this adapter may send. */
const CREATE_DOWNLOAD_COMMAND = 'create_download';

/**
 * Injected IPC callback, narrowed to the one command this adapter may send.
 * The app wires the real Tauri `invoke` to this later (not part of MVP-UI01).
 */
export type CreateDownloadInvoke = (
  command: 'create_download',
  args: CreateDownloadArgs,
) => Promise<CreateDownloadResult>;

/** What the UI calls to submit one confirmed download. */
export type CreateDownloadHandler = (input: CreateDownloadArgs['input']) => Promise<CreateDownloadResult>;

/** Fixed rejection message. It never includes the URL, input or provider text. */
export const CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE = 'Could not add the download.';

/** The only error type the adapter rejects with. */
export class CreateDownloadBridgeError extends Error {
  readonly code: 'failed';

  constructor() {
    super(CREATE_DOWNLOAD_BRIDGE_ERROR_MESSAGE);
    this.name = 'CreateDownloadBridgeError';
    this.code = 'failed';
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
 * Marks a branded native Promise as handled through the intrinsic `then`, so a
 * rejection the adapter could not attach to is never reported as unhandled.
 * Both handlers discard their argument. Anything that is not a native Promise
 * (or whose species lookup throws) is left alone; the throw is swallowed.
 */
function observeQuietly(value: unknown): void {
  try {
    reflectApply(nativePromiseThen, value, [ignore, ignore]);
  } catch {
    // Not a branded native Promise, or its constructor/species lookup threw.
  }
}

/**
 * True when resolving with `value` would hand control to provider code (a
 * callable `then`) or when looking that up throws. Only `then` is read; no DTO
 * field such as `status` is inspected.
 */
function isUnsafeToResolve(value: unknown): boolean {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return false;
  }
  try {
    return typeof (value as { readonly then?: unknown }).then === 'function';
  } catch {
    return true;
  }
}

/**
 * Builds a `CreateDownloadHandler` backed by the injected `invoke`.
 * Each call is independent and sends exactly one `create_download`.
 */
export function createCreateDownloadBridge(invoke: CreateDownloadInvoke): CreateDownloadHandler {
  return (input: CreateDownloadArgs['input']): Promise<CreateDownloadResult> =>
    new Promise<CreateDownloadResult>((resolve, reject) => {
      const fail = (): void => {
        reject(new CreateDownloadBridgeError());
      };

      // `invoke` is called exactly once; its raw return value is kept so it can
      // still be observed if wrapping it fails below.
      let raw: unknown;
      try {
        raw = invoke(CREATE_DOWNLOAD_COMMAND, Object.freeze({ input }));
      } catch {
        fail();
        return;
      }

      let pending: Promise<unknown>;
      try {
        // Can throw for a native Promise with a hostile `constructor` getter.
        pending = Promise.resolve(raw);
      } catch {
        observeQuietly(raw);
        fail();
        return;
      }

      // Attach through the intrinsic `then` so a shadowed `then` on a native
      // Promise is bypassed. A hostile species constructor can still make this
      // throw; that maps to the fixed error and the Promise is observed.
      try {
        reflectApply(nativePromiseThen, pending, [
          (dto: unknown) => {
            if (isUnsafeToResolve(dto)) {
              fail();
              return;
            }
            resolve(dto as CreateDownloadResult);
          },
          () => {
            fail();
          },
        ]);
      } catch {
        observeQuietly(pending);
        fail();
      }
    });
}
