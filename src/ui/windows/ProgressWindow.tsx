import { useId, type CSSProperties } from 'react';
import { useI18n, type Locale } from '../i18n';
import { computeProgressPercent, formatPercent } from './progress-model';

// ---------------------------------------------------------------------------
// Props (presentation view over the frozen contract)
//
// These interfaces are structural subsets of `DownloadItemDto` /
// `SegmentSnapshot` from packages/contracts/ipc-types.ts, so a parent can pass
// a real `download://tick` / `download://state-changed` item straight through.
// `url`, `pageUrl`, `fileName`, `saveDir` and `id` are left out on purpose:
// this window does not display or track files or links.
// ---------------------------------------------------------------------------

/** Mirrors `DownloadStatus` from the frozen contracts. */
export type ProgressStatus =
  | 'probing'
  | 'awaiting_confirmation'
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'expired_link'
  | 'merging'
  | 'verifying'
  | 'completed'
  | 'failed';

/** Mirrors `SegmentSnapshot`. `endByte` is inclusive; `currentByte` is the next byte to fetch (SPEC 3.2). */
export interface ProgressSegmentView {
  readonly segmentIndex: number;
  readonly startByte: number;
  readonly currentByte: number;
  readonly endByte: number;
  readonly state: 'idle' | 'active' | 'completed' | 'error';
}

/**
 * The part of `DownloadItemDto` the Progress window displays. `speedBps` is
 * widened to accept null so an adapter can say "speed unknown" explicitly.
 */
export interface ProgressSnapshotView {
  readonly status: ProgressStatus;
  readonly totalBytes: number | null;
  readonly downloadedBytes: number;
  readonly speedBps: number | null;
  readonly etaSeconds: number | null;
  readonly segments: readonly ProgressSegmentView[];
}

export interface ProgressWindowProps {
  /** Latest snapshot from the parent, or null when nothing has been received yet. */
  readonly snapshot: ProgressSnapshotView | null;
  /**
   * Optional speed history in bytes per second, oldest first, collected by the
   * parent. The window keeps no history of its own; it renders only the last
   * {@link MAX_SPEED_SAMPLES} entries, and invalid entries become gaps.
   * No sparkline is drawn without at least two valid samples.
   */
  readonly speedSamples?: readonly number[] | undefined;
}

/** Upper bound on rendered speed samples (about 24 s of 200 ms ticks). */
export const MAX_SPEED_SAMPLES = 120;

// ---------------------------------------------------------------------------
// Copy (English / Vietnamese)
//
// Kept local because UI-04 may only touch this file and the model. Every
// locale must provide every key; a missing one fails the typecheck.
// ---------------------------------------------------------------------------

type SegmentState = ProgressSegmentView['state'];

interface ProgressCopy {
  readonly title: string;
  readonly noData: string;
  readonly status: string;
  readonly statuses: Readonly<Record<ProgressStatus, string>>;
  readonly overall: string;
  readonly sizeUnknown: string;
  readonly receivedOfTotal: (received: string, total: string) => string;
  readonly receivedOnly: (received: string) => string;
  readonly speed: string;
  readonly eta: string;
  readonly unavailable: string;
  readonly segmentsHeading: string;
  readonly segmentLabel: (n: number) => string;
  readonly segmentStates: Readonly<Record<SegmentState, string>>;
  readonly noSegments: string;
  readonly speedHistory: string;
  readonly speedHistorySummary: (count: number, peak: string) => string;
}

const COPY: Readonly<Record<Locale, ProgressCopy>> = {
  en: {
    title: 'Download progress',
    noData: 'No progress information yet.',
    status: 'Status',
    statuses: {
      probing: 'Checking link',
      awaiting_confirmation: 'Waiting for confirmation',
      queued: 'Queued',
      downloading: 'Downloading',
      paused: 'Paused',
      expired_link: 'Link expired',
      merging: 'Merging',
      verifying: 'Verifying',
      completed: 'Completed',
      failed: 'Failed',
    },
    overall: 'Overall progress',
    sizeUnknown: 'Total size unknown',
    receivedOfTotal: (received, total) => `${received} of ${total}`,
    receivedOnly: (received) => `${received} downloaded`,
    speed: 'Speed',
    eta: 'Time left',
    unavailable: 'Not available',
    segmentsHeading: 'Connections',
    segmentLabel: (n) => `Connection ${String(n)}`,
    segmentStates: {
      idle: 'Waiting',
      active: 'Active',
      completed: 'Done',
      error: 'Error',
    },
    noSegments: 'No connection details.',
    speedHistory: 'Speed history',
    speedHistorySummary: (count, peak) => `${String(count)} recent samples, peak ${peak}`,
  },
  vi: {
    title: 'Tiến độ tải xuống',
    noData: 'Chưa có thông tin tiến độ.',
    status: 'Trạng thái',
    statuses: {
      probing: 'Đang kiểm tra liên kết',
      awaiting_confirmation: 'Đang chờ xác nhận',
      queued: 'Trong hàng đợi',
      downloading: 'Đang tải',
      paused: 'Tạm dừng',
      expired_link: 'Liên kết hết hạn',
      merging: 'Đang ghép tệp',
      verifying: 'Đang xác minh',
      completed: 'Hoàn tất',
      failed: 'Thất bại',
    },
    overall: 'Tiến độ tổng',
    sizeUnknown: 'Không rõ tổng kích thước',
    receivedOfTotal: (received, total) => `Đã tải ${received} trên ${total}`,
    receivedOnly: (received) => `Đã tải ${received}`,
    speed: 'Tốc độ',
    eta: 'Thời gian còn lại',
    unavailable: 'Không có',
    segmentsHeading: 'Các luồng kết nối',
    segmentLabel: (n) => `Luồng ${String(n)}`,
    segmentStates: {
      idle: 'Đang chờ',
      active: 'Đang tải',
      completed: 'Xong',
      error: 'Lỗi',
    },
    noSegments: 'Không có thông tin luồng.',
    speedHistory: 'Lịch sử tốc độ',
    speedHistorySummary: (count, peak) => `${String(count)} mẫu gần nhất, cao nhất ${peak}`,
  },
};

// ---------------------------------------------------------------------------
// Formatting (pure)
// ---------------------------------------------------------------------------

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const;

function isNonNegativeFinite(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

/** Decimal (SI) size or rate, localized via Intl. Null when the value is unknown or invalid. */
function formatBytes(bytes: number | null, locale: Locale, perSecond = false): string | null {
  if (!isNonNegativeFinite(bytes)) {
    return null;
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1000 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1000;
    unitIndex += 1;
  }
  const unit = BYTE_UNITS[unitIndex] ?? 'byte';
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: perSecond ? `${unit}-per-second` : unit,
    unitDisplay: 'short',
    maximumFractionDigits: unitIndex === 0 ? 0 : 1,
  }).format(value);
}

/** "1 hr 2 min" style duration. Null when unknown or invalid. */
function formatDuration(seconds: number | null, locale: Locale): string | null {
  if (!isNonNegativeFinite(seconds)) {
    return null;
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const part = (value: number, unit: 'hour' | 'minute' | 'second') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(value);

  if (hours > 0) {
    return minutes > 0 ? `${part(hours, 'hour')} ${part(minutes, 'minute')}` : part(hours, 'hour');
  }
  if (minutes > 0) {
    return secs > 0 ? `${part(minutes, 'minute')} ${part(secs, 'second')}` : part(minutes, 'minute');
  }
  return part(secs, 'second');
}

/** Bytes received and size of one segment (inclusive end byte, SPEC 3.2). */
function segmentPercent(segment: ProgressSegmentView): number | null {
  return computeProgressPercent(
    segment.currentByte - segment.startByte,
    segment.endByte - segment.startByte + 1,
  );
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

// ---------------------------------------------------------------------------
// Speed sparkline geometry (pure)
// ---------------------------------------------------------------------------

const SPARK_WIDTH = 240;
const SPARK_HEIGHT = 48;
const SPARK_PAD = 2;

interface Sparkline {
  readonly path: string;
  readonly validCount: number;
  readonly peak: number;
}

/**
 * SVG path for the last MAX_SPEED_SAMPLES samples. Invalid samples (negative,
 * NaN, infinite) are drawn as gaps rather than dropped or guessed, so the time
 * axis stays honest. Null when fewer than two valid samples exist.
 */
function buildSparkline(samples: readonly number[]): Sparkline | null {
  const recent = samples.slice(-MAX_SPEED_SAMPLES);
  let peak = 0;
  let validCount = 0;
  for (const sample of recent) {
    if (isNonNegativeFinite(sample)) {
      validCount += 1;
      if (sample > peak) peak = sample;
    }
  }
  if (validCount < 2 || recent.length < 2) {
    return null;
  }

  const span = recent.length - 1;
  const usable = SPARK_HEIGHT - SPARK_PAD * 2;
  let path = '';
  let penDown = false;
  recent.forEach((sample, index) => {
    if (!isNonNegativeFinite(sample)) {
      penDown = false;
      return;
    }
    const x = (index / span) * SPARK_WIDTH;
    const y = SPARK_PAD + usable - (peak > 0 ? (sample / peak) * usable : 0);
    path += `${penDown ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)} `;
    penDown = true;
  });

  return { path: path.trim(), validCount, peak };
}

// ---------------------------------------------------------------------------
// Styles (existing design tokens only; shell.css is out of scope)
// ---------------------------------------------------------------------------

const surfaceStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 16,
  maxWidth: 640,
  padding: '20px 24px',
  border: '1px solid var(--stroke-surface)',
  borderRadius: 'var(--radius-surface)',
  background: 'var(--bg-surface)',
  boxShadow: 'var(--shadow-surface)',
};

const titleStyle: CSSProperties = {
  fontSize: 'var(--font-size-subtitle)',
  fontWeight: 600,
  lineHeight: 1.4,
};

const sectionStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 };

const sectionHeadingStyle: CSSProperties = { fontSize: 'var(--font-size-body)', fontWeight: 600 };

const captionStyle: CSSProperties = {
  fontSize: 'var(--font-size-caption)',
  color: 'var(--text-secondary)',
};

const progressStyle: CSSProperties = {
  width: '100%',
  height: 8,
  accentColor: 'var(--accent)',
};

const listStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'max-content minmax(0, 1fr)',
  columnGap: 16,
  rowGap: 4,
  margin: 0,
};

const termStyle: CSSProperties = { color: 'var(--text-secondary)' };

const valueStyle: CSSProperties = { margin: 0, fontVariantNumeric: 'tabular-nums' };

const segmentMapStyle: CSSProperties = {
  position: 'relative',
  height: 12,
  borderRadius: 'var(--radius-control)',
  background: 'var(--bg-subtle-selected)',
  overflow: 'hidden',
};

const segmentListStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  margin: 0,
  padding: 0,
  listStyle: 'none',
};

const segmentRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(6em, max-content) minmax(0, 1fr) minmax(7em, max-content)',
  alignItems: 'center',
  columnGap: 12,
};

const segmentMetaStyle: CSSProperties = {
  ...captionStyle,
  textAlign: 'end',
  fontVariantNumeric: 'tabular-nums',
};

const sparkStyle: CSSProperties = {
  width: '100%',
  height: SPARK_HEIGHT,
  display: 'block',
  borderRadius: 'var(--radius-control)',
  background: 'var(--bg-subtle-hover)',
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * Presentational Progress window (UI-04).
 *
 * Renders only what it is given: overall and per-connection progress, speed
 * and time left when the parent reports them, an indeterminate bar when the
 * total size is unknown, and an optional sparkline over injected samples.
 * No subscriptions, IPC, timers, effects or actions.
 *
 * Must be rendered inside `<I18nProvider>`.
 */
export function ProgressWindow({ snapshot, speedSamples }: ProgressWindowProps) {
  const { locale } = useI18n();
  const copy = COPY[locale];

  const headingId = useId();
  const overallId = useId();
  const segmentsHeadingId = useId();
  const speedHistoryId = useId();
  const speedSummaryId = useId();

  if (snapshot === null) {
    return (
      <section aria-labelledby={headingId} style={surfaceStyle}>
        <h2 id={headingId} style={titleStyle}>
          {copy.title}
        </h2>
        <p style={captionStyle}>{copy.noData}</p>
      </section>
    );
  }

  const { status, totalBytes, downloadedBytes, speedBps, etaSeconds, segments } = snapshot;
  const downloading = status === 'downloading';

  // Overall progress
  const percent = computeProgressPercent(downloadedBytes, totalBytes);
  const receivedText = formatBytes(downloadedBytes, locale);
  const totalText = percent === null ? null : formatBytes(totalBytes, locale);
  const percentText = percent === null ? null : formatPercent(percent, locale);

  let bytesText: string;
  if (receivedText === null) {
    bytesText = copy.unavailable;
  } else if (totalText === null) {
    bytesText = copy.receivedOnly(receivedText);
  } else {
    bytesText = copy.receivedOfTotal(receivedText, totalText);
  }
  const overallValueText =
    percentText === null ? `${copy.sizeUnknown}. ${bytesText}` : `${percentText}. ${bytesText}`;

  // Speed and time left only mean something while actively downloading.
  const speedText = downloading ? formatBytes(speedBps, locale, true) : null;
  const etaText = downloading ? formatDuration(etaSeconds, locale) : null;

  // Segments, ordered by index without mutating the caller's array.
  const orderedSegments = [...segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
  const mapTotal = isNonNegativeFinite(totalBytes) && totalBytes > 0 ? totalBytes : null;

  const sparkline = speedSamples === undefined ? null : buildSparkline(speedSamples);
  const peakText = sparkline === null ? null : formatBytes(sparkline.peak, locale, true);

  return (
    <section aria-labelledby={headingId} style={surfaceStyle}>
      <h2 id={headingId} style={titleStyle}>
        {copy.title}
      </h2>

      <div style={sectionStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <span id={overallId} style={sectionHeadingStyle}>
            {copy.overall}
          </span>
          <span style={valueStyle}>{percentText ?? copy.sizeUnknown}</span>
        </div>
        {percent === null ? (
          <progress aria-labelledby={overallId} aria-valuetext={overallValueText} style={progressStyle} />
        ) : (
          <progress
            max={100}
            value={percent}
            aria-labelledby={overallId}
            aria-valuetext={overallValueText}
            style={progressStyle}
          />
        )}
        <p style={captionStyle}>{bytesText}</p>
      </div>

      <dl style={listStyle}>
        <dt style={termStyle}>{copy.status}</dt>
        <dd style={valueStyle}>
          <span role="status" aria-live="polite">
            {copy.statuses[status]}
          </span>
        </dd>
        <dt style={termStyle}>{copy.speed}</dt>
        <dd style={valueStyle}>{speedText ?? copy.unavailable}</dd>
        <dt style={termStyle}>{copy.eta}</dt>
        <dd style={valueStyle}>{etaText ?? copy.unavailable}</dd>
      </dl>

      {sparkline !== null && peakText !== null && (
        <div style={sectionStyle}>
          <span id={speedHistoryId} style={sectionHeadingStyle}>
            {copy.speedHistory}
          </span>
          <svg
            role="img"
            aria-labelledby={speedHistoryId}
            aria-describedby={speedSummaryId}
            viewBox={`0 0 ${String(SPARK_WIDTH)} ${String(SPARK_HEIGHT)}`}
            preserveAspectRatio="none"
            style={sparkStyle}
          >
            <path
              d={sparkline.path}
              fill="none"
              stroke="var(--accent)"
              strokeWidth={1.5}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <p id={speedSummaryId} style={captionStyle}>
            {copy.speedHistorySummary(sparkline.validCount, peakText)}
          </p>
        </div>
      )}

      <section aria-labelledby={segmentsHeadingId} style={sectionStyle}>
        <h3 id={segmentsHeadingId} style={sectionHeadingStyle}>
          {copy.segmentsHeading}
        </h3>

        {orderedSegments.length === 0 ? (
          <p style={captionStyle}>{copy.noSegments}</p>
        ) : (
          <>
            {/* Visual byte map of the file; the list below carries the same information. */}
            {mapTotal !== null && (
              <div aria-hidden="true" style={segmentMapStyle}>
                {orderedSegments.map((segment, position) => {
                  const left = clampFraction(segment.startByte / mapTotal);
                  const width = clampFraction(
                    (segment.endByte - segment.startByte + 1) / mapTotal,
                  );
                  const fill = (segmentPercent(segment) ?? 0) / 100;
                  return (
                    <div
                      key={`${String(segment.segmentIndex)}-${String(position)}`}
                      style={{
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        left: `${String(left * 100)}%`,
                        width: `${String(Math.min(width, 1 - left) * 100)}%`,
                        borderInlineStart: '1px solid var(--bg-surface)',
                      }}
                    >
                      <div
                        style={{
                          height: '100%',
                          width: `${String(fill * 100)}%`,
                          background:
                            segment.state === 'error' ? 'var(--status-caution)' : 'var(--accent)',
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            )}

            <ol style={segmentListStyle}>
              {orderedSegments.map((segment, position) => {
                const labelId = `${segmentsHeadingId}-${String(position)}`;
                const label = copy.segmentLabel(
                  Number.isSafeInteger(segment.segmentIndex) && segment.segmentIndex >= 0
                    ? segment.segmentIndex + 1
                    : position + 1,
                );
                const segPercent = segmentPercent(segment);
                const segPercentText = segPercent === null ? null : formatPercent(segPercent, locale);
                const stateText = copy.segmentStates[segment.state];
                const meta = segPercentText === null ? stateText : `${segPercentText} · ${stateText}`;
                return (
                  <li key={`${String(segment.segmentIndex)}-${String(position)}`} style={segmentRowStyle}>
                    <span id={labelId}>{label}</span>
                    {segPercent === null ? (
                      <progress aria-labelledby={labelId} aria-valuetext={stateText} style={progressStyle} />
                    ) : (
                      <progress
                        max={100}
                        value={segPercent}
                        aria-labelledby={labelId}
                        aria-valuetext={`${segPercentText ?? ''}. ${stateText}`}
                        style={progressStyle}
                      />
                    )}
                    <span style={segmentMetaStyle}>{meta}</span>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </section>
    </section>
  );
}
