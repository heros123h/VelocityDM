export const OPT_IN_STORAGE_KEY = 'velocitydm.optIn';
export const INTERCEPT_SUFFIXES_STORAGE_KEY = 'velocitydm.interceptSuffixes';

export const DEFAULT_INTERCEPT_SUFFIXES: readonly string[] = Object.freeze([
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.zst',
  '.exe',
  '.msi',
  '.msix',
  '.iso',
  '.img',
  '.apk',
  '.pdf',
  '.mp4',
  '.mkv',
  '.webm',
  '.mp3',
  '.flac',
  '.wav',
  '.m4a',
]);

export function decodeOptIn(raw: unknown): boolean {
  return raw === true;
}

export function isValidInterceptSuffix(suffix: unknown): suffix is string {
  if (typeof suffix !== 'string') {
    return false;
  }

  return (
    suffix.length > 1 &&
    suffix.startsWith('.') &&
    suffix.trim() === suffix &&
    !/^\.+$/.test(suffix) &&
    !suffix.includes('/') &&
    !suffix.includes('\\')
  );
}

export function decodeInterceptSuffixes(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_INTERCEPT_SUFFIXES;
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isValidInterceptSuffix(item)) {
      continue;
    }
    const lower = item.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(lower);
    }
  }

  return normalized.length > 0 ? normalized : DEFAULT_INTERCEPT_SUFFIXES;
}

export function hasAllowedInterceptSuffix(
  fileName: string,
  allowedSuffixes: readonly string[],
): boolean {
  if (typeof fileName !== 'string' || !Array.isArray(allowedSuffixes)) {
    return false;
  }

  const baseFileName = fileName.split(/[\\/]/).pop() ?? '';
  if (baseFileName.length === 0) {
    return false;
  }

  const normalizedFileName = baseFileName.toLowerCase();

  for (const suffix of allowedSuffixes) {
    if (!isValidInterceptSuffix(suffix)) {
      continue;
    }

    const normalizedSuffix = suffix.toLowerCase();
    if (!normalizedFileName.endsWith(normalizedSuffix)) {
      continue;
    }

    const stem = normalizedFileName.slice(
      0,
      normalizedFileName.length - normalizedSuffix.length,
    );
    if (stem.trim().length > 0 && !/^\.+$/.test(stem)) {
      return true;
    }
  }

  return false;
}
