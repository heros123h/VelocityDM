import type { DownloadEntry } from '../backend/download-client';
import { formatBytes } from '../format';
import { useI18n } from '../i18n';
import { computeProgressPercent, formatPercent } from '../windows/progress-model';

interface DownloadListProps {
  readonly entries: readonly DownloadEntry[];
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}

/**
 * Reported downloads as a table. Every value comes from the latest engine
 * DTO: the percentage is shown only when the total size is known, and speed
 * only while the engine says the item is downloading. Selecting a row is a
 * toggle button in its name cell (aria-pressed), so it works with keyboard
 * and screen readers without a custom grid widget.
 */
export function DownloadList({ entries, selectedId, onSelect }: DownloadListProps) {
  const { messages, locale } = useI18n();
  const copy = messages.downloads;

  return (
    <table className="download-table">
      <caption className="visually-hidden">{copy.listCaption}</caption>
      <thead>
        <tr>
          <th scope="col">{copy.columns.name}</th>
          <th scope="col">{copy.columns.status}</th>
          <th scope="col">{copy.columns.progress}</th>
          <th scope="col">{copy.columns.speed}</th>
          <th scope="col">{copy.columns.size}</th>
        </tr>
      </thead>
      <tbody>
        {entries.map(({ item }) => {
          const selected = item.id === selectedId;
          const percent = computeProgressPercent(item.downloadedBytes, item.totalBytes);
          const percentText = percent === null ? null : formatPercent(percent, locale);
          const speedText = item.status === 'downloading' ? formatBytes(item.speedBps, locale, true) : null;
          const received = formatBytes(item.downloadedBytes, locale) ?? copy.notAvailable;
          const total = formatBytes(item.totalBytes, locale);
          const statusText = messages.statuses[item.status];
          return (
            <tr key={item.id} className={selected ? 'download-row download-row--selected' : 'download-row'}>
              <th scope="row" className="download-row__name">
                <button
                  type="button"
                  className="download-row__select"
                  aria-pressed={selected}
                  onClick={() => onSelect(item.id)}
                >
                  <bdi>{item.fileName}</bdi>
                </button>
              </th>
              <td className={item.status === 'failed' ? 'download-row__status download-row__status--error' : 'download-row__status'}>
                {statusText}
              </td>
              <td className="download-row__progress">
                {percent === null ? (
                  <span>{received}</span>
                ) : (
                  <>
                    <progress
                      max={100}
                      value={percent}
                      aria-label={`${item.fileName}: ${copy.columns.progress}`}
                      aria-valuetext={`${percentText ?? ''}. ${statusText}`}
                    />
                    <span>{percentText}</span>
                  </>
                )}
              </td>
              <td className="download-row__number">{speedText ?? copy.notAvailable}</td>
              <td className="download-row__number">
                {total === null ? copy.sizeUnknown : total}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
