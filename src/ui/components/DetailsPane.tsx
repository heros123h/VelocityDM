import { useId, useState, type FormEvent } from 'react';
import type { DownloadControls, DownloadEntry } from '../backend/download-client';
import { errorText, formatBytes, parseKbPerSecond } from '../format';
import { useI18n } from '../i18n';
import { ProgressWindow } from '../windows/ProgressWindow';
import { useActionStatus } from './useActionStatus';

interface DetailsPaneProps {
  /** The selected download, or null/undefined when nothing is selected. */
  readonly entry?: DownloadEntry | null | undefined;
  readonly controls?: DownloadControls | undefined;
  readonly connected?: boolean | undefined;
}

/**
 * Bottom details panel. With nothing selected it shows the "nothing selected"
 * state. With a selection it shows the engine's latest record for it: file,
 * folder, status, the engine's problem code (localized), checksum state,
 * a per-download speed limit, and overall/per-connection progress with the
 * speed history collected from real ticks.
 */
export function DetailsPane({ entry = null, controls, connected = false }: DetailsPaneProps) {
  const { messages } = useI18n();
  const headingId = useId();

  if (entry === null) {
    return (
      <section className="details" aria-labelledby={headingId}>
        <h3 id={headingId} className="details__heading">
          {messages.details.heading}
        </h3>
        <p className="details__body">{messages.details.none}</p>
      </section>
    );
  }

  return (
    <section className="details details--selected" aria-labelledby={headingId}>
      <h3 id={headingId} className="details__heading">
        {messages.details.heading}
      </h3>
      <SelectedDetails key={entry.item.id} entry={entry} controls={controls} connected={connected} />
    </section>
  );
}

interface SelectedDetailsProps {
  readonly entry: DownloadEntry;
  readonly controls: DownloadControls | undefined;
  readonly connected: boolean;
}

function SelectedDetails({ entry, controls, connected }: SelectedDetailsProps) {
  const { messages, locale } = useI18n();
  const copy = messages.details;
  const { item, speedSamples } = entry;

  const limitId = useId();
  const limitErrorId = useId();
  const limitHintId = useId();
  const [limitText, setLimitText] = useState('');
  const [limitInvalid, setLimitInvalid] = useState(false);
  const limitStatus = useActionStatus();

  // A failed item's problem code is shown; a finished or resumed one has none.
  const problem = item.errorMessage !== undefined && item.errorMessage !== '' ? item.errorMessage : null;

  let checksumText = copy.checksumNone;
  if (item.computedChecksum !== undefined && item.computedChecksum !== '') {
    checksumText = copy.checksumVerified(item.computedChecksum);
  } else if (item.expectedChecksum !== undefined && item.expectedChecksum !== '') {
    checksumText = copy.checksumExpected(item.expectedChecksum);
  }

  function handleLimit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (controls === undefined) return;
    const bytesPerSec = parseKbPerSecond(limitText);
    if (bytesPerSec === null) {
      setLimitInvalid(true);
      return;
    }
    setLimitInvalid(false);
    const id = item.id;
    limitStatus.run(
      () => controls.setDownloadSpeedLimit(id, bytesPerSec),
      (m) =>
        m.engine.limitApplied(bytesPerSec === 0 ? m.engine.unlimited : (formatBytes(bytesPerSec, locale, true) ?? '')),
    );
  }

  return (
    <div className="details__content">
      <dl className="details__facts">
        <dt>{copy.fileName}</dt>
        <dd>
          <bdi>{item.fileName}</bdi>
        </dd>
        <dt>{copy.folder}</dt>
        <dd>
          <bdi>{item.saveDir}</bdi>
        </dd>
        <dt>{copy.status}</dt>
        <dd>{messages.statuses[item.status]}</dd>
        <dt>{copy.connections}</dt>
        <dd>{item.maxConnections}</dd>
        <dt>{copy.checksum}</dt>
        <dd>
          <bdi>{checksumText}</bdi>
        </dd>
        {problem !== null && (
          <>
            <dt>{copy.error}</dt>
            <dd className="field__error">{errorText(messages, problem)}</dd>
          </>
        )}
      </dl>

      {controls !== undefined && (
        <form className="field" noValidate onSubmit={handleLimit}>
          <label htmlFor={limitId} className="field__label">
            {copy.taskLimitLabel}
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
              aria-describedby={`${limitHintId} ${limitErrorId}`}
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
              {messages.engine.apply}
            </button>
          </div>
          <p id={limitHintId} className="field__hint">
            {messages.engine.limitHint}
          </p>
          <p id={limitErrorId} className="field__error" aria-live="polite">
            {limitInvalid ? messages.engine.limitInvalid : ''}
          </p>
          <p className={limitStatus.failed ? 'field__error' : 'field__hint'} role="status" aria-live="polite">
            {limitStatus.message}
          </p>
        </form>
      )}

      <ProgressWindow snapshot={item} speedSamples={speedSamples} />
    </div>
  );
}
