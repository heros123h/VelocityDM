import type { DownloadStatus } from 'contracts';
import type { DownloadActionId } from '../actions';
import type { CategoryId } from '../categories';
import type { BackendConnectionState } from '../connection';
import type { EngineErrorCode } from '../engine-errors';

/** UI languages from SPEC 5.2. Matches the `vi`/`en` values of AppSettingsDto. */
export const LOCALES = ['vi', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

interface ConnectionCopy {
  readonly label: string;
  readonly detail: string;
}

/**
 * Shape every dictionary must satisfy. Each dictionary is annotated with this
 * type, so a missing, extra, or misspelled key fails the typecheck.
 * Records keyed by internal ids (categories, connection states, actions,
 * download statuses, engine error codes) make sure every id has a label in
 * every language.
 */
export interface Messages {
  readonly shellTag: string;
  readonly skipToContent: string;

  readonly language: {
    /** Accessible name and tooltip of the UI language picker. */
    readonly label: string;
  };

  readonly connection: Readonly<Record<BackendConnectionState, ConnectionCopy>>;

  readonly sidebar: {
    readonly heading: string;
  };

  readonly categories: Readonly<Record<CategoryId, string>>;

  readonly toolbar: {
    readonly label: string;
    readonly actions: Readonly<Record<DownloadActionId, string>>;
    readonly unavailableNote: string;
    readonly unavailableTitle: string;
    /** Note shown while connected, when some actions are unavailable. */
    readonly connectedNote: string;
    readonly selectFirstTitle: string;
    readonly notApplicableTitle: string;
    readonly deleteUnavailableTitle: string;
  };

  readonly downloads: {
    readonly emptyTitle: string;
    readonly emptyBodyDisconnected: string;
    readonly emptyHintDisconnected: string;
    readonly emptyBodyConnected: string;
    readonly emptyBodyConnecting: string;
    readonly connectFailed: (reason: string) => string;
    readonly retry: string;
    readonly listCaption: string;
    readonly columns: {
      readonly name: string;
      readonly status: string;
      readonly progress: string;
      readonly speed: string;
      readonly size: string;
    };
    readonly notAvailable: string;
    readonly sizeUnknown: string;
  };

  /** Mirrors `DownloadStatus` from the frozen contracts. */
  readonly statuses: Readonly<Record<DownloadStatus, string>>;

  readonly actionResults: {
    readonly pending: string;
    readonly pauseAccepted: string;
    readonly resumeAccepted: string;
    readonly failed: (detail: string) => string;
  };

  readonly engine: {
    readonly heading: string;
    readonly globalLimitLabel: string;
    readonly limitHint: string;
    readonly limitInvalid: string;
    readonly apply: string;
    readonly limitApplied: (value: string) => string;
    readonly unlimited: string;
    readonly queueLabel: string;
    readonly startQueue: string;
    readonly stopQueue: string;
    readonly queueStartAccepted: string;
    readonly queueStopAccepted: string;
    readonly maxConcurrentLabel: string;
    readonly queueConfigAccepted: string;
    readonly disconnectedHint: string;
  };

  /** Media tools panel (Milestone B, UI-07): versions and explicit verified yt-dlp update. */
  readonly mediaTools: {
    readonly heading: string;
    readonly ytdlpLabel: string;
    readonly ffmpegLabel: string;
    readonly notChecked: string;
    readonly missing: string;
    readonly checkStatus: string;
    readonly checking: string;
    readonly update: string;
    readonly updateHint: string;
    readonly updating: string;
    readonly progressLabel: string;
    readonly stages: {
      readonly fetching: string;
      readonly verifying_sha256: string;
      readonly completed: string;
      readonly error: string;
    };
    readonly updated: (oldVersion: string, newVersion: string) => string;
    readonly upToDate: (version: string) => string;
    readonly failed: (detail: string) => string;
  };

  readonly details: {
    readonly heading: string;
    readonly none: string;
    readonly fileName: string;
    readonly folder: string;
    readonly status: string;
    readonly connections: string;
    readonly error: string;
    readonly checksum: string;
    readonly checksumVerified: (value: string) => string;
    readonly checksumExpected: (value: string) => string;
    readonly checksumNone: string;
    readonly taskLimitLabel: string;
  };

  /** Localized sentence for every stable engine/client error code. */
  readonly errors: Readonly<Record<EngineErrorCode, string>>;
  /** Fallback for codes without a sentence; `code` is identifier-shaped or null. */
  readonly errorUnknown: (code: string | null) => string;
}
