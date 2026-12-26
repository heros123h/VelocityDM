import { useId, useState, type FormEvent } from 'react';
import { MAIN_QUEUE_ID, MAX_QUEUE_CONCURRENT, type DownloadControls } from '../backend/download-client';
import { formatBytes, parseKbPerSecond } from '../format';
import { useI18n } from '../i18n';
import { useActionStatus } from './useActionStatus';

interface EngineControlsProps {
  readonly controls: DownloadControls;
  readonly connected: boolean;
}

/** Engine default for the main queue (SPEC 4.1 `max_concurrent`). */
const DEFAULT_QUEUE_CONCURRENT = 3;

/**
 * Global speed limit and main-queue controls. Each request reports only what
 * the engine answered; nothing here assumes the change took effect, and no
 * current value is invented (the engine has no getter for these yet).
 */
export function EngineControls({ controls, connected }: EngineControlsProps) {
  const { messages, locale } = useI18n();
  const copy = messages.engine;

  const limitId = useId();
  const limitHintId = useId();
  const limitErrorId = useId();
  const concurrentId = useId();
  const queueHeadingId = useId();

  const [limitText, setLimitText] = useState('');
  const [limitInvalid, setLimitInvalid] = useState(false);
  const [concurrent, setConcurrent] = useState(DEFAULT_QUEUE_CONCURRENT);

  const limitStatus = useActionStatus();
  const queueStatus = useActionStatus();

  function handleLimit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const bytesPerSec = parseKbPerSecond(limitText);
    if (bytesPerSec === null) {
      setLimitInvalid(true);
      return;
    }
    setLimitInvalid(false);
    limitStatus.run(
      () => controls.setGlobalSpeedLimit(bytesPerSec),
      (m) => m.engine.limitApplied(bytesPerSec === 0 ? m.engine.unlimited : (formatBytes(bytesPerSec, locale, true) ?? '')),
    );
  }

  function handleConcurrent(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    queueStatus.run(
      () => controls.updateQueueConfig({ queueId: MAIN_QUEUE_ID, maxConcurrent: concurrent }),
      (m) => m.engine.queueConfigAccepted,
    );
  }

  const concurrentOptions = Array.from({ length: MAX_QUEUE_CONCURRENT }, (_, index) => index + 1);
  const limitDescribedBy = limitInvalid ? `${limitHintId} ${limitErrorId}` : limitHintId;

  return (
    <details className="engine">
      <summary className="engine__summary">{copy.heading}</summary>
      <div className="engine__body">
        {!connected && <p className="field__hint">{copy.disconnectedHint}</p>}

        <form className="field" noValidate onSubmit={handleLimit}>
          <label htmlFor={limitId} className="field__label">
            {copy.globalLimitLabel}
          </label>
          <div className="field__row">
            <input
              id={limitId}
              className="field__input"
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              value={limitText}
              aria-invalid={limitInvalid}
              aria-describedby={limitDescribedBy}
              onChange={(event) => {
                setLimitText(event.target.value);
                setLimitInvalid(false);
              }}
            />
            <button
              type="submit"
              className="toolbar__button field__button"
              disabled={!connected || limitStatus.pending}
            >
              {copy.apply}
            </button>
          </div>
          <p id={limitHintId} className="field__hint">
            {copy.limitHint}
          </p>
          <p id={limitErrorId} className="field__error" aria-live="polite">
            {limitInvalid ? copy.limitInvalid : ''}
          </p>
          <p className={limitStatus.failed ? 'field__error' : 'field__hint'} role="status" aria-live="polite">
            {limitStatus.message}
          </p>
        </form>

        <div className="field" role="group" aria-labelledby={queueHeadingId}>
          <span id={queueHeadingId} className="field__label">
            {copy.queueLabel}
          </span>
          <div className="field__row">
            <button
              type="button"
              className="toolbar__button field__button"
              disabled={!connected || queueStatus.pending}
              onClick={() =>
                queueStatus.run(() => controls.controlQueue(MAIN_QUEUE_ID, 'start'), (m) => m.engine.queueStartAccepted)
              }
            >
              {copy.startQueue}
            </button>
            <button
              type="button"
              className="toolbar__button field__button"
              disabled={!connected || queueStatus.pending}
              onClick={() =>
                queueStatus.run(() => controls.controlQueue(MAIN_QUEUE_ID, 'stop'), (m) => m.engine.queueStopAccepted)
              }
            >
              {copy.stopQueue}
            </button>
          </div>
          <form className="field__row" noValidate onSubmit={handleConcurrent}>
            <label htmlFor={concurrentId} className="field__label">
              {copy.maxConcurrentLabel}
            </label>
            <select
              id={concurrentId}
              className="field__input"
              value={concurrent}
              onChange={(event) => setConcurrent(Number(event.target.value))}
            >
              {concurrentOptions.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            <button
              type="submit"
              className="toolbar__button field__button"
              disabled={!connected || queueStatus.pending}
            >
              {copy.apply}
            </button>
          </form>
          <p className={queueStatus.failed ? 'field__error' : 'field__hint'} role="status" aria-live="polite">
            {queueStatus.message}
          </p>
        </div>
      </div>
    </details>
  );
}
