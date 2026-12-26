import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type SyntheticEvent,
} from 'react';
import {
  INERT_DOWNLOADS_SNAPSHOT,
  type CreateDraftBinding,
  type DownloadControls,
  type DownloadsSnapshot,
  type DownloadStore,
  type HandoffDialogBindings,
} from './backend/download-client';
import type { HandoffProposal, HandoffSettlement, HandoffSource } from './backend/handoff-client';
import type { MediaToolsClient } from './backend/media-tools-client';
import { CATEGORIES, DEFAULT_CATEGORY_ID, getCategory, type CategoryId } from './categories';
import { INITIAL_CONNECTION_STATE, type BackendConnectionState } from './connection';
import { DownloadsView } from './components/DownloadsView';
import { Sidebar } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import { useI18n } from './i18n';
import { AddDownloadWindow, type AddDownloadCreateSubmit } from './windows/AddDownloadWindow';
import type { AddDownloadProbeHandler } from './windows/add-download-model';

const MAIN_ID = 'downloads-main';

/** The engine store plus its controls; the shipping download client satisfies this. */
export type AppDownloads = DownloadStore & DownloadControls;

// Used when no download client is injected (inert shell): never notifies and
// always reports the frozen disconnected snapshot.
const subscribeNothing = (): (() => void) => () => {};
const getInertSnapshot = (): DownloadsSnapshot => INERT_DOWNLOADS_SNAPSHOT;

export interface AppProps {
  /**
   * Optional link-check handler, injected by the caller (for example a future
   * IPC adapter). App never creates one itself; it only forwards it to
   * AddDownloadWindow. When absent, the window keeps its "link checking isn't
   * connected" state with the check button disabled.
   */
  readonly onProbe?: AddDownloadProbeHandler | undefined;
  /**
   * Optional create binding, injected by the caller. App never creates one
   * itself; it only forwards it to AddDownloadWindow. When absent, no create
   * button is rendered and adding stays unavailable.
   */
  readonly createSubmit?: AddDownloadCreateSubmit | undefined;
  /**
   * Optional create-from-check binding (the shipping download client's
   * `createDraft`). Forwarded unchanged to AddDownloadWindow, which builds the
   * request from the user's checked URL and explicit start/queue choice.
   * Ignored by the window while `createSubmit` is given.
   */
  readonly createDraft?: CreateDraftBinding | undefined;
  /**
   * Optional engine store and controls (the shipping download client). When
   * present, App keeps one session retained while mounted (StrictMode safe:
   * the client's release is deferred and reference counted), subscribes to
   * its snapshot, and hands the list, connection and controls to the view.
   * When absent, the shell stays inert and disconnected, as before.
   */
  readonly downloads?: AppDownloads | undefined;
  /**
   * Optional media tools client (Milestone B). Forwarded to the downloads
   * view, which shows sidecar versions and an explicit verified yt-dlp update
   * button. App never calls it; nothing updates without a click.
   */
  readonly mediaTools?: MediaToolsClient | undefined;
  /**
   * Optional browser hand-off source (Native Messaging, SPEC 4.3). When
   * present, App listens for `bridge://open-add-dialog` while mounted. A
   * hand-off opens this same Add dialog with the URL filled in, and only
   * after the dialog is really open does App acknowledge that exact
   * `requestId`; the browser cancels its own download only then. If the
   * dialog is already open (the user is busy with another link) the
   * hand-off is declined and the browser keeps its download. Dismissing a
   * hand-off dialog (Escape/Cancel, also while the acknowledgement is still
   * in flight, and also after it was recorded) first sends a decline for
   * that exact `requestId`, and the dialog stays on screen (and owned) until
   * the desktop positively confirms that decline. A recorded acknowledgement
   * alone never closes it: recording is not the browser's answer. The
   * desktop withdraws the hand-off if the browser was not answered yet, and
   * otherwise confirms without changing anything. If the decline is not
   * confirmed (transport failure or refusal), the same dialog stays open and
   * the user can dismiss it again to retry.
   *
   * An acceptance that does not come back as recorded (`false`, a rejection
   * or a throw) is never read as "nothing was recorded": the shipping
   * hand-off client turns a failed transport call into `false`, and the
   * desktop may still have recorded it. That uncertainty takes the same
   * confirmed-decline path as a dismissal: App sends the matching decline,
   * keeps the exact dialog and ownership until the desktop confirms it, and
   * an unconfirmed decline leaves the dialog open for the user to retry.
   *
   * Ownership is explicit (candidate-11): every answer for a hand-off goes
   * through the settlement delivered with that exact proposal (bound to its
   * `requestId` and delivery registration). The dialog's session holds its
   * settlement for its whole life and drops it on teardown; a busy decline
   * uses only the busy proposal's own settlement. Busy declines can therefore
   * never disturb the open dialog's answer path, however many fail.
   */
  readonly handoff?: HandoffSource | undefined;
  /**
   * Optional (QA-02): builds the dialog's check/add bindings scoped to one
   * browser-authorized hand-off (the shipping client's `forHandoff`). Used
   * only for a hand-off whose event says `authorization: 'browser_session'`;
   * its probe and create then carry that `requestId` so the desktop uses the
   * browser's in-memory cookies for exactly that URL. Without it (or for a
   * malformed ID) such a dialog gets no check/add binding at all, never the
   * plain unauthenticated one.
   */
  readonly handoffBindings?: ((requestId: string) => HandoffDialogBindings | null) | undefined;
}

/**
 * A browser hand-off shown in the Add dialog and the settlement delivered
 * with it: the only handle that answers this exact hand-off.
 */
interface HandoffOwner {
  readonly requestId: string;
  readonly settlement: HandoffSettlement;
  readonly proposal: HandoffProposal;
}

/**
 * One opening of the Add dialog. Ownership is this object's identity (with a
 * monotonic `id` that also keys the native <dialog>, so every opening gets its
 * own element), never `dialog.open`: every async continuation and native event
 * captures the session (and the exact element it showed) and does nothing once
 * that session is no longer the current, live one.
 */
interface AddDialogSession {
  readonly id: number;
  /** The hand-off this opening shows, or null for a manual (Add button) opening. */
  readonly handoff: HandoffOwner | null;
  /** The exact <dialog> element this session showed with showModal(), once it did. */
  element: HTMLDialogElement | null;
  /**
   * Acceptance of the hand-off: not sent yet, in flight, recorded by the
   * desktop (the view's answer only, NOT the browser commit), uncertain (it
   * came back `false`, rejected or threw: it may still have been recorded),
   * or never sent because the dialog could not be shown (a plain decline was
   * sent instead). Never decides a dismissal on its own.
   */
  ack: 'unsent' | 'pending' | 'recorded' | 'uncertain' | 'unshown';
  /**
   * A dismissal (user or uncertain-acceptance decline) is in progress. For a
   * hand-off it is cleared again when its decline was not confirmed, so the
   * user can retry.
   */
  dismissing: boolean;
  /** Torn down; the dialog no longer belongs to this session. */
  ended: boolean;
}

// The native <dialog> UA style adds its own border, padding and background.
// AddDownloadWindow already draws a surface, so the dialog is reset to a bare
// container built only from existing design tokens.
const addDialogStyle: CSSProperties = {
  width: 'min(640px, calc(100vw - 32px))',
  maxWidth: '100%',
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--text-primary)',
  // Bounded by the viewport so the whole window (including the Add button)
  // stays reachable at the 720x480 shipping size: the dialog itself scrolls.
  boxSizing: 'border-box',
  maxHeight: 'calc(100vh - 32px)',
  overflowX: 'hidden',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
};

export function App({
  onProbe: sharedProbe,
  createSubmit: sharedSubmit,
  createDraft: sharedDraft,
  downloads,
  mediaTools,
  handoff,
  handoffBindings,
}: AppProps = {}) {
  const { messages } = useI18n();
  const [selectedCategoryId, setSelectedCategoryId] = useState<CategoryId>(DEFAULT_CATEGORY_ID);

  // Engine state. The client builds nothing until retained; retaining starts
  // one session (listeners first, then list_downloads, with events buffered
  // and replayed on top of the list). Under StrictMode the effect runs
  // retain → release → retain synchronously and the client's deferred,
  // reference-counted teardown keeps a single session and listener pair.
  useEffect(() => (downloads === undefined ? undefined : downloads.retain()), [downloads]);
  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      downloads === undefined ? subscribeNothing() : downloads.subscribe(listener),
    [downloads],
  );
  const getSnapshot = useCallback(
    (): DownloadsSnapshot => (downloads === undefined ? getInertSnapshot() : downloads.getSnapshot()),
    [downloads],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const connection: BackendConnectionState =
    downloads === undefined ? INITIAL_CONNECTION_STATE : snapshot.connection;

  // Add dialog. App owns it; DownloadsView only asks for it via onAddDownload.
  // This is a purely local interaction, so it works while the backend is
  // disconnected. onProbe is forwarded only if the caller injected one; by
  // default it is undefined, so the window shows that link checking is not
  // connected and never calls IPC or the network.
  // The session that owns the dialog right now (state for rendering, ref as
  // the synchronous truth for listeners and async continuations, which run
  // outside React's render cycle). Ownership is held from the opening until
  // the session is torn down, which for a dismissed hand-off is only after its
  // decline settled.
  const [addSession, setAddSession] = useState<AddDialogSession | null>(null);
  const addSessionRef = useRef<AddDialogSession | null>(null);
  const nextSessionIdRef = useRef(0);
  const addDialogRef = useRef<HTMLDialogElement>(null);
  // Element that had focus when the dialog opened (normally the Add button).
  const addOpenerRef = useRef<HTMLElement | null>(null);
  const addOpen = addSession !== null;
  // Browser hand-off shown in the dialog, if any (stable for one session).
  const handoffProposal = addSession?.handoff?.proposal ?? null;

  // QA-02: a browser-authorized hand-off checks and adds only through
  // bindings scoped to its own requestId (built once per hand-off). If they
  // can't be built, the dialog gets none: never the plain unauthenticated
  // probe/create for a download that needs the browser's sign-in.
  const browserSession = handoffProposal !== null && handoffProposal.browserSession;
  const sessionBindings = useMemo(
    () =>
      handoffProposal === null || !handoffProposal.browserSession || handoffBindings === undefined
        ? null
        : handoffBindings(handoffProposal.requestId),
    [handoffProposal, handoffBindings],
  );
  const onProbe = browserSession ? sessionBindings?.onProbe : sharedProbe;
  const createDraft = browserSession ? sessionBindings?.createDraft : sharedDraft;
  // A parent-prepared request is never scoped to a hand-off: not offered then.
  const createSubmit = browserSession ? undefined : sharedSubmit;

  // showModal() needs the window mounted, so it runs after the render that
  // mounts AddDownloadWindow (in this session's own keyed <dialog>). The modal
  // puts the dialog in the top layer, makes the rest of the page inert and
  // focuses the first control (the URL field). For a browser hand-off, the
  // dialog (already populated with the URL) is now on screen, so this is the
  // one place that accepts its requestId. Its outcome is handled by
  // finishAddDialogAck. Every continuation is bound to the captured session:
  // once that session ended (dismissed, replaced), a late answer touches
  // nothing, in particular not a later one.
  useEffect(() => {
    const session = addSession;
    if (session === null || session !== addSessionRef.current || session.ended || session.dismissing) {
      return;
    }
    if (session.element === null) {
      const dialog = addDialogRef.current;
      if (dialog !== null) {
        try {
          if (!dialog.open) dialog.showModal();
        } catch {
          // Not connected or blocked: treated as not shown below.
        }
        if (dialog.open) session.element = dialog;
      }
    }
    const shown = session.element !== null;
    const owner = session.handoff;
    if (owner === null) {
      // A manual opening that could not be shown must not hold the dialog.
      if (!shown) {
        session.dismissing = true;
        handleAddDialogClosed(session);
      }
      return;
    }
    if (session.ack !== 'unsent') return;
    session.ack = 'pending';
    let answer: Promise<boolean>;
    try {
      answer = owner.settlement.settle(shown);
    } catch {
      answer = Promise.resolve(false);
    }
    void Promise.resolve(answer).then(
      (recorded) => finishAddDialogAck(session, shown, recorded === true),
      () => finishAddDialogAck(session, shown, false),
    );
    // The handlers called here only touch refs, the captured session and
    // state setters, so they are safe from this (possibly older) closure.
  }, [addSession]);

  // Listen for browser hand-offs while mounted. The listener is registered
  // before the desktop is told this view is ready (see handoff-client).
  useEffect(() => {
    const bridge = handoff;
    if (bridge === undefined) return undefined;
    return bridge.start((proposal, settlement) => {
      // Only a settlement bound to exactly this proposal can answer it. A
      // missing or mismatched one is never used: nothing is opened or sent,
      // and the desktop answers "not accepted" on its own (fail open).
      if (
        typeof settlement !== 'object' ||
        settlement === null ||
        settlement.requestId !== proposal.requestId ||
        typeof settlement.settle !== 'function'
      ) {
        return;
      }
      if (addSessionRef.current !== null) {
        // The dialog is in use (or its dismissal is still settling): never
        // replace what the user is doing. Nothing was accepted for this
        // requestId, so the decline's outcome needs no follow-up, and its
        // settlement is released once the call settles. The open dialog's
        // own settlement is untouched.
        try {
          void Promise.resolve(settlement.settle(false)).catch(() => {});
        } catch {
          // The desktop then answers "not accepted" on its own.
        }
        return;
      }
      const active = document.activeElement;
      addOpenerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
      beginAddDialog({ requestId: proposal.requestId, settlement, proposal });
    });
  }, [handoff]);

  // Starts a new session; it owns the dialog until it is torn down.
  function beginAddDialog(handoffOwner: HandoffOwner | null): void {
    nextSessionIdRef.current += 1;
    const session: AddDialogSession = {
      id: nextSessionIdRef.current,
      handoff: handoffOwner,
      element: null,
      ack: 'unsent',
      dismissing: false,
      ended: false,
    };
    addSessionRef.current = session;
    setAddSession(session);
  }

  function openAddDialog(): void {
    if (addSessionRef.current !== null) return;
    const active = document.activeElement;
    addOpenerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    beginAddDialog(null);
  }

  // Outcome of the one settle(requestId, shown) call for exactly `session`.
  // - Not shown: that call was a plain decline and no acceptance was ever
  //   sent for this session, so nothing can have been recorded as accepted;
  //   the session is torn down whatever the answer (the desktop answers "not
  //   accepted" on its own if the decline was lost).
  // - Shown and `true`: recorded (the view's answer only, never a close).
  // - Shown and anything else (`false`, rejection, throw): uncertain. The
  //   shipping client reports a failed transport call as `false`, so this is
  //   NOT proof that no acceptance was recorded. It takes the same confirmed
  //   decline path as a dismissal: the matching decline is sent and the exact
  //   dialog and ownership are held until the desktop confirms it; if not
  //   confirmed, the dialog stays open and the user's next dismissal retries.
  //   A dismissal already in progress owns that decline itself.
  function finishAddDialogAck(session: AddDialogSession, shown: boolean, recorded: boolean): void {
    if (session.ended) return;
    if (!shown) {
      session.ack = 'unshown';
      session.dismissing = true;
      handleAddDialogClosed(session);
      return;
    }
    if (recorded) {
      session.ack = 'recorded';
      return;
    }
    session.ack = 'uncertain';
    if (session.dismissing) return;
    requestAddDialogClose(session);
  }

  // Every user dismissal (Cancel button, Escape via `cancel`, a native close
  // the browser did not let us cancel) of exactly `session`. A manual opening
  // closes at once with no transport call. A hand-off first sends the decline
  // for its captured requestId and keeps the dialog and ownership until the
  // desktop positively confirms that exact decline (`true`): it withdrew the
  // hand-off, or the browser's disposition was already final (committed,
  // declined, expired). The acceptance's state never shortcuts this: a
  // recorded acceptance is only the view's answer, and the browser commit
  // may still follow. `false`, a rejection or a throw is not a disposition:
  // the same dialog stays open and owned, and the next dismissal retries.
  function requestAddDialogClose(session: AddDialogSession | null): void {
    if (session === null || session !== addSessionRef.current || session.ended || session.dismissing) {
      return;
    }
    session.dismissing = true;
    const owner = session.handoff;
    if (owner === null) {
      handleAddDialogClosed(session);
      return;
    }
    let declined: Promise<boolean>;
    try {
      declined = owner.settlement.settle(false);
    } catch {
      declined = Promise.resolve(false);
    }
    void Promise.resolve(declined).then(
      (confirmed) => finishAddDialogDecline(session, confirmed === true),
      () => finishAddDialogDecline(session, false),
    );
  }

  // Outcome of one hand-off decline for exactly `session`. Only a confirmed
  // decline tears the session down; otherwise the dismissal is re-armed so a
  // later Escape/Cancel sends the same decline again.
  function finishAddDialogDecline(session: AddDialogSession, confirmed: boolean): void {
    if (session.ended) return;
    if (confirmed) {
      handleAddDialogClosed(session);
      return;
    }
    session.dismissing = false;
    // A native close the browser did not let us cancel already hid this
    // exact element: show the same one again so the user can retry.
    const element = session.element;
    if (session === addSessionRef.current && element !== null && !element.open && element.isConnected) {
      try {
        element.showModal();
      } catch {
        // Still owned; the next hand-off is declined while this one lives.
      }
    }
  }

  // Native `cancel` (Escape / close request). Always prevented, so the browser
  // never closes the dialog behind the protocol's back; the dismissal of the
  // session that showed this exact element then decides when it closes.
  function handleAddDialogCancel(event: SyntheticEvent<HTMLDialogElement>): void {
    event.preventDefault();
    const session = addSessionRef.current;
    if (session === null || event.currentTarget !== session.element) return;
    requestAddDialogClose(session);
  }

  // Native `close` event. It is queued after the element closed, so it may
  // arrive after its session ended and a later one began (even on an old,
  // already replaced element: React may still deliver it). Only a close of
  // the exact element the current, live session showed counts; that happens
  // only when the browser closed it without a preventable `cancel` (it is
  // then treated as a dismissal). Closes App made itself end the session
  // first, so their events are ignored here.
  function handleAddDialogCloseEvent(event: SyntheticEvent<HTMLDialogElement>): void {
    const session = addSessionRef.current;
    const target = event.currentTarget;
    if (session === null || session.ended || session.dismissing) return;
    if (session.element === null || target !== session.element || target.open) return;
    requestAddDialogClose(session);
  }

  // Tears down exactly `session`, once: physically closes the element it
  // showed (if still open), releases ownership and unmounts AddDownloadWindow,
  // which discards the typed URL, so reopening starts empty. Focus then goes
  // back to whatever opened the dialog.
  function handleAddDialogClosed(session: AddDialogSession): void {
    if (session.ended) return;
    session.ended = true;
    const element = session.element;
    if (element !== null && element.open) element.close();
    if (addSessionRef.current !== session) return;
    addSessionRef.current = null;
    setAddSession(null);
    const opener = addOpenerRef.current;
    addOpenerRef.current = null;
    if (opener !== null && opener.isConnected) {
      opener.focus();
    }
  }

  return (
    <div className="shell">
      <a className="skip-link" href={`#${MAIN_ID}`}>
        {messages.skipToContent}
      </a>
      <TitleBar connection={connection} />
      <div className="shell__body">
        <Sidebar
          categories={CATEGORIES}
          selectedId={selectedCategoryId}
          onSelect={setSelectedCategoryId}
        />
        <DownloadsView
          id={MAIN_ID}
          category={getCategory(selectedCategoryId)}
          connection={connection}
          onAddDownload={openAddDialog}
          downloads={downloads === undefined ? undefined : snapshot}
          controls={downloads}
          mediaTools={mediaTools}
        />
      </div>
      <dialog
        key={addSession === null ? 'idle' : addSession.id}
        ref={addDialogRef}
        aria-label={messages.toolbar.actions.add}
        style={addDialogStyle}
        onCancel={handleAddDialogCancel}
        onClose={handleAddDialogCloseEvent}
      >
        {addOpen && (
          <AddDownloadWindow
            key={handoffProposal === null ? 'manual' : handoffProposal.requestId}
            onProbe={onProbe}
            onCancel={() => requestAddDialogClose(addSession)}
            createSubmit={createSubmit}
            createDraft={createDraft}
            initialUrl={handoffProposal === null ? undefined : handoffProposal.url}
            source={handoffProposal === null ? undefined : handoffProposal}
          />
        )}
      </dialog>
    </div>
  );
}
