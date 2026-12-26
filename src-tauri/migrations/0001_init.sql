PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS queues (
    id TEXT PRIMARY KEY,                     -- 'main', 'night', hoặc UUID
    name TEXT NOT NULL,
    max_concurrent INTEGER NOT NULL DEFAULT 3,
    start_time TEXT,                         -- 'HH:MM' (24h) hoặc NULL
    stop_time TEXT,                          -- 'HH:MM' (24h) hoặc NULL
    days_of_week TEXT NOT NULL DEFAULT '1,2,3,4,5,6,7',
    post_action TEXT NOT NULL DEFAULT 'none' -- 'none' | 'open_folder' | 'sleep' | 'hibernate' | 'shutdown'
);

INSERT OR IGNORE INTO queues (id, name, max_concurrent) VALUES ('main', 'Hàng đợi chính', 3);

CREATE TABLE IF NOT EXISTS downloads (
    id TEXT PRIMARY KEY,                     -- UUID v4
    url TEXT NOT NULL,
    page_url TEXT,
    file_name TEXT NOT NULL,
    save_dir TEXT NOT NULL,
    category TEXT NOT NULL,                  -- 'video' | 'music' | 'compressed' | 'programs' | 'documents' | 'general'
    engine_kind TEXT NOT NULL,               -- 'multipart' | 'hls_dash' | 'ytdlp'
    status TEXT NOT NULL,                    -- Xem DownloadStatus ở 4.2
    total_bytes INTEGER,                     -- NULL nếu chưa rõ kích thước (stream)
    downloaded_bytes INTEGER NOT NULL DEFAULT 0,
    resumable INTEGER NOT NULL DEFAULT 0,    -- 0 hoặc 1
    max_connections INTEGER NOT NULL DEFAULT 8,
    speed_limit_bps INTEGER NOT NULL DEFAULT 0, -- 0 = không giới hạn riêng
    queue_id TEXT NOT NULL DEFAULT 'main' REFERENCES queues(id),
    expected_checksum TEXT,                  -- Định dạng 'sha256:<hex>' hoặc 'md5:<hex>'
    computed_checksum TEXT,
    media_format_id TEXT,                    -- Ví dụ '137+140' hoặc 'bestvideo+bestaudio' cho yt-dlp
    headers_json TEXT,                       -- Chỉ lưu User-Agent/Referer cần cho Resume; xóa Cookie nhạy cảm khi Completed
    etag TEXT,
    last_modified TEXT,
    error_message TEXT,
    created_at INTEGER NOT NULL,             -- Unix epoch ms
    completed_at INTEGER
);

CREATE TABLE IF NOT EXISTS segments (
    download_id TEXT NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
    segment_index INTEGER NOT NULL,
    start_byte INTEGER NOT NULL,
    current_byte INTEGER NOT NULL,
    end_byte INTEGER NOT NULL,
    state TEXT NOT NULL,                     -- 'idle' | 'active' | 'completed' | 'error'
    PRIMARY KEY (download_id, segment_index)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
