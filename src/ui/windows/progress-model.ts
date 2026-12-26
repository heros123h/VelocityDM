/**
 * UI-04 model for the Progress window (SPEC 4.2 / 5.2).
 *
 * Pure and side-effect free: no network, no IPC, no subscriptions, no imports.
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax (no enums, namespaces or parameter
 * properties).
 *
 * Inputs mirror `DownloadItemDto.downloadedBytes` / `DownloadItemDto.totalBytes`
 * from the frozen contracts (`totalBytes` is null when the size is unknown,
 * e.g. streams).
 */

/**
 * Percentage (0–100) of a transfer that has been received, or null when no
 * meaningful percentage exists (unknown, zero or invalid total; invalid or
 * negative received).
 *
 * Not rounded; values above the total are capped at 100.
 */
export function computeProgressPercent(received: number, total: number | null): number | null {
  if (total === null || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  if (!Number.isFinite(received) || received < 0) {
    return null;
  }
  const percent = (received / total) * 100;
  // `received` may be -0; normalise so callers never see a negative zero.
  if (percent <= 0) {
    return 0;
  }
  return percent >= 100 ? 100 : percent;
}

/**
 * Percent text rounded *down* to one decimal, so the UI never reads "100%"
 * before the transfer has actually reached its total.
 *
 * Shared by the Progress window's visible percentage and its accessible
 * `aria-valuetext`, so both always read the same. `locale` is a BCP 47 tag
 * (the app's `Locale` values); it is typed as `string` to keep this module
 * free of imports.
 */
export function formatPercent(percent: number, locale: string): string {
  let floored: number;
  if (percent >= 100) {
    floored = 100;
  } else {
    // The epsilon absorbs binary noise on ordinary values (e.g. 57.3 stored as
    // 57.2999…), but near the top it — or `percent * 10` itself — can round up
    // to 1000. Anything still below 100 must never read "100%".
    floored = Math.min(Math.floor(percent * 10 + 1e-9) / 10, 99.9);
  }
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
    floored / 100,
  );
}
