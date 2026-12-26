import type { BackendConnectionState } from '../connection';
import { errorText } from '../format';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

interface DownloadsEmptyStateProps {
  connection: BackendConnectionState;
  /** Code of the last failed connection attempt, if any. */
  failure?: string | null | undefined;
  /** Starts a new connection attempt. Only offered after a failure. */
  onRetry?: (() => void) | undefined;
}

export function DownloadsEmptyState({ connection, failure = null, onRetry }: DownloadsEmptyStateProps) {
  const { messages } = useI18n();
  const copy = messages.downloads;
  const connected = connection === 'connected';
  const connecting = connection === 'connecting';
  const failed = connection === 'disconnected' && failure !== null;

  let body: string;
  if (connected) body = copy.emptyBodyConnected;
  else if (connecting) body = copy.emptyBodyConnecting;
  else if (failed) body = copy.connectFailed(errorText(messages, failure));
  else body = copy.emptyBodyDisconnected;

  return (
    <div className="empty-state">
      <span className="empty-state__icon">
        <Icon name={connected || connecting ? 'inbox' : 'unplugged'} size={40} />
      </span>
      <h3 className="empty-state__title">{copy.emptyTitle}</h3>
      {/* Always mounted so the change from "loading" to the result is announced. */}
      <p className="empty-state__body" role="status" aria-live="polite">
        {body}
      </p>
      {connection === 'disconnected' && <p className="empty-state__hint">{copy.emptyHintDisconnected}</p>}
      {failed && onRetry !== undefined && (
        <button type="button" className="toolbar__button field__button" onClick={onRetry}>
          {copy.retry}
        </button>
      )}
    </div>
  );
}
