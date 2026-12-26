import { useId, useState } from 'react';
import type { DownloadStatus } from 'contracts';
import { DOWNLOAD_ACTIONS } from '../actions';
import type { DownloadControls, DownloadsSnapshot } from '../backend/download-client';
import type { CategoryDefinition } from '../categories';
import type { BackendConnectionState } from '../connection';
import { useI18n } from '../i18n';
import { DetailsPane } from './DetailsPane';
import { DownloadList } from './DownloadList';
import { DownloadsEmptyState } from './EmptyState';
import { EngineControls } from './EngineControls';
import { MediaToolsPanel } from './MediaToolsPanel';
import type { MediaToolsClient } from '../backend/media-tools-client';
import { Toolbar, type ToolbarAction } from './Toolbar';
import { useActionStatus } from './useActionStatus';

interface DownloadsViewProps {
  id: string;
  category: CategoryDefinition;
  connection: BackendConnectionState;
  /**
   * Called when the user picks the Add toolbar action. App owns the Add
   * dialog; this view only forwards the request. If omitted, Add is disabled.
   */
  onAddDownload?: () => void;
  /** Latest engine-reported downloads. Absent in the inert shell. */
  downloads?: DownloadsSnapshot | undefined;
  /** Engine controls. Absent in the inert shell, so every engine action stays disabled. */
  controls?: DownloadControls | undefined;
  /** Media tools (versions + explicit verified yt-dlp update). Absent in the inert shell. */
  mediaTools?: MediaToolsClient | undefined;
}

/** Statuses the engine can pause (running or waiting in the queue). */
const PAUSABLE: ReadonlySet<DownloadStatus> = new Set<DownloadStatus>(['downloading', 'queued']);
/** Statuses the engine can resume (re-queue) or retry. */
const RESUMABLE: ReadonlySet<DownloadStatus> = new Set<DownloadStatus>(['paused', 'failed']);

/**
 * Main column: header (with queue and speed controls), toolbar, list region,
 * details pane.
 *
 * The Add action is delegated to App through `onAddDownload`. It is a purely
 * local interaction, so it works while the backend is disconnected. Pause and
 * Resume act on the selected download through the injected controls and are
 * enabled only for statuses the engine accepts; the list itself changes only
 * when the engine reports new state.
 */
export function DownloadsView({
  id,
  category,
  connection,
  onAddDownload,
  downloads,
  controls,
  mediaTools,
}: DownloadsViewProps) {
  const { messages } = useI18n();
  const headingId = useId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const itemAction = useActionStatus();

  const connected = connection === 'connected' && controls !== undefined;
  const allEntries = downloads?.entries ?? [];
  const entries =
    category.id === 'all' ? allEntries : allEntries.filter((entry) => entry.item.category === category.id);
  // A selection that is no longer listed (other category, or gone) counts as none.
  const selected = entries.find((entry) => entry.item.id === selectedId) ?? null;
  const selectedStatus = selected?.item.status;

  function select(nextId: string): void {
    setSelectedId((current) => (current === nextId ? null : nextId));
    itemAction.reset();
  }

  function runItemAction(kind: 'pause' | 'resume'): void {
    if (controls === undefined || selected === null) return;
    const targetId = selected.item.id;
    if (kind === 'pause') {
      itemAction.run(() => controls.pause(targetId), (m) => m.actionResults.pauseAccepted);
    } else {
      itemAction.run(() => controls.resume(targetId), (m) => m.actionResults.resumeAccepted);
    }
  }

  // Add is delegated to App, which owns the dialog. Resume and Pause need the
  // engine, a selection and a status the engine accepts. Delete stays disabled.
  const toolbarActions: readonly ToolbarAction[] = DOWNLOAD_ACTIONS.map((action) => {
    let onInvoke: (() => void) | undefined;
    let disabledTitle: string | undefined;
    if (action.id === 'add') {
      onInvoke = onAddDownload;
    } else if (action.id === 'remove') {
      disabledTitle = connected ? messages.toolbar.deleteUnavailableTitle : undefined;
    } else if (!connected) {
      disabledTitle = undefined;
    } else if (selectedStatus === undefined) {
      disabledTitle = messages.toolbar.selectFirstTitle;
    } else if (itemAction.pending) {
      disabledTitle = messages.actionResults.pending;
    } else {
      const kind: 'pause' | 'resume' = action.id === 'pause' ? 'pause' : 'resume';
      const allowed = kind === 'pause' ? PAUSABLE.has(selectedStatus) : RESUMABLE.has(selectedStatus);
      if (allowed) {
        onInvoke = () => runItemAction(kind);
      } else {
        disabledTitle = messages.toolbar.notApplicableTitle;
      }
    }
    const base = {
      id: action.id,
      icon: action.icon,
      label: messages.toolbar.actions[action.id],
      ...(disabledTitle === undefined ? {} : { disabledTitle }),
    };
    return onInvoke === undefined ? base : { ...base, onInvoke };
  });

  return (
    <main id={id} className="downloads" tabIndex={-1} aria-labelledby={headingId}>
      <div className="downloads__header">
        <h2 id={headingId} className="downloads__title">
          {messages.categories[category.id]}
        </h2>
        {controls !== undefined && <EngineControls controls={controls} connected={connected} />}
        {mediaTools !== undefined && <MediaToolsPanel tools={mediaTools} />}
      </div>
      <div className="downloads__actions">
        <Toolbar
          actions={toolbarActions}
          unavailableNote={connected ? messages.toolbar.connectedNote : messages.toolbar.unavailableNote}
        />
        {/* Always mounted so the result of Pause/Resume is announced. */}
        <p
          className={itemAction.failed ? 'downloads__action-status field__error' : 'downloads__action-status'}
          role="status"
          aria-live="polite"
        >
          {itemAction.message}
        </p>
      </div>
      <div className="downloads__list">
        {entries.length === 0 ? (
          <DownloadsEmptyState
            connection={connection}
            failure={downloads?.failure ?? null}
            onRetry={controls?.reconnect}
          />
        ) : (
          <DownloadList entries={entries} selectedId={selected?.item.id ?? null} onSelect={select} />
        )}
      </div>
      <DetailsPane entry={selected} controls={controls} connected={connected} />
    </main>
  );
}
