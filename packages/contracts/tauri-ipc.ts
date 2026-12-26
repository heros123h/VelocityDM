import type {
  CreateDownloadInput,
  DownloadItemDto,
  ProbeRequest,
  ProbeResult,
} from './ipc-types';

/** Provisional. Section 4.2 names this DTO but leaves its fields open. */
export type QueueConfigDto = Record<string, unknown>;

/** Provisional. Section 4.2 names this DTO but leaves its fields open. */
export type AppSettingsDto = Record<string, unknown>;

type NoArguments = Record<string, never>;

export interface TauriCommands {
  /**
   * `handoffRequestId` is additive (QA-02): the `requestId` of the accepted,
   * browser-authorized hand-off the dialog shows. The desktop then probes
   * with that hand-off's browser cookies, for exactly its URL, or fails with
   * `HandoffAuthorizationRequired`. The page never sees the cookies, and
   * `req.cookies` / `req.headers` stay rejected.
   */
  probe_url: { args: { req: ProbeRequest; handoffRequestId?: string }; result: ProbeResult };
  /** `handoffRequestId`: as for `probe_url`; a successful create consumes it. */
  create_download: {
    args: { input: CreateDownloadInput; handoffRequestId?: string };
    result: DownloadItemDto;
  };
  create_batch_downloads: { args: { inputs: CreateDownloadInput[] }; result: DownloadItemDto[] };
  pause_download: { args: { id: string }; result: void };
  resume_download: { args: { id: string }; result: void };
  refresh_download_url: {
    args: { id: string; newUrl: string; headers?: Record<string, string> };
    result: void;
  };
  delete_download: { args: { id: string; deleteFileOnDisk: boolean }; result: void };
  set_global_speed_limit: { args: { bytesPerSec: number }; result: void };
  control_queue: { args: { queueId: string; action: 'start' | 'stop' }; result: void };
  update_queue_config: { args: { config: QueueConfigDto }; result: void };
  open_completed_file: { args: { id: string; revealInExplorer: boolean }; result: void };
  get_media_tools_status: {
    args: NoArguments;
    result: { ytdlpVersion: string; ffmpegVersion: string };
  };
  update_ytdlp_verified: {
    args: NoArguments;
    result: { oldVersion: string; newVersion: string };
  };
  get_app_settings: { args: { settings?: AppSettingsDto }; result: AppSettingsDto };
  save_app_settings: { args: { settings?: AppSettingsDto }; result: AppSettingsDto };
  /** Additive (Milestone A): every persisted download, oldest first. */
  list_downloads: { args: NoArguments; result: DownloadItemDto[] };
  /** Additive (Milestone A, DL-05): per-download limit; `0` = no task limit. */
  set_download_speed_limit: { args: { id: string; bytesPerSec: number }; result: void };
  /**
   * Additive (Native Messaging hand-off): the local main webview has
   * registered its `bridge://open-add-dialog` listener. Local `main` only.
   */
  bridge_handoff_ready: { args: NoArguments; result: void };
  /**
   * Additive (Native Messaging hand-off): answer for one delivered
   * `requestId`. `accepted: true` only once the populated Add dialog is on
   * screen; the browser cancels its own download only after this succeeds.
   * Local `main` only.
   */
  bridge_settle_handoff: { args: { requestId: string; accepted: boolean }; result: void };
}

export interface TauriEvents {
  'download://tick': DownloadItemDto[];
  'download://state-changed': DownloadItemDto;
  /**
   * `requestId`, `source` and `authorization` are additive (Native Messaging
   * hand-off). The desktop never includes `headers` or `cookies` in
   * `probeRequest`. `authorization: 'browser_session'` (QA-02) only says the
   * desktop holds the browser's cookies for this exact URL in memory; pass
   * `requestId` as `handoffRequestId` to use them after accepting.
   */
  'bridge://open-add-dialog': {
    probeRequest: ProbeRequest;
    requestId?: string;
    source?: BridgeHandoffSource;
    authorization?: 'browser_session';
  };
  'media://ytdlp-update-progress': {
    stage: 'fetching' | 'verifying_sha256' | 'completed' | 'error';
    percent: number;
    message: string;
  };
}

/** Display-only facts the browser declared for a hand-off (additive). */
export interface BridgeHandoffSource {
  kind: 'download' | 'media_stream' | 'social_video';
  pageTitle?: string;
  mimeType?: string;
  fileSize?: number;
}
