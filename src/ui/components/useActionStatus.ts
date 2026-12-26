import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActionOutcome } from '../backend/download-client';
import { errorText } from '../format';
import { useI18n, type Messages } from '../i18n';

/** Localized text chosen at render time, so a language switch updates it. */
export type MessageSelector = (messages: Messages) => string;

export interface ActionStatus {
  /** True while a request is in flight. */
  readonly pending: boolean;
  /** Text for a polite live region: pending, accepted or failed. */
  readonly message: string;
  /** True when the last settled request failed. */
  readonly failed: boolean;
  /**
   * Sends one request unless one is already in flight. `start` must not throw
   * or reject (the client's controls never do). `accepted` is shown only when
   * the engine accepted the request; it never claims the effect happened.
   */
  readonly run: (start: () => Promise<ActionOutcome>, accepted: MessageSelector) => void;
  /** Clears the message (for example when the selection changes). */
  readonly reset: () => void;
}

type StatusState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'pending' }
  | { readonly phase: 'accepted'; readonly text: MessageSelector }
  | { readonly phase: 'failed'; readonly code: string | null };

const IDLE: StatusState = { phase: 'idle' };
const PENDING: StatusState = { phase: 'pending' };

/**
 * Single-flight request state for one group of controls. Results that settle
 * after unmount, or after `reset`, are ignored.
 */
export function useActionStatus(): ActionStatus {
  const { messages } = useI18n();
  const [state, setState] = useState<StatusState>(IDLE);
  const tokenRef = useRef(0);
  const pendingRef = useRef(false);

  useEffect(
    () => () => {
      tokenRef.current += 1;
      pendingRef.current = false;
    },
    [],
  );

  const run = useCallback((start: () => Promise<ActionOutcome>, accepted: MessageSelector): void => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    const token = (tokenRef.current += 1);
    setState(PENDING);
    let request: Promise<ActionOutcome>;
    try {
      request = Promise.resolve(start());
    } catch {
      request = Promise.resolve({ ok: false, code: 'Failed' });
    }
    request.then(
      (outcome) => {
        if (token !== tokenRef.current) return;
        pendingRef.current = false;
        setState(outcome.ok ? { phase: 'accepted', text: accepted } : { phase: 'failed', code: outcome.code });
      },
      () => {
        if (token !== tokenRef.current) return;
        pendingRef.current = false;
        setState({ phase: 'failed', code: null });
      },
    );
  }, []);

  const reset = useCallback((): void => {
    tokenRef.current += 1;
    pendingRef.current = false;
    setState(IDLE);
  }, []);

  let message = '';
  if (state.phase === 'pending') message = messages.actionResults.pending;
  else if (state.phase === 'accepted') message = state.text(messages);
  else if (state.phase === 'failed') message = messages.actionResults.failed(errorText(messages, state.code));

  return { pending: state.phase === 'pending', message, failed: state.phase === 'failed', run, reset };
}
