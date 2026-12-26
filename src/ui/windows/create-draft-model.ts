/**
 * Create-from-check model for the Add Download window (SPEC 4.2 / 5.2).
 *
 * When the parent injects a draft source (in the shipping app this is the
 * download client's `CreateDraftBinding`), the window builds its own create
 * request from what the user actually did in it:
 *
 * - the validated URL in the field, exactly as typed (trimmed only);
 * - the link check that succeeded for that exact URL, as displayed;
 * - an explicit "start now" or "add to queue" choice (no default: the user
 *   must pick one, so `startImmediately` is never guessed);
 * - a visible connection count (pre-selected to the engine default the
 *   source reports, changeable by the user).
 *
 * The source's `build` fills every other field from the engine's own probe
 * result and returns null when it cannot (for example the check it remembers
 * differs from the one displayed). This module never fills in, repairs or
 * guesses a field itself; a refused build keeps adding blocked.
 *
 * Pure and side-effect free. Node runs this file directly through type
 * stripping in the unit tests, so it only uses erasable TypeScript syntax and
 * type-only imports.
 */

import type { AddDownloadProbeSummary, AddDownloadUrlValidation } from './add-download-model';
import type { CreateDownloadHandler } from './create-download-bridge';
import type { CreateSubmitInput } from './create-submit-model';

/** What the user picked: start the download now, or add it to the queue. */
export type CreateStartChoice = 'start' | 'queue';

/** Exactly what the window hands to `build`. Mirrors the client's `CreateDraftRequest`. */
export interface CreateDraftRequestView {
  readonly url: string;
  readonly summary: AddDownloadProbeSummary;
  readonly startImmediately: boolean;
  readonly maxConnections: number;
  /**
   * Media links only (Milestone B): the format the user selected, one of
   * `summary.media.formats[].formatId`. Null for ordinary links.
   */
  readonly mediaFormatId: string | null;
}

/**
 * Draft source injected by the parent. Structurally matches the download
 * client's `CreateDraftBinding`, so this window never imports the adapter.
 */
export interface CreateDraftSource {
  /** A validated, frozen input for the checked link, or null. Must call nothing. */
  readonly build: (request: CreateDraftRequestView) => CreateSubmitInput | null;
  readonly onCreate: CreateDownloadHandler;
  readonly maxConnections: { readonly default: number; readonly max: number };
}

/** Why a draft can't be built yet. The window maps each to localized copy. */
export type CreateDraftBlock =
  | 'needsUrl'
  | 'probeUnavailable'
  | 'needsProbe'
  | 'needsFormat'
  | 'needsStartChoice'
  | 'draftRefused';

export interface CreateDraftContext {
  readonly validation: AddDownloadUrlValidation;
  readonly probeAvailable: boolean;
  /** The successful check that is currently displayed, with the URL it ran for. */
  readonly verified: { readonly url: string; readonly result: AddDownloadProbeSummary } | null;
  readonly choice: CreateStartChoice | null;
  readonly maxConnections: number;
  /** Selected media format id (media links only); ignored for ordinary links. */
  readonly mediaFormatId?: string | null | undefined;
}

/**
 * The selected format of a media check, or null when the id is not one the
 * check offered. Exact string equality; nothing is matched loosely.
 */
export function findMediaFormat(
  summary: AddDownloadProbeSummary,
  formatId: string | null | undefined,
): NonNullable<AddDownloadProbeSummary['media']>['formats'][number] | null {
  const media = summary.media;
  if (media === undefined || typeof formatId !== 'string') return null;
  return media.formats.find((format) => format.formatId === formatId) ?? null;
}

/**
 * The format preselected for a media check: the engine's first (best)
 * option, visible and changeable in the dialog. Null for ordinary links.
 */
export function initialMediaFormatId(summary: AddDownloadProbeSummary): string | null {
  return summary.media?.formats[0]?.formatId ?? null;
}

/**
 * The file name the engine will publish for a media selection: the probe's
 * extension-less stem plus the format's extension (`clip` + `mp3` ->
 * `clip.mp3`). Ordinary links show the suggested name unchanged.
 */
export function displayedFileName(summary: AddDownloadProbeSummary, formatId: string | null | undefined): string {
  const format = findMediaFormat(summary, formatId);
  if (format === null) return summary.suggestedFileName;
  const suffix = `.${format.ext}`;
  const stem = summary.suggestedFileName;
  // Same rule as the engine (`media_file_name`): an existing extension in any
  // case is replaced by the lowercase one, otherwise it is appended.
  if (stem.length > suffix.length && stem.toLowerCase().endsWith(suffix)) {
    return `${stem.slice(0, stem.length - suffix.length)}${suffix}`;
  }
  return `${stem}${suffix}`;
}

export type CreateDraftPreparation =
  | { readonly input: CreateSubmitInput; readonly block: null }
  | { readonly input: null; readonly block: CreateDraftBlock };

/** Upper bound on offered connection counts, whatever the source reports. */
const CONNECTION_OPTION_LIMIT = 64;

function blocked(block: CreateDraftBlock): CreateDraftPreparation {
  return { input: null, block };
}

function upperConnections(source: CreateDraftSource): number {
  const max = source.maxConnections.max;
  return Number.isSafeInteger(max) && max >= 1 ? Math.min(max, CONNECTION_OPTION_LIMIT) : 1;
}

/** Connection counts the window offers: 1 … the source's maximum. */
export function connectionOptions(source: CreateDraftSource): number[] {
  return Array.from({ length: upperConnections(source) }, (_, index) => index + 1);
}

/** The engine default the source reports, if it is one of the offered counts; otherwise 1. */
export function initialConnections(source: CreateDraftSource): number {
  const value = source.maxConnections.default;
  return Number.isSafeInteger(value) && value >= 1 && value <= upperConnections(source) ? value : 1;
}

/** Parses the start-choice `<select>` value. Anything else means "not chosen". */
export function parseStartChoice(value: string): CreateStartChoice | null {
  return value === 'start' || value === 'queue' ? value : null;
}

/**
 * Builds the create input for what is on screen, or says why it can't.
 * Calls `source.build` only once everything the user must provide is present;
 * a throwing or refusing build yields `draftRefused`. The returned input is
 * the source's object, untouched.
 */
export function prepareDraft(source: CreateDraftSource, context: CreateDraftContext): CreateDraftPreparation {
  const { validation, probeAvailable, verified, choice, maxConnections } = context;
  if (!validation.ok) return blocked('needsUrl');
  if (!probeAvailable) return blocked('probeUnavailable');
  if (verified === null || verified.url !== validation.url) return blocked('needsProbe');
  let mediaFormatId: string | null = null;
  if (verified.result.media !== undefined) {
    const format = findMediaFormat(verified.result, context.mediaFormatId);
    if (format === null) return blocked('needsFormat');
    mediaFormatId = format.formatId;
  }
  if (choice !== 'start' && choice !== 'queue') return blocked('needsStartChoice');
  let input: CreateSubmitInput | null;
  try {
    input = source.build({
      url: validation.url,
      summary: verified.result,
      startImmediately: choice === 'start',
      maxConnections,
      mediaFormatId,
    });
  } catch {
    input = null;
  }
  if (input === null || typeof input !== 'object') return blocked('draftRefused');
  return { input, block: null };
}
