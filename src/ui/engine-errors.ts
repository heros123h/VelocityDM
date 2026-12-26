/**
 * Stable, non-echoing error codes the download engine (and the client
 * adapter in ./backend/download-client.ts) can report. Each code has a
 * localized sentence in every dictionary (see i18n/types.ts `errors`).
 *
 * Sources:
 * - command rejections (`ManagerError::code`, IPC validation codes, and
 *   `Unimplemented` for commands the engine does not support yet);
 * - `DownloadItemDto.errorMessage` for failed downloads (transfer, disk,
 *   checksum and publish checks);
 * - client-side codes: `NotConnected`, `UnknownDownload`, `EventsUnavailable`,
 *   `InvalidResponse`.
 *
 * Pure: no imports, erasable TypeScript only (Node type stripping).
 */

export const ENGINE_ERROR_CODES = [
  // Client side
  'NotConnected',
  'UnknownDownload',
  'EventsUnavailable',
  'InvalidResponse',
  // Command availability
  'EngineUnavailable',
  'Unimplemented',
  // Request validation
  'InvalidUrl',
  'InvalidPageUrl',
  'CredentialsNotSupported',
  'InvalidFileName',
  'InvalidSaveDir',
  'InvalidConnections',
  'InvalidQueue',
  'InvalidChecksum',
  'InvalidSpeedLimit',
  'UnsupportedEngine',
  'UnsupportedOption',
  'RequestHeadersNotSupported',
  'CookiesNotSupported',
  // Browser hand-off authorization (QA-02)
  'HandoffAuthorizationRequired',
  'HandoffBusy',
  // Manager
  'ProbeFailed',
  'ProbeRejected',
  'UnknownSizeNotSupported',
  'NotFound',
  'NotResumable',
  'InvalidState',
  'StorageError',
  // Transfer and output checks (DownloadItemDto.errorMessage)
  'NetworkError',
  'SourceChanged',
  'LinkExpired',
  'ProtocolError',
  'DiskError',
  'ChecksumMismatch',
  'PublishFailed',
  'Interrupted',
  'StageMissing',
  'StageCreateFailed',
  // Media engines (Milestone B: media::MediaError codes)
  'MediaToolsUnavailable',
  'YtDlpUnavailable',
  'FfmpegUnavailable',
  'MediaToolBusy',
  'InvalidManifest',
  'DrmNotSupported',
  'LiveNotSupported',
  'PlaylistNotSupported',
  'NoMediaFormats',
  'MediaFormatRequired',
  'MediaFormatNotOffered',
  'MediaFormatUnavailable',
  'MediaToolFailed',
  'MediaTimedOut',
  'MediaOutputInvalid',
  'NoAudioStream',
  'NoVideoStream',
  'Cancelled',
  // Verified yt-dlp update (media::updater::UpdateError codes)
  'UpdateInProgress',
  'UpdateNetworkError',
  'UpdateHttpStatus',
  'UpdateOriginRejected',
  'UpdateTooLarge',
  'UpdateInvalidRelease',
  'UpdateMissingAsset',
  'UpdateDuplicateAsset',
  'UpdateSizeMismatch',
  'UpdateSumsMalformed',
  'UpdateMissingDigest',
  'UpdateDuplicateDigest',
  'UpdateDigestMismatch',
  'UpdateNotExecutable',
  'UpdateVersionMismatch',
  'UpdateDiskError',
] as const;

export type EngineErrorCode = (typeof ENGINE_ERROR_CODES)[number];

const KNOWN: ReadonlySet<string> = new Set<string>(ENGINE_ERROR_CODES);

/** Shape of a stable engine code: an identifier, never free text. */
const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function isEngineErrorCode(value: unknown): value is EngineErrorCode {
  return typeof value === 'string' && KNOWN.has(value);
}

/**
 * The value as a displayable code, or null. Only identifier-shaped strings
 * qualify, so free text (which could carry a URL or path) is never shown.
 */
export function asDisplayableCode(value: unknown): string | null {
  return typeof value === 'string' && CODE_PATTERN.test(value) ? value : null;
}
