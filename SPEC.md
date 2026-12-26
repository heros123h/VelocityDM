# Engineering & Multi-Agent Orchestration Specification (`SPEC.md`) — VelocityDM v1.0

- **Project:** `VelocityDM` (Open-Source Windows Download Accelerator & Video Downloader)
- **License:** `MIT`
- **Source PRD:** `prd_download_manager.md` (v1.2)
- **Target OS & Arch:** Windows 10 (1903+), Windows 11, Future Windows (`x86_64-pc-windows-msvc`, `aarch64-pc-windows-msvc`)
- **Orchestrator:** **Hermes Agent**
- **Worker Agents:** **Codex**, **Claude Code**, **Antigravity**

---

## 1. Mục tiêu Tài liệu & Nguyên tắc Điều phối cho Hermes Agent

Tài liệu `SPEC.md` này là **Nguồn sự thật duy nhất (Single Source of Truth - SSoT)** để **Hermes Agent** phân rã tác vụ, cấp phát `git worktree`, kiểm soát hợp đồng giao tiếp (Contracts) và hợp nhất code từ 3 agent (**Codex**, **Claude Code**, **Antigravity**) nhằm xuất bản phiên bản **VelocityDM v1.0 hoàn chỉnh, dùng được ngay thay thế IDM**.

### 1.1. Quy tắc Bất biến (Global Invariants — Mọi Agent bắt buộc tuân thủ)
1. **Contract-First (Khóa hợp đồng trước khi code song song):** Không agent nào được tự ý đổi tên Tauri Command, Event payload, khóa JSON của Native Messaging hay bảng SQLite đã quy định tại **Mục 4** nếu không có phê duyệt cập nhật `SPEC.md` từ **Hermes Agent**.
2. **Strict File Ownership (Cô lập vùng sở hữu tệp):** Mỗi agent chỉ được sửa file trong phân vùng thư mục được giao tại **Mục 2.2** trên nhánh `git worktree` riêng của mình để triệt tiêu xung đột merge (`merge conflict = 0`).
3. **Zero-Malware-Heuristic Guardrails (Bắt buộc sạch 100% trước Antivirus):**
   - **CẤM TUYỆT ĐỐI:** `UPX` hoặc bất kỳ binary packer/obfuscator nào; `DLL Injection`, `SetWindowsHookEx`, Winsock LSP, WFP network driver; `requireAdministrator` trong `app.manifest`; tải và chạy ngầm `.exe` từ `%TEMP%`.
   - **BẮT BUỘC:** Biên dịch bằng toolchain `pc-windows-msvc`; nhúng đầy đủ PE `VersionInfo` metadata; giao tiếp trình duyệt thuần `Native Messaging` (`HKCU`); xác thực mã băm `SHA-256` bắt buộc khi cập nhật `yt-dlp.exe`.
4. **No Placeholder / No Mock in Production:** Bản v1.0 phải hoạt động thực tế 100% từ lõi tải đa luồng đến ghép video `FFmpeg` và bộ cài đặt Windows `.msi`/`Setup.exe`.

---

## 2. Cấu trúc Monorepo & Phân quyền Sở hữu Thư mục (Ownership Matrix)

### 2.1. Cây thư mục chuẩn của Dự án

```text
velocity-dm/
├── SPEC.md                                 # [Hermes] Tài liệu đặc tả gốc
├── LICENSE                                 # [Hermes] MIT License
├── Cargo.toml                              # [Hermes/Codex] Rust Workspace (src-tauri + velocity-nmh)
├── package.json                            # [Hermes] Workspace scripts & frontend dependencies
├── packages/
│   └── contracts/
│       └── ipc-types.ts                    # [Hermes - FROZEN] TypeScript IPC & Domain contracts
├── crates/
│   └── velocity-nmh/                       # [Codex] Binary Native Messaging Host siêu nhẹ (~200KB)
│       ├── Cargo.toml
│       └── src/main.rs                     # StdIO <-> Windows Named Pipe bridge
├── src-tauri/                              # [Codex + Claude Code theo phân vùng]
│   ├── Cargo.toml
│   ├── build.rs                            # Nhúng Windows VersionInfo & app.manifest (asInvoker)
│   ├── tauri.conf.json
│   ├── migrations/
│   │   └── 0001_init.sql                   # [Codex - FROZEN] SQLite WAL schema
│   ├── binaries/                           # Sidecar binaries (yt-dlp, ffmpeg theo target triple)
│   └── src/
│       ├── main.rs                         # Entrypoint + Single-Instance plugin
│       ├── ipc/                            # [Codex] Tauri commands, Named Pipe server, DTOs
│       ├── db/                             # [Codex] SQLite repository & crash recovery
│       ├── engine/                         # [Codex] Dynamic segmentation, Range HTTP, Speed limiter, Checksum
│       ├── media/                          # [Codex] HLS/DASH parser, yt-dlp controller, FFmpeg merger, SHA256 updater
│       ├── queue/                          # [Codex] Queue manager, Scheduler, Power actions (Shutdown/Sleep)
│       └── ui_shell/                       # [Claude Code] System Tray, Multi-window (Main, AddDialog, Progress), Clipboard
├── src/                                    # [Claude Code] React + TypeScript + Tailwind Fluent UI
│   ├── main.tsx
│   ├── i18n/                               # Tiếng Việt (vi.json) & Tiếng Anh (en.json)
│   ├── stores/                             # Zustand state stores đồng bộ với Tauri Events
│   ├── windows/
│   │   ├── MainDashboard.tsx               # Cửa sổ quản lý chính kiểu IDM hiện đại
│   │   ├── AddDownloadWindow.tsx           # Hộp thoại bắt link (< 250ms) & chọn chất lượng Video MXH
│   │   └── ProgressWindow.tsx              # Cửa sổ biểu đồ tốc độ & thanh phân đoạn từng luồng
│   └── components/                         # Fluent UI components, Queue/Scheduler modal, Settings modal
├── browser-extension/                      # [Antigravity] WXT + TypeScript Manifest V3 (Chrome/Edge/Cốc Cốc/Firefox)
│   ├── wxt.config.ts
│   ├── entrypoints/
│   │   ├── background.ts                   # Download interceptor, Stream sniffer (.m3u8/.mpd), Native Messaging client
│   │   ├── video-overlay.content.ts        # Shadow DOM Floating "Tải Video này" panel trên <video>
│   │   └── popup/                          # Bật/tắt bắt link nhanh, trạng thái kết nối Desktop App
│   └── utils/
├── installer/                              # [Antigravity] WiX (.msi) / NSIS hooks & Native Messaging JSON templates
│   ├── nmh-chrome.json.hbs
│   ├── nmh-firefox.json.hbs
│   └── windows-hooks.nsi                   # Đăng ký/xóa sạch HKCU NativeMessagingHosts khi Install/Uninstall
├── .github/
│   └── workflows/                          # [Antigravity] CI Test, MSVC x64/ARM64 Build, SignPath Signing, VirusTotal check
└── tests/
    └── e2e/                                # [Antigravity] Kịch bản kiểm thử tích hợp end-to-end
```

### 2.2. Ma trận Phân công Nhân sự Agent cho Hermes

```mermaid
flowchart TD
    Hermes["Hermes Agent (Orchestrator & Gatekeeper)"]

    subgraph Wave0["Wave 0: Khởi tạo & Khóa Hợp đồng"]
        H0["Hermes / Codex: Tạo Repo, Cargo Workspace, ipc-types.ts & 0001_init.sql"]
    end

    subgraph Wave1["Wave 1: Thực thi Song song trên 3 Git Worktrees"]
        Codex["Codex (feat/core-engine): Rust Multi-part Engine, SQLite, HLS/yt-dlp & velocity-nmh"]
        Claude["Claude Code (feat/fluent-ui): Win11 Fluent UI (VI/EN), Segment Visualizer & System Tray"]
        AGY["Antigravity (feat/ext-installer): MV3 Extension, Floating Video Bar, Clean Installer & CI"]
    end

    subgraph Wave2["Wave 2: Tích hợp & Kiểm định v1.0"]
        Int["Hermes + Antigravity: Merge Worktrees, E2E Browser-to-Disk Test & AV Hygiene Audit"]
    end

    Hermes --> Wave0 --> Wave1
    Wave1 --> Codex & Claude & AGY
    Codex & Claude & AGY --> Wave2
```

| Agent | Nhánh Worktree | Sở hữu Độc quyền (Read/Write) | Quyền Chỉ đọc (Read-Only) | Thế mạnh khai thác |
| :--- | :--- | :--- | :--- | :--- |
| **Hermes Agent** | `main` | `SPEC.md`, `packages/contracts/**`, root `package.json`, `Cargo.toml` | Toàn bộ repo | Điều phối DAG, kiểm duyệt PR từng Wave, chạy Gate check, giải quyết lệch hợp đồng. |
| **Codex** | `feat/core-engine` | `crates/velocity-nmh/**`, `src-tauri/migrations/**`, `src-tauri/src/{ipc,db,engine,media,queue}/**` | `packages/contracts/**`, `SPEC.md` | Lập trình hệ thống Rust bất đồng bộ, quản lý byte-offset I/O, Win32 Named Pipe, xử lý lỗi mạng & concurrency phức tạp. |
| **Claude Code** | `feat/fluent-ui` | `src/**`, `src-tauri/src/ui_shell/**` | `packages/contracts/**`, `src-tauri/src/ipc/**` | Thiết kế UI/UX Fluent Windows 11 tinh tế, quản lý state phức tạp, biểu đồ thời gian thực, đa cửa sổ Tauri & đa ngôn ngữ VI/EN. |
| **Antigravity** | `feat/ext-installer` | `browser-extension/**`, `installer/**`, `.github/workflows/**`, `tests/e2e/**`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json` | Toàn bộ repo | Xây dựng & test trực tiếp WebExtension trên trình duyệt, đóng gói bộ cài Windows sạch chuẩn AV, thiết lập CI/CD & kiểm thử E2E. |

---

## 3. Đặc tả Thuật toán & Cơ chế Cốt lõi (Core Technical Mechanics)

### 3.1. Vòng đời Tác vụ Tải (Download State Machine)

```mermaid
stateDiagram-v2
    [*] --> Probing: Nhận URL từ UI / Extension / Clipboard
    Probing --> AwaitingConfirmation: Mở hộp thoại Add Download
    AwaitingConfirmation --> Queued: Chọn "Tải sau" (Thêm vào hàng đợi)
    AwaitingConfirmation --> Downloading: Chọn "Tải ngay"
    Queued --> Downloading: Đến lượt trong Queue / Scheduler kích hoạt
    Downloading --> Paused: Người dùng bấm Tạm dừng / Tắt máy
    Paused --> Downloading: Bấm Tiếp tục (Resume Range)
    Downloading --> ExpiredLink: HTTP 403 / 410 khi Resume
    ExpiredLink --> Downloading: Cập nhật URL mới (Refresh Link)
    Downloading --> Merging: Tải xong luồng Video+Audio / HLS segments
    Downloading --> Verifying: Tệp đơn có khai báo Checksum
    Merging --> Verifying: FFmpeg remux thành công
    Merging --> Completed: Không yêu cầu Checksum
    Verifying --> Completed: Hash khớp (Rename .vdmpart -> tên thật)
    Verifying --> Failed: Sai lệch mã băm SHA-256 / MD5
    Downloading --> Failed: Vượt quá số lần Retry tối đa
    Failed --> Downloading: Người dùng bấm Thử lại
    Completed --> [*]
```

### 3.2. Thuật toán Chia Luồng Động Chuẩn IDM (Dynamic File Segmentation — Dành cho `Codex`)
1. **Bước Probe thông minh:**
   - Gửi `GET` kèm header `Range: bytes=0-0` (không phụ thuộc hoàn toàn vào `HEAD` vì nhiều presigned URL của S3/Cloudflare R2 trả `403` với `HEAD` nhưng cho phép `GET`).
   - Kèm đầy đủ `User-Agent`, `Referer`, `Cookie`, `Authorization` từ trình duyệt chuyển xuống.
   - Đọc `Content-Range: bytes 0-0/<total_size>` (nếu status `206`) hoặc `Content-Length` (nếu status `200`), trích xuất tên tệp ưu tiên theo thứ tự: `Content-Disposition` (RFC 5987 UTF-8 `filename*=`) $\rightarrow$ đường dẫn URL đã decode $\rightarrow$ tên dự phòng kèm đuôi từ `Content-Type`.
2. **Ghi đĩa Zero-Copy không cần bước nối file (Direct Offset Disk Write):**
   - Tạo tệp tạm `<target_filename>.vdmpart` cùng thư mục đích.
   - Nếu biết `total_size`: Cấp phát trước kích thước bằng `file.set_len(total_size)` và sử dụng `std::os::windows::fs::FileExt::seek_write(&buf, current_offset)` trên Windows để nhiều worker Rust ghi song song trực tiếp vào đúng vị trí byte trên cùng 1 file handle mà **không tốn thời gian ghép file sau khi tải xong và không tốn gấp đôi dung lượng ổ cứng**.
3. **Chia luồng ban đầu & Cắt đôi động (Work-Stealing Split):**
   - Hằng số: `MIN_SPLIT_SIZE = 1_048_576` (1 MiB); `DEFAULT_CONNECTIONS = 8`; `MAX_CONNECTIONS = 32`.
   - Nếu `accept_ranges == true` và `total_size >= 2 * MIN_SPLIT_SIZE`: Chia đều `[0, total_size - 1]` thành $N$ đoạn `Segment { id, start_byte, current_byte: AtomicU64, end_byte: AtomicU64, state }`.
   - **Khi một worker hoàn tất (`current_byte > end_byte`):**
     - Tìm trong tất cả các worker đang `Active` đoạn $K$ có phần dư `rem = K.end_byte - K.current_byte` lớn nhất.
     - Nếu `rem >= 2 * MIN_SPLIT_SIZE`:
       - Tính điểm cắt `mid = K.current_byte + (rem / 2)`.
       - Cập nhật nguyên tử `K.end_byte.store(mid, Ordering::SeqCst)` (worker $K$ sẽ tự động ngắt đọc ngay khi `K.current_byte > mid`).
       - Tạo segment mới `[mid + 1, old_end]` trong SQLite và khởi chạy ngay kết nối HTTP `Range: bytes={mid+1}-{old_end}` mới!
4. **Chống nghẽn & Tự phục hồi (Adaptive Fallback & Persistence):**
   - Flush tiến độ `current_byte` của mọi segment vào SQLite mỗi `500ms` hoặc khi Tạm dừng/Đóng app.
   - Nếu gặp `HTTP 429` hoặc `503`: Giảm một nửa số kết nối tối đa của tác vụ đó (`max_conn = max(1, max_conn / 2)`), chờ Exponential Backoff (`1s, 2s, 4s, 8s, tối đa 30s` có cộng jitter ngẫu nhiên).
   - Bộ giới hạn tốc độ (**Token Bucket Rate Limiter**): Cấp phát quota byte mỗi `25ms` trên toàn cục (Global Limit) và từng tác vụ (Per-Task Limit).

### 3.3. Kiến trúc Cầu nối Trình duyệt `velocity-nmh.exe` (Dành cho `Codex` + `Antigravity`)
Chrome/Edge/Firefox giao tiếp Native Messaging bằng cách khởi chạy tiến trình con và đọc/ghi qua `stdin`/`stdout` (4-byte little-endian `u32` độ dài gói tin + chuỗi UTF-8 JSON).
- **Không** đăng ký trực tiếp file giao diện `VelocityDM.exe` làm Native Messaging Host (vì mỗi tab/browser profile sẽ gọi tiến trình riêng gây xung đột cửa sổ).
- **Giải pháp chuẩn:** Biên dịch binary phụ siêu nhẹ `velocity-nmh.exe` (`crates/velocity-nmh`, không phụ thuộc GUI, khởi động `< 10ms`):
  1. Trình duyệt bật `velocity-nmh.exe`.
  2. `velocity-nmh.exe` kết nối tới Windows Named Pipe cục bộ `\\.\pipe\velocitydm-ipc-v1` (chỉ cấp quyền ACL cho đúng Windows User SID hiện tại).
  3. Nếu Pipe chưa tồn tại (người dùng chưa mở app), `velocity-nmh.exe` tự khởi chạy `VelocityDM.exe --background` ở cùng thư mục, chờ tối đa `3s` cho Pipe sẵn sàng rồi chuyển tiếp trọn vẹn gói JSON qua Pipe và trả kết quả về `stdout` cho Extension.

### 3.4. Xử lý Video Mạng xã hội & Streaming (`yt-dlp` + `FFmpeg` + HLS/DASH)
1. **Phân tuyến URL tự động (`DownloadRouter`):**
   - URL khớp danh sách extractor xã hội (`youtube.com`, `youtu.be`, `tiktok.com`, `facebook.com`, `fb.watch`, `instagram.com`, `x.com`, `twitter.com`, `vimeo.com`, `bilibili.com`, `soundcloud.com`, `twitch.tv`...) hoặc được người dùng gửi từ nút *"Tải Video trang này"* $\rightarrow$ định tuyến sang **`YtDlpController`**.
   - URL có đuôi/MIME là `.m3u8` (`application/vnd.apple.mpegurl`) hoặc `.mpd` (`application/dash+xml`) do Extension bắt được $\rightarrow$ định tuyến sang **`StreamEngine`**.
   - Còn lại $\rightarrow$ định tuyến sang **`MultipartEngine`**.
2. **Truyền Cookie an toàn cho `yt-dlp`:**
   - Khi tải video riêng tư/giới hạn độ tuổi cần đăng nhập, `YtDlpController` chuyển mảng Cookie từ Extension sang định dạng Netscape tạm thời trong thư mục bảo mật thuộc `%LOCALAPPDATA%\VelocityDM\run\<uuid>.cookies` (quyền chỉ đọc cho current user), truyền `--cookies <path>` cho `yt-dlp`, và **xóa ngay tệp cookie tạm bằng zero-wipe ngay sau khi tiến trình `yt-dlp` khởi tạo xong hoặc kết thúc**.
3. **Cập nhật `yt-dlp` hợp chuẩn Antivirus:**
   - Truy vấn `https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest`.
   - Tải cả tệp `SHA2-256SUMS` và `yt-dlp.exe` về bộ nhớ đệm của ứng dụng.
   - Tính `SHA-256` của tệp vừa tải trong Rust; **chỉ khi khớp chính xác 100%** với dòng `yt-dlp.exe` trong `SHA2-256SUMS` mới đổi tên ghi đè vào thư mục `bin\yt-dlp.exe`. Nếu lệch hash, hủy bỏ ngay và báo lỗi bảo mật.

---

## 4. Hợp đồng Giao tiếp Cố định (Frozen Contracts — SSoT)

### 4.1. Lược đồ Cơ sở dữ liệu SQLite (`src-tauri/migrations/0001_init.sql`)

```sql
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
```

### 4.2. Hợp đồng TypeScript & Tauri IPC (`packages/contracts/ipc-types.ts`)

**Codex** (Rust `serde` với `#[serde(rename_all = "camelCase")]`) và **Claude Code** (React Frontend) bắt buộc khớp 100% các kiểu dữ liệu và tên lệnh sau:

```typescript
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
```

#### Danh mục Tauri Commands (`invoke`)
| Tên Command (Rust `#[tauri::command]`) | Tham số đầu vào | Kiểu trả về | Mô tả |
| :--- | :--- | :--- | :--- |
| `probe_url` | `{ req: ProbeRequest }` | `ProbeResult` | Kiểm tra link tệp trực tiếp, `.m3u8` hoặc gọi `yt-dlp -J`. |
| `create_download` | `{ input: CreateDownloadInput }` | `DownloadItemDto` | Tạo tác vụ tải mới ("Tải ngay" hoặc "Tải sau"). |
| `create_batch_downloads` | `{ inputs: CreateDownloadInput[] }` | `DownloadItemDto[]` | Tải hàng loạt (Wildcard / Playlist). |
| `pause_download` | `{ id: string }` | `void` | Tạm dừng và lưu byte-offset vào SQLite. |
| `resume_download` | `{ id: string }` | `void` | Tiếp tục tải từ byte-offset đã lưu. |
| `refresh_download_url` | `{ id: string, newUrl: string, headers?: Record<string,string> }` | `void` | Làm mới link đã hết hạn mà không mất dữ liệu cũ. |
| `delete_download` | `{ id: string, deleteFileOnDisk: boolean }` | `void` | Xóa tác vụ (kèm tùy chọn xóa tệp `.vdmpart`/tệp đích). |
| `set_global_speed_limit` | `{ bytesPerSec: number }` | `void` | `0` = Không giới hạn; `> 0` = Giới hạn băng thông toàn cục. |
| `control_queue` | `{ queueId: string, action: 'start' \| 'stop' }` | `void` | Bắt đầu hoặc dừng hàng đợi. |
| `update_queue_config` | `{ config: QueueConfigDto }` | `void` | Cập nhật số tệp đồng thời, lịch hẹn giờ & hành động tắt máy. |
| `open_completed_file` | `{ id: string, revealInExplorer: boolean }` | `void` | Mở tệp hoặc mở thư mục bôi đen tệp trong Windows Explorer. |
| `get_media_tools_status` | `{}` | `{ ytdlpVersion: string, ffmpegVersion: string }` | Kiểm tra phiên bản `yt-dlp` và `FFmpeg` đi kèm. |
| `update_ytdlp_verified` | `{}` | `{ oldVersion: string, newVersion: string }` | Cập nhật `yt-dlp.exe` từ GitHub chính thức có kiểm tra `SHA-256`. |
| `get_app_settings` / `save_app_settings` | `{ settings?: AppSettingsDto }` | `AppSettingsDto` | Ngôn ngữ (`vi`/`en`), Theme, Số luồng mặc định, Clipboard monitor, Khởi động cùng Windows. |

#### Danh mục Tauri Events (`emit` từ Rust $\rightarrow$ React `listen`)
- `download://tick` (mỗi `200ms` cho các tác vụ đang hoạt động): `DownloadItemDto[]`
- `download://state-changed`: `DownloadItemDto`
- `bridge://open-add-dialog`: `{ probeRequest: ProbeRequest }` (khi Extension hoặc Clipboard bắt được link mới, tự bật cửa sổ `AddDownloadWindow` lên tiền cảnh trong `< 250ms`)
- `media://ytdlp-update-progress`: `{ stage: 'fetching' | 'verifying_sha256' | 'completed' | 'error', percent: number, message: string }`

### 4.3. Giao thức Native Messaging (`Extension` $\leftrightarrow$ `velocity-nmh.exe`)
Tên Host đăng ký trên Windows Registry: **`org.velocitydm.nmh`**

```json
// Request từ Browser Extension -> velocity-nmh.exe
{
  "protocolVersion": 1,
  "requestId": "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b",
  "type": "INTERCEPT_DOWNLOAD" | "DOWNLOAD_MEDIA_STREAM" | "DOWNLOAD_SOCIAL_VIDEO" | "PING",
  "payload": {
    "url": "https://example.com/archive.zip",
    "pageUrl": "https://example.com/releases",
    "pageTitle": "Example Releases",
    "suggestedFileName": "archive.zip",
    "mimeType": "application/zip",
    "fileSize": 1073741824,
    "headers": {
      "User-Agent": "Mozilla/5.0 ...",
      "Referer": "https://example.com/releases"
    },
    "cookies": [
      { "name": "session_id", "value": "xyz", "domain": ".example.com", "path": "/" }
    ]
  }
}

// Response từ velocity-nmh.exe -> Browser Extension
{
  "requestId": "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b",
  "ok": true,
  "appVersion": "1.0.0",
  "accepted": true
}
```

`requestId` is required in the top-level envelope (UUID version 1–5, standard variant). The response echoes the exact original ID. The browser only cancels the matching download after `ok: true` and `accepted: true` for that ID from the desktop hand-off. Missing/mismatched IDs, timeout, disconnect and unsuccessful responses leave the browser download alone. No report or log should contain cookies or request headers.

---

## 5. Đặc tả Chi tiết Từng Phân hệ cho Các Agent

### 5.1. Nhiệm vụ của `Codex` (Core Engine, Media & Native Messaging)
1. **HTTP & TLS Client:** Cấu hình `reqwest::Client` hỗ trợ HTTP/1.1 & HTTP/2, connection pooling, timeout kết nối `15s`, read stall timeout `30s`, hỗ trợ redirect tối đa 10 chặng (giữ Cookie thích hợp).
2. **Phân loại thư mục tự động (`CategoryResolver`):**
   - `compressed`: `zip, rar, 7z, tar, gz, bz2, xz, zst` $\rightarrow$ `%USERPROFILE%\Downloads\Compressed`
   - `documents`: `pdf, doc, docx, xls, xlsx, ppt, pptx, txt, csv, epub` $\rightarrow$ `%USERPROFILE%\Downloads\Documents`
   - `music`: `mp3, flac, wav, aac, m4a, ogg, opus, wma` $\rightarrow$ `%USERPROFILE%\Downloads\Music`
   - `programs`: `exe, msi, msix, appx, iso, img, apk` $\rightarrow$ `%USERPROFILE%\Downloads\Programs`
   - `video`: `mp4, mkv, webm, avi, mov, flv, ts, m4v` $\rightarrow$ `%USERPROFILE%\Downloads\Video`
   - `general`: Các đuôi còn lại $\rightarrow$ `%USERPROFILE%\Downloads`
3. **Trùng tên tệp:** Tự động đánh số an toàn kiểu Windows (`file (1).zip`, `file (2).zip`) thay vì ghi đè mất file cũ của người dùng.
4. **Power Actions an toàn (Hẹn giờ tắt máy):** Khi hàng đợi bật `post_action = 'shutdown' | 'sleep' | 'hibernate'`, trước khi gọi Win32 API `SetSuspendState` / `ExitWindowsEx`, phải phát sự kiện đếm ngược `60 giây` lên UI để người dùng có nút *"Hủy tắt máy"* nếu đang ngồi làm việc.

### 5.2. Nhiệm vụ của `Claude Code` (Windows 11 Fluent UI & Multi-Window Shell)
1. **Kiến trúc 3 loại cửa sổ Tauri mượt như Native IDM:**
   - `main`: Cửa sổ Dashboard chính (Sidebar bộ lọc + Toolbar thao tác nhanh + Bảng danh sách ảo hóa hỗ trợ hàng nghìn dòng + Panel chi tiết bên dưới). Đóng cửa sổ `main` sẽ ẩn xuống **System Tray** (trừ khi bấm *Thoát hoàn toàn*).
   - `add-download` (`520x420`, Always-on-top khi vừa bật, căn giữa màn hình): Hiển thị tức thì khi bắt được link. Nếu là link MXH/HLS, hiển thị ảnh Thumbnail, tiêu đề video, thời lượng và dropdown chọn chất lượng (`4K`, `1080p`, `720p`, `MP3`...) + chọn phụ đề.
   - `progress-<id>` (Hoặc Drawer mở rộng): Biểu đồ tốc độ thời gian thực (60 giây gần nhất) + **Thanh hiển thị trực quan từng phân đoạn (IDM Segment Bar)** cho thấy rõ 8–32 luồng đang chạy và tự cắt đôi hỗ trợ nhau như thế nào.
2. **Thiết kế Chuẩn Windows 11:**
   - Hỗ trợ hiệu ứng nền `Mica` trên Windows 11 (fallback nền phẳng sạch đẹp trên Windows 10), tự đồng bộ Dark/Light mode, hỗ trợ phím tắt (`Ctrl+N` thêm link, `Delete` xóa mục, `Space` tạm dừng/tiếp tục).
   - Song ngữ hoàn chỉnh **Tiếng Việt** (mặc định khi locale Windows là `vi-VN`) và **Tiếng Anh**.

### 5.3. Nhiệm vụ của `Antigravity` (WebExtension MV3, Bộ cài đặt Sạch & CI/CD)
1. **Browser Extension (`browser-extension/` dùng `WXT`):**
   - **Download Interception:** Lắng nghe `chrome.downloads.onCreated` / `onDeterminingFilename`. Nếu chế độ bắt link đang bật, người dùng không giữ phím `Alt` (theo dõi qua content script `keydown`/`keyup`), và đuôi tệp khớp danh sách bắt link: gọi `chrome.downloads.cancel(id)` + `chrome.downloads.erase({ id })`, thu thập `chrome.cookies.getAll({ url })` và gửi `INTERCEPT_DOWNLOAD` qua `chrome.runtime.connectNative('org.velocitydm.nmh')`. Nếu `velocity-nmh` không phản hồi, **không được hủy tải của trình duyệt** (fail-open an toàn).
   - **Stream Sniffer:** Theo dõi `chrome.webRequest.onHeadersReceived` theo từng `tabId` để ghi nhận các luồng `.m3u8`, `.mpd`, `.mp4`, `.webm` (`> 1 MB`), lưu vào `chrome.storage.session` theo tab để hiển thị số lượng media bắt được trên badge icon và nút nổi.
   - **IDM Floating Video Panel (`video-overlay.content.ts`):**
     - Dùng `MutationObserver` + `ResizeObserver` phát hiện thẻ `<video>` có kích thước hiển thị `>= 240x140 px`.
     - Gắn nút nổi bên trong **Closed Shadow DOM** (để CSS của trang web không làm vỡ giao diện nút tải và trang web không phát hiện xung đột style).
     - Tuân thủ chính sách cửa hàng: Có biến cấu hình build `VITE_CWS_COMPLIANT=true` (ẩn nút nổi riêng trên `*.youtube.com` cho bản nộp Chrome Web Store) và `VITE_CWS_COMPLIANT=false` (bản đầy đủ phát hành trên GitHub Releases / Edge / Firefox).
2. **Đóng gói Bộ cài đặt Windows & Chống Antivirus False-Positive (`installer/` & `.github/workflows/`):**
   - Cấu hình `src-tauri/build.rs` với `tauri-build` nhúng đầy đủ Windows Resource (`ProductName = "VelocityDM"`, `FileDescription = "VelocityDM Open-Source Download Manager"`, `LegalCopyright = "MIT License"`, `requestedExecutionLevel = "asInvoker"`).
   - Custom NSIS/WiX hook tự động tạo tệp manifest JSON cho Chrome (`HKCU\Software\Google\Chrome\NativeMessagingHosts\org.velocitydm.nmh`), Edge (`HKCU\Software\Microsoft\Edge\NativeMessagingHosts\org.velocitydm.nmh`), Cốc Cốc (`HKCU\Software\CocCoc\Browser\NativeMessagingHosts\org.velocitydm.nmh`), Brave và Firefox (`HKCU\Software\Mozilla\NativeMessagingHosts\org.velocitydm.nmh`) trỏ chính xác tới `$INSTDIR\velocity-nmh.exe`; và xóa sạch khi Uninstall.
   - GitHub Actions workflow (`release-windows.yml`):
     - Build `x86_64-pc-windows-msvc` và `aarch64-pc-windows-msvc` với `lto = "thin"`, `strip = false` (giữ bảng symbol cơ bản/PE section chuẩn để tránh bị AV heuristic nghi ngờ binary bất thường), **0% UPX**.
     - Bước kiểm định tự động (`AV Hygiene Gate`): Script PowerShell kiểm tra chữ ký PE, xác nhận không có section `UPX0`/`UPX1`, xác nhận manifest là `asInvoker`, sinh `SHA256SUMS.txt` + GitHub Artifact Attestation và tích hợp bước ký số **SignPath.io**.

---

## 6. Quy trình Điều phối Từng Bước cho Hermes Agent (Execution Runbook)

**Hermes Agent** thực thi dự án theo 4 cổng kiểm soát (**Quality Gates**). Không chuyển sang Wave tiếp theo nếu Gate hiện tại chưa đạt `PASS`.

### Wave 0: Khởi tạo Khung dự án & Khóa Hợp đồng (Tuần tự)
- **Người thực hiện:** `Hermes Agent` (hoặc giao `Codex` dưới sự giám sát trực tiếp của Hermes).
- **Đầu ra bắt buộc:**
  1. Khởi tạo Git repo, `LICENSE` (MIT), `packages/contracts/ipc-types.ts`, `src-tauri/migrations/0001_init.sql`.
  2. Dựng bộ khung biên dịch thành công (`cargo check --workspace` và `pnpm typecheck` đều `PASS`) với các hàm stub trả lỗi `Unimplemented` đúng chữ ký hàm tại **Mục 4.2**.
  3. Tạo 3 nhánh git worktree độc lập:
     - `git worktree add ../velocity-wt-codex -b feat/core-engine`
     - `git worktree add ../velocity-wt-claude -b feat/fluent-ui`
     - `git worktree add ../velocity-wt-agy -b feat/ext-installer`
- **Gate 0 Check:** `cargo check --workspace` == `0` && `pnpm --filter contracts typecheck` == `0`.

### Wave 1: Phát triển Song song (3 Agents chạy đồng thời)

#### Prompt Điều phối gợi ý từ Hermes gửi cho `Codex`:
> *"Đọc kỹ `SPEC.md` (đặc biệt Mục 3 & Mục 4). Làm việc độc quyền trong worktree `feat/core-engine` trên các thư mục `crates/velocity-nmh/**` và `src-tauri/src/{ipc,db,engine,media,queue}/**`. Hiện thực hóa đầy đủ: (1) SQLite WAL persistence & crash recovery; (2) Multipart HTTP Engine với `FileExt::seek_write`, Dynamic Work-Stealing Split (`MIN_SPLIT_SIZE = 1 MiB`), Adaptive 429/503 Fallback, Token-Bucket Speed Limiter, Refresh Expired URL và SHA-256/MD5 verifier; (3) HLS/DASH Downloader + `YtDlpController` + `FFmpeg` merger + Trình cập nhật `yt-dlp` đối chiếu `SHA2-256SUMS`; (4) Queue Manager & Scheduler; (5) Binary `velocity-nmh.exe` kết nối Named Pipe `\\.\pipe\velocitydm-ipc-v1`. Viết đầy đủ unit & integration tests với local mock HTTP range server (hỗ trợ cả 206, 200, 429 và ngắt kết nối giữa chừng). Không sửa file thuộc `src/` hay `browser-extension/`."*

#### Prompt Điều phối gợi ý từ Hermes gửi cho `Claude Code`:
> *"Đọc kỹ `SPEC.md` (đặc biệt Mục 4.2 & Mục 5.2). Làm việc độc quyền trong worktree `feat/fluent-ui` trên `src/**` và `src-tauri/src/ui_shell/**`. Tuân thủ tuyệt đối các kiểu dữ liệu trong `packages/contracts/ipc-types.ts`. Hiện thực hóa giao diện chuẩn Windows 11 Fluent Design (Dark/Light mode, song ngữ Tiếng Việt & Tiếng Anh): (1) `MainDashboard` với bộ lọc danh mục, thanh công cụ chuẩn IDM, kéo-thả URL, quản lý Hàng đợi & Hẹn giờ, Cài đặt & Cập nhật `yt-dlp`; (2) `AddDownloadWindow` bật lên dưới 250ms cho cả tệp thường lẫn chọn độ phân giải/âm thanh/playlist từ `yt-dlp`; (3) `ProgressWindow` với biểu đồ tốc độ thời gian thực và thanh tiến trình trực quan từng luồng (Segment Visualizer); (4) Tích hợp System Tray, Clipboard Monitor và Toast Notification."*

#### Prompt Điều phối gợi ý từ Hermes gửi cho `Antigravity`:
> *"Đọc kỹ `SPEC.md` (đặc biệt Mục 4.3 & Mục 5.3). Làm việc độc quyền trong worktree `feat/ext-installer` trên `browser-extension/**`, `installer/**`, `.github/workflows/**`, `tests/e2e/**`, `src-tauri/build.rs` và `src-tauri/tauri.conf.json`. Hiện thực hóa: (1) WebExtension Manifest V3 bằng `WXT` cho Chrome, Edge, Cốc Cốc, Firefox gồm bắt sự kiện tải kèm Cookies/Referer (phím `Alt` để bỏ qua, fail-open khi app tắt), bắt luồng `.m3u8`/`.mpd` và nút nổi 'Tải Video này' trong Closed Shadow DOM trên trình phát video; (2) Cấu hình PE `VersionInfo` sạch (`asInvoker`, không UPX), NSIS/WiX hooks tự đăng ký/gỡ sạch Registry `NativeMessagingHosts` (`org.velocitydm.nmh`); (3) GitHub Actions build MSVC `x64`/`ARM64` kèm SignPath signing & script kiểm định AV Hygiene; (4) Bộ kịch bản E2E test."*

- **Gate 1 Check (Từng Worktree trước khi Merge):**
  - Worktree `Codex`: `cargo test --workspace` == `PASS` && `cargo clippy --workspace -- -D warnings` == `PASS`.
  - Worktree `Claude Code`: `pnpm typecheck` == `PASS` && `pnpm build` == `PASS`.
  - Worktree `Antigravity`: `pnpm --dir browser-extension build` (cả target Chromium & Firefox) == `PASS`.

### Wave 2: Hợp nhất, Kiểm thử Tích hợp E2E & Đóng gói Bộ cài Sạch
1. **Hermes Agent** merge lần lượt `feat/core-engine` $\rightarrow$ `feat/fluent-ui` $\rightarrow$ `feat/ext-installer` vào nhánh tích hợp `develop`.
2. Biên dịch bản Release đầy đủ: `pnpm tauri build --target x86_64-pc-windows-msvc`.
3. **Antigravity** chạy bộ kiểm thử E2E & Audit Bảo mật/Antivirus theo **Gate 2**:

| Mã Kiểm định | Nội dung Kiểm thử Nghiệm thu Tự động & Thực tế | Điều kiện `PASS` |
| :--- | :--- | :--- |
| **QA-01 (Dynamic Split & Resume)** | Tải tệp thử nghiệm `512 MB` qua 8 luồng, ngắt tiến trình ở `45%`, mở lại app và bấm Resume. | Tải tiếp từ `45%`, chia luồng động hoạt động, mã `SHA-256` tệp cuối khớp `100%` với tệp gốc. |
| **QA-02 (Browser Interception)** | Load Extension trên trình duyệt Chromium, nhấp tải tệp `.zip` yêu cầu Cookie phiên đăng nhập. | Hủy tải mặc định của trình duyệt, bật hộp thoại `AddDownloadWindow` trong `< 250ms` kèm đúng tên tệp & dung lượng. |
| **QA-03 (Video Panel & `yt-dlp`)** | Mở trang phát video HTML5 / HLS `.m3u8` và URL mạng xã hội; chọn `1080p MP4` và `MP3`. | Nút nổi hiển thị chuẩn xác trong Shadow DOM; `yt-dlp` + `FFmpeg` xuất tệp `.mp4` có đủ hình + tiếng không lệch lip-sync. |
| **QA-04 (AV & Installer Hygiene)** | Quét `VelocityDM.exe`, `velocity-nmh.exe` và bộ cài `Setup.exe`/`.msi` với Windows Defender bật Real-time + Cloud Protection. | `0` cảnh báo Malware; PE header có đủ `VersionInfo`; manifest là `asInvoker`; không chứa section `UPX`; gỡ cài đặt xóa sạch khóa `HKCU` Native Messaging. |
