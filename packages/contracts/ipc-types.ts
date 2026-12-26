export type DownloadCategory = 'video' | 'music' | 'compressed' | 'programs' | 'documents' | 'general';
export type EngineKind = 'multipart' | 'hls_dash' | 'ytdlp';
export type DownloadStatus =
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

export interface SegmentSnapshot {
  segmentIndex: number;
  startByte: number;
  currentByte: number;
  endByte: number;
  state: 'idle' | 'active' | 'completed' | 'error';
}

export interface MediaFormatOption {
  formatId: string;        // VD: "137+140", "bestaudio/mp3", "hls-1080p"
  label: string;           // VD: "1080p60 MP4 (Video + Audio)", "MP3 320kbps (Audio Only)"
  ext: string;             // "mp4" | "mkv" | "webm" | "mp3" | "m4a"
  resolution?: string;     // "3840x2160", "1920x1080"...
  fps?: number;
  estimatedBytes?: number;
  audioOnly: boolean;
}

export interface ProbeRequest {
  url: string;
  pageUrl?: string;
  suggestedFileName?: string;
  headers?: Record<string, string>;
  cookies?: Array<{ name: string; value: string; domain: string; path: string }>;
  forceEngine?: EngineKind;
}

export interface ProbeResult {
  url: string;
  finalUrl: string;
  engineKind: EngineKind;
  suggestedFileName: string;
  suggestedSaveDir: string;
  category: DownloadCategory;
  totalBytes: number | null;
  resumable: boolean;
  title?: string;
  thumbnailUrl?: string;
  durationSec?: number;
  formats?: MediaFormatOption[];
  playlistItems?: Array<{ id: string; title: string; url: string; durationSec?: number }>;
}

export interface CreateDownloadInput {
  url: string;
  pageUrl?: string;
  fileName: string;
  saveDir: string;
  category: DownloadCategory;
  engineKind: EngineKind;
  startImmediately: boolean; // true = "Tải ngay", false = "Thêm vào hàng đợi"
  queueId?: string;
  maxConnections?: number;
  mediaFormatId?: string;
  subtitleLangs?: string[];
  expectedChecksum?: string; // "sha256:..." hoặc "md5:..."
  headers?: Record<string, string>;
  cookies?: Array<{ name: string; value: string; domain: string; path: string }>;
}

export interface DownloadItemDto {
  id: string;
  url: string;
  pageUrl?: string;
  fileName: string;
  saveDir: string;
  category: DownloadCategory;
  engineKind: EngineKind;
  status: DownloadStatus;
  totalBytes: number | null;
  downloadedBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  resumable: boolean;
  maxConnections: number;
  queueId: string;
  expectedChecksum?: string;
  computedChecksum?: string;
  errorMessage?: string;
  createdAt: number;
  completedAt?: number;
  segments: SegmentSnapshot[];
}
