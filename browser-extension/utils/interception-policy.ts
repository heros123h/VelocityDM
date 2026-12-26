export type InterceptionDecision = 'keep-browser' | 'handoff-accepted';

export interface InterceptionPolicyConfig {
  readonly optIn: boolean;
  readonly allowedSuffixes: readonly string[];
}

export interface SyntheticDownloadRecord {
  readonly downloadId: string;
  readonly fileName: string;
  readonly altHeld: boolean;
}

export interface DesktopAcknowledgementRecord {
  readonly downloadId: string;
  readonly online: boolean;
  readonly accepted: boolean;
  readonly fresh: boolean;
}

export interface InterceptionEvaluationInput {
  readonly config: InterceptionPolicyConfig;
  readonly download: SyntheticDownloadRecord;
  readonly acknowledgement?: DesktopAcknowledgementRecord | null | undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidSuffix(suffix: unknown): suffix is string {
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

function hasAllowedSuffix(
  fileName: string,
  allowedSuffixes: readonly string[],
): boolean {
  const baseFileName = fileName.split(/[\\/]/).pop() ?? '';
  if (baseFileName.length === 0) {
    return false;
  }

  const normalizedFileName = baseFileName.toLowerCase();

  for (const suffix of allowedSuffixes) {
    if (!isValidSuffix(suffix)) {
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

export function evaluateInterceptionPolicy(
  input: InterceptionEvaluationInput,
): InterceptionDecision {
  if (!isObject(input)) {
    return 'keep-browser';
  }

  const { config, download, acknowledgement } = input;

  if (!isObject(config) || !isObject(download) || !isObject(acknowledgement)) {
    return 'keep-browser';
  }

  if (config.optIn !== true) {
    return 'keep-browser';
  }

  if (download.altHeld !== false) {
    return 'keep-browser';
  }

  if (
    !isNonEmptyString(download.downloadId) ||
    typeof download.fileName !== 'string' ||
    !Array.isArray(config.allowedSuffixes)
  ) {
    return 'keep-browser';
  }

  if (!hasAllowedSuffix(download.fileName, config.allowedSuffixes)) {
    return 'keep-browser';
  }

  if (
    !isNonEmptyString(acknowledgement.downloadId) ||
    acknowledgement.downloadId !== download.downloadId ||
    acknowledgement.online !== true ||
    acknowledgement.accepted !== true ||
    acknowledgement.fresh !== true
  ) {
    return 'keep-browser';
  }

  return 'handoff-accepted';
}
