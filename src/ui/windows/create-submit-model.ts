/**
 * MVP-UI03 submit controller for the add-download dialog (SPEC 4.2).
 *
 * Isolated and offline: it receives an injected `CreateDownloadHandler` (for
 * example the one built by `createCreateDownloadBridge`) and is not wired to
 * any dialog, IPC transport, network or disk. It imports no runtime code,
 * touches no globals and logs nothing.
 *
 * Rules (all covered by `create-submit-model.test.ts`):
 * - Building the controller calls nothing. State starts at `idle`.
 * - One in-flight submit. `submit(input)` from `idle` or `failed` moves to
 *   `submitting` synchronously and calls the handler exactly once with the
 *   caller's input object, untouched (not copied, frozen or rewritten).
 * - Duplicate clicks never create a second job. While `submitting`, and after
 *   `accepted`, `submit` does not call the handler; it returns the same
 *   promise as the attempt that is in flight or that was accepted. The input
 *   of an ignored click is not read. This also holds for re-entrant calls made
 *   from inside the handler, from a state listener, or from a getter on the
 *   input: the attempt is reserved before the input is read at all.
 * - An input whose `startImmediately` cannot be read (a throwing getter) moves
 *   straight to `failed` with `requested: 'queue'`, without calling the
 *   handler; the thrown value is dropped and `submit` does not throw.
 * - A rejected (or synchronously throwing) create moves to `failed`. The raw
 *   error is dropped: it is neither stored nor exposed, so no URL, header,
 *   cookie or provider text leaks through the state. The UI shows its own
 *   localized copy. From `failed`, `submit` is a retry: it calls the handler
 *   again, once, with whatever input the retry passes.
 * - `submit(input, create)` may name the handler for that one attempt (a
 *   dialog passes its current callback at click time, so one controller can
 *   outlive callback replacement). Without it the constructor's handler is
 *   used, so existing callers are unchanged. The override is only consulted
 *   once an attempt is actually reserved; ignored clicks call nothing.
 * - `submit` never rejects and never throws; it resolves with the settled
 *   state snapshot (`accepted` or `failed`).
 * - `accepted` means only that the backend returned a record for the request
 *   (the job exists: queued or started). It never means the file is complete.
 *   There is no completed phase here; completion comes later from download
 *   state events, not from this controller. The returned DTO is kept as the
 *   same reference and is never read (not even `status`), copied, frozen or
 *   mutated. `requested` records what the user asked for, taken from the
 *   frozen `CreateDownloadInput.startImmediately` (true = start now, false =
 *   add to queue); it is not a claim about what the backend did.
 * - State snapshots are frozen and keep their identity until the next
 *   transition, so they can back `useSyncExternalStore` later. Listeners are
 *   called synchronously after each transition; a throwing listener is
 *   ignored and does not affect the controller or other listeners. Every
 *   listener observes a transition before the next one: a retry submitted
 *   from inside a listener (for example on `failed`) is reserved at once, but
 *   it reads its input, moves to `submitting` and calls the handler only after
 *   all listeners have seen the failed snapshot.
 * - Listener-requested retries run on a trampoline, not by recursion. If such
 *   a retry fails synchronously (its `startImmediately` getter throws) and a
 *   listener retries again, the next start is picked up by the loop already
 *   draining, so a long chain uses constant stack depth. Every attempt in the
 *   chain is still its own promise, still single-flight, and resolves with its
 *   own sanitized failed snapshot. A failed attempt is settled before
 *   listeners are told, so a chain resolves in attempt order.
 *
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax and type-only imports.
 */

import type { CreateDownloadArgs, CreateDownloadHandler, CreateDownloadResult } from './create-download-bridge';

/** `CreateDownloadInput`, as frozen in the contract. */
export type CreateSubmitInput = CreateDownloadArgs['input'];

/** What the user asked for, from `startImmediately`: start now or add to the queue. */
export type CreateSubmitRequested = 'start' | 'queue';

export interface CreateSubmitIdleState {
  readonly phase: 'idle';
}

export interface CreateSubmitSubmittingState {
  readonly phase: 'submitting';
  readonly requested: CreateSubmitRequested;
}

/** The backend accepted the request and returned a record. Not "file completed". */
export interface CreateSubmitAcceptedState {
  readonly phase: 'accepted';
  readonly requested: CreateSubmitRequested;
  /** The returned `DownloadItemDto`, same reference, never inspected here. */
  readonly item: CreateDownloadResult;
}

/** The create failed. No error detail is retained; the UI renders its own copy. */
export interface CreateSubmitFailedState {
  readonly phase: 'failed';
  readonly requested: CreateSubmitRequested;
}

export type CreateSubmitState =
  | CreateSubmitIdleState
  | CreateSubmitSubmittingState
  | CreateSubmitAcceptedState
  | CreateSubmitFailedState;

/** What `submit` resolves with. */
export type CreateSubmitSettledState = CreateSubmitAcceptedState | CreateSubmitFailedState;

export type CreateSubmitListener = () => void;

export interface CreateSubmitController {
  /** Current frozen snapshot; same reference until the next transition. */
  getState(): CreateSubmitState;
  /**
   * Submits once. From `idle`/`failed` calls the handler; from
   * `submitting`/`accepted` returns the existing attempt without calling it.
   * Never rejects.
   *
   * `create`, when given, is the handler for this attempt only (for example
   * the dialog's current callback, read at click time); otherwise the handler
   * the controller was built with is used. It never bypasses the single-flight
   * or accepted lock: an ignored click calls neither handler.
   */
  submit(input: CreateSubmitInput, create?: CreateDownloadHandler): Promise<CreateSubmitSettledState>;
  /** Registers a change listener; returns an idempotent unsubscribe. */
  subscribe(listener: CreateSubmitListener): () => void;
}

const IDLE_STATE: CreateSubmitIdleState = Object.freeze({ phase: 'idle' });

/** True when a click on the submit button would start a create (idle or retry). */
export function canSubmit(state: CreateSubmitState): boolean {
  return state.phase === 'idle' || state.phase === 'failed';
}

/** Builds a controller around the injected create handler. Calls nothing. */
export function createSubmitController(defaultCreate: CreateDownloadHandler): CreateSubmitController {
  let state: CreateSubmitState = IDLE_STATE;
  /** The attempt reserved, in flight or accepted; replaced only by a retry after `failed`. */
  let current: Promise<CreateSubmitSettledState> | null = null;
  /**
   * Single-flight reservation. Set before the input is read or anything can
   * re-enter; cleared only when an attempt fails; kept after `accepted`.
   */
  let reserved = false;
  /** True while listeners are being told about a transition. */
  let notifying = false;
  /** A start requested from inside a listener; runs once every listener has been notified. */
  let queuedStart: (() => void) | null = null;
  /** True while queued starts are being run; nested transitions leave them to this loop. */
  let draining = false;
  const listeners = new Set<CreateSubmitListener>();

  const setState = (next: CreateSubmitState): void => {
    state = next;
    notifying = true;
    try {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A faulty listener must not break the controller or other listeners.
        }
      }
    } finally {
      notifying = false;
    }
    // Every listener has now observed `next`; only then may a retry it asked for begin.
    // Trampoline: a transition made by a queued start (for example its own
    // synchronous failure) leaves any further queued start to the loop that is
    // already draining, so a chain of listener retries never grows the stack.
    if (draining) return;
    draining = true;
    try {
      while (queuedStart !== null) {
        const run = queuedStart;
        queuedStart = null;
        run();
      }
    } finally {
      draining = false;
    }
  };

  const fail = (requested: CreateSubmitRequested, settle: (settled: CreateSubmitSettledState) => void): void => {
    // No reason is taken: it may carry the URL, headers or provider text.
    reserved = false;
    const failed: CreateSubmitFailedState = Object.freeze({ phase: 'failed', requested });
    // Settle before notifying: promise callbacks run later anyway, and a retry
    // a listener requests then starts only after this attempt has its result,
    // so a chain of retries resolves in attempt order.
    settle(failed);
    setState(failed);
  };

  const start = (
    input: CreateSubmitInput,
    create: CreateDownloadHandler,
    settle: (settled: CreateSubmitSettledState) => void,
  ): void => {
    let requested: CreateSubmitRequested;
    try {
      // Read once, under the reservation: a re-entrant getter gets the reserved attempt.
      requested = input.startImmediately === true ? 'start' : 'queue';
    } catch {
      // An unreadable input never reaches the handler. 'queue' is what any
      // non-true `startImmediately` maps to, so it claims no "start now".
      fail('queue', settle);
      return;
    }

    const submitting: CreateSubmitSubmittingState = Object.freeze({ phase: 'submitting', requested });
    setState(submitting);

    // A fresh native Promise: a synchronous throw from the handler becomes a
    // rejection, and the outcome handlers are attached exactly once.
    const pending = new Promise<CreateDownloadResult>((resolve) => {
      resolve(create(input));
    });

    pending.then(
      (item) => {
        const accepted: CreateSubmitAcceptedState = Object.freeze({ phase: 'accepted', requested, item });
        setState(accepted);
        settle(accepted);
      },
      () => {
        fail(requested, settle);
      },
    );
  };

  const submit = (input: CreateSubmitInput, create?: CreateDownloadHandler): Promise<CreateSubmitSettledState> => {
    if (reserved && current !== null) {
      return current;
    }
    // Chosen once per attempt; an ignored click above never reaches this.
    const handler = create ?? defaultCreate;

    // Reserve before touching the input, so nothing that re-enters (an input
    // getter, a listener, the handler) can start a second create.
    reserved = true;
    let settle: (settled: CreateSubmitSettledState) => void = () => {};
    const attempt = new Promise<CreateSubmitSettledState>((resolve) => {
      settle = resolve;
    });
    current = attempt;

    if (notifying) {
      // Called from a listener (a retry from a failure listener): let the
      // remaining listeners observe the failed state first.
      queuedStart = () => start(input, handler, settle);
    } else {
      start(input, handler, settle);
    }

    return attempt;
  };

  return Object.freeze({
    getState: (): CreateSubmitState => state,
    submit,
    subscribe: (listener: CreateSubmitListener): (() => void) => {
      listeners.add(listener);
      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
  });
}
