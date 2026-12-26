import { useEffect, useId, useRef, useState } from 'react';
import type { MediaToolsClient, MediaToolsStatus, YtdlpUpdateProgress } from '../backend/media-tools-client';
import { errorText } from '../format';
import { useI18n } from '../i18n';

interface MediaToolsPanelProps {
  readonly tools: MediaToolsClient;
}

type StatusState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'checking' }
  | { readonly phase: 'ready'; readonly status: MediaToolsStatus }
  | { readonly phase: 'failed'; readonly code: string };

type UpdateState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'running'; readonly progress: YtdlpUpdateProgress | null }
  | { readonly phase: 'done'; readonly oldVersion: string; readonly newVersion: string; readonly upToDate: boolean }
  | { readonly phase: 'failed'; readonly code: string };

/**
 * Media tools (UI-07): versions of the verified app-owned yt-dlp / FFmpeg and
 * the explicit, verified yt-dlp update. Nothing runs on mount: versions are
 * read when the user asks (and again after an update), and the update runs
 * only from its button, one at a time. Progress comes from the engine's
 * `media://ytdlp-update-progress` events; results are the engine's answer.
 */
export function MediaToolsPanel({ tools }: MediaToolsPanelProps) {
  const { messages } = useI18n();
  const copy = messages.mediaTools;
  const hintId = useId();
  const [status, setStatus] = useState<StatusState>({ phase: 'idle' });
  const [update, setUpdate] = useState<UpdateState>({ phase: 'idle' });
  const mountedRef = useRef(true);
  const updatingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function refreshStatus(): void {
    setStatus({ phase: 'checking' });
    void tools.getStatus().then((outcome) => {
      if (!mountedRef.current) return;
      setStatus(outcome.ok ? { phase: 'ready', status: outcome.status } : { phase: 'failed', code: outcome.code });
    });
  }

  function runUpdate(): void {
    if (updatingRef.current) return;
    updatingRef.current = true;
    setUpdate({ phase: 'running', progress: null });
    void tools
      .updateYtdlp((progress) => {
        if (!mountedRef.current) return;
        setUpdate((current) => (current.phase === 'running' ? { phase: 'running', progress } : current));
      })
      .then((outcome) => {
        updatingRef.current = false;
        if (!mountedRef.current) return;
        if (outcome.ok) {
          setUpdate({
            phase: 'done',
            oldVersion: outcome.oldVersion,
            newVersion: outcome.newVersion,
            upToDate: outcome.upToDate,
          });
          refreshStatus();
        } else {
          setUpdate({ phase: 'failed', code: outcome.code });
        }
      });
  }

  const version = (value: string | undefined): string => {
    if (status.phase !== 'ready' || value === undefined) return copy.notChecked;
    return value === '' ? copy.missing : value;
  };

  const statusText =
    status.phase === 'checking'
      ? copy.checking
      : status.phase === 'failed'
        ? errorText(messages, status.code)
        : '';

  let updateText = '';
  if (update.phase === 'running') {
    updateText = update.progress === null ? copy.updating : copy.stages[update.progress.stage];
  } else if (update.phase === 'done') {
    updateText = update.upToDate ? copy.upToDate(update.newVersion) : copy.updated(update.oldVersion, update.newVersion);
  } else if (update.phase === 'failed') {
    updateText = copy.failed(errorText(messages, update.code));
  }

  const running = update.phase === 'running';
  const percent = running && update.progress !== null ? update.progress.percent : null;

  return (
    <details className="engine">
      <summary className="engine__summary">{copy.heading}</summary>
      <div className="engine__body">
        <dl className="field">
          <dt className="field__label">{copy.ytdlpLabel}</dt>
          <dd className="field__hint">
            <bdi>{version(status.phase === 'ready' ? status.status.ytdlpVersion : undefined)}</bdi>
          </dd>
          <dt className="field__label">{copy.ffmpegLabel}</dt>
          <dd className="field__hint">
            <bdi>{version(status.phase === 'ready' ? status.status.ffmpegVersion : undefined)}</bdi>
          </dd>
        </dl>
        <div className="field__row">
          <button
            type="button"
            className="toolbar__button field__button"
            disabled={status.phase === 'checking' || running}
            onClick={refreshStatus}
          >
            {copy.checkStatus}
          </button>
          <button
            type="button"
            className="toolbar__button field__button"
            disabled={running}
            aria-describedby={hintId}
            onClick={runUpdate}
          >
            {copy.update}
          </button>
        </div>
        <p id={hintId} className="field__hint">
          {copy.updateHint}
        </p>
        {running && (
          <progress
            max={100}
            {...(percent === null ? {} : { value: percent })}
            aria-label={copy.progressLabel}
          />
        )}
        <p className={status.phase === 'failed' ? 'field__error' : 'field__hint'} role="status" aria-live="polite">
          {statusText}
        </p>
        <p className={update.phase === 'failed' ? 'field__error' : 'field__hint'} role="status" aria-live="polite">
          {updateText}
        </p>
      </div>
    </details>
  );
}
