import { asDisplayableCode, isEngineErrorCode } from './engine-errors';
import type { Locale, Messages } from './i18n';

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const;

/** Bytes per "KB" in the speed-limit fields (decimal, matching the displayed SI sizes). */
export const BYTES_PER_KB = 1000;

/** Decimal (SI) size or rate, localized via Intl. Null when unknown or invalid. */
export function formatBytes(bytes: number | null | undefined, locale: Locale, perSecond = false): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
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

/**
 * Localized sentence for an engine/client error code. Unknown identifier-shaped
 * codes are shown as a code; anything else (free text that could carry a URL
 * or path) is never echoed.
 */
export function errorText(messages: Messages, code: unknown): string {
  if (isEngineErrorCode(code)) return messages.errors[code];
  return messages.errorUnknown(asDisplayableCode(code));
}

/**
 * Parses a whole, non-negative KB/s value from a text field into bytes per
 * second. Null when the text is not such a number or the result is unsafe.
 */
export function parseKbPerSecond(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,12}$/.test(trimmed)) return null;
  const bytes = Number(trimmed) * BYTES_PER_KB;
  return Number.isSafeInteger(bytes) ? bytes : null;
}
