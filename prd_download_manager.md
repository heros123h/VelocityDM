# Product Requirements Document (PRD): VelocityDM — Phần mềm Quản lý & Tăng tốc Tải xuống cho Windows

- **Tên dự án đề xuất:** **VelocityDM** (*Velocity Download Manager*)
- **Phiên bản tài liệu:** 1.2 (Final)
- **Nền tảng mục tiêu:** Windows 10, Windows 11 và các thế hệ Windows tương lai (hỗ trợ gốc cả `x64` và `ARM64`)
- **Mô hình phát hành & Giấy phép:** Mã nguồn mở & Miễn phí 100% (**MIT License**)
- **Mục tiêu phát hành (v1.0):** Sản phẩm hoàn chỉnh, cài đặt và **sử dụng được ngay** hàng ngày với đầy đủ trải nghiệm cốt lõi tương đương **Internet Download Manager (IDM)**.

---

## 1. Tổng quan Sản phẩm (Product Overview)

### 1.1. Tầm nhìn & Giá trị cốt lõi
**VelocityDM** là phần mềm quản lý và tăng tốc tải xuống mã nguồn mở dành riêng cho hệ sinh thái **Windows**, được thiết kế để thay thế trực tiếp **IDM** ngay từ phiên bản **v1.0** với 4 trụ cột chính:
1. **Dùng được ngay & Đầy đủ tính năng như IDM:** Cài đặt một lần là có sẵn ứng dụng Desktop chạy dưới System Tray, tự động tích hợp trình duyệt, bắt link tải tệp đa luồng, hiển thị nút nổi tải video trên web, quản lý hàng đợi và hẹn giờ tải.
2. **Tải Video/Media vượt trội hơn IDM gốc:** Vừa bắt luồng trực tiếp (`.mp4`, HLS `.m3u8`, DASH `.mpd`) như IDM, vừa tích hợp sẵn nhân **`yt-dlp` + `FFmpeg`** để tải video/audio/phụ đề lên tới 4K/8K từ YouTube, TikTok, Facebook, Instagram, X và hơn 1.000 nền tảng khác.
3. **Cài đặt hợp lệ, Sạch 100% trước Antivirus:** Kiến trúc không can thiệp trái phép vào hệ điều hành (*Zero-Hook / No DLL Injection*), biên dịch chuẩn Microsoft MSVC không nén thực thi, kèm quy trình ký chữ ký số hợp lệ để Windows Defender SmartScreen và các trình Antivirus tin cậy tuyệt đối.
4. **Mã nguồn mở MIT & Tương thích Windows dài hạn:** Minh bạch hoàn toàn, không quảng cáo, không theo dõi người dùng, tối ưu cho Windows 10, Windows 11 và các bản Windows tương lai.

### 1.2. Chân dung Người dùng (Target Personas)
- **Người dùng Windows hàng ngày:** Cần một phần mềm thay thế IDM miễn phí, hợp pháp (không phải dùng bản crack/patch đầy rủi ro virus), cài xong là tự bắt link tải file và tải video YouTube/TikTok/Facebook chỉ với 1 cú nhấp chuột.
- **Power Users / Developers / Content Creators:** Thường xuyên tải file lớn hàng chục GB (ISO, game, dataset, model AI, source video), cần tốc độ kịch băng thông, Resume ổn định khi rớt mạng, tải hàng loạt (Batch), giới hạn băng thông và đối chiếu mã băm `SHA-256`/`MD5`.

---

## 2. Kiến trúc Hệ thống & Quyết định Công nghệ

### 2.1. Tech Stack Chính thức (Tối ưu cho Windows 10, 11 & Tương lai)

| Thành phần | Công nghệ lựa chọn | Lý do lựa chọn (Hiệu năng, Tương thích & An toàn AV) |
| :--- | :--- | :--- |
| **Core Engine & Backend** | **Rust** (`tokio`, `reqwest`, `MSVC Toolchain`) | Hiệu năng tương đương C/C++ của IDM, an toàn bộ nhớ, xử lý 32 luồng tải song song không tốn CPU/RAM. Biên dịch gốc ra `x86_64` (Intel/AMD) và `aarch64` (Windows on ARM thế hệ mới). |
| **Desktop Framework** | **Tauri v2** + **Microsoft Edge WebView2** | Tận dụng nhân `WebView2` được Microsoft tích hợp sẵn và bảo trì trọn đời trên Windows 10, Windows 11 và các bản Windows tương lai. Dung lượng bộ cài siêu gọn, RAM chạy ngầm `< 35 MB`. |
| **Giao diện (Frontend)** | **React + TypeScript + Tailwind CSS** | Giao diện chuẩn **Windows 11 Fluent Design** (hỗ trợ hiệu ứng Mica, Dark/Light mode tự động theo Windows), trực quan và quen thuộc với người dùng IDM. |
| **Media & Social Engine** | **`yt-dlp`** + **`FFmpeg`** (Sidecar chính thức) | Tải và ghép luồng Video + Audio chất lượng cao từ YouTube, TikTok, Facebook... và hợp nhất các phân đoạn streaming `.m3u8` / `.mpd` thành `.mp4`/`.mkv`/`.mp3`. |
| **Lưu trữ trạng thái** | **SQLite** (`WAL mode`) | Lưu bền vững byte-offset của từng luồng tải theo thời gian thực; đảm bảo không hỏng file tải dở ngay cả khi mất điện đột ngột. |
| **Browser Extension** | **TypeScript + Manifest V3** (`WXT Framework`) | Tương thích Chrome, Microsoft Edge, Cốc Cốc, Brave, Opera và Firefox từ một mã nguồn duy nhất. |
| **Bộ cài đặt Windows** | **WiX Toolset (`.msi`)** / **NSIS (`Setup.exe`)** & **MSIX** | Trình cài đặt chuẩn Microsoft, tự động đăng ký Native Messaging cho trình duyệt, hỗ trợ cập nhật và gỡ cài đặt sạch sẽ. |

### 2.2. Sơ đồ Kiến trúc Tổng thể

```mermaid
flowchart LR
    subgraph Browser["Trình duyệt (Chrome / Edge / Cốc Cốc / Firefox)"]
        Ext["VelocityDM Extension (Manifest V3)"]
        Panel["Floating Video Panel (Nút tải nổi kiểu IDM)"]
        Ext --> Panel
    end

    subgraph App["Ứng dụng VelocityDM trên Windows (Tauri v2 + Rust)"]
        NMH["Native Messaging Host (IPC Chuẩn)"]
        GUI["Giao diện Fluent UI & System Tray"]
        Router["Bộ điều phối Tác vụ (Download Router)"]
        MultiDL["Core Multi-part Engine (Dynamic Split)"]
        StreamDL["HLS (.m3u8) / DASH (.mpd) Engine"]
        YTDLP["yt-dlp Sidecar Controller"]
        FFMPEG["FFmpeg Stream Merger"]
        DB[("SQLite State DB")]
    end

    FileSrv["HTTP / HTTPS File Server"]
    SocialSrv["YouTube / TikTok / Facebook / 1000+ Sites"]

    Ext <-->|"JSON qua StdIO (URL, Cookies, Referer, UA)"| NMH
    NMH <--> Router
    GUI <--> Router
    Router -->|"Tệp trực tiếp (.zip, .exe, .iso, .pdf...)"| MultiDL
    Router -->|"Luồng Streaming (.m3u8 / .mpd)"| StreamDL
    Router -->|"Link Mạng xã hội"| YTDLP
    MultiDL <--> DB
    StreamDL <--> DB
    MultiDL <-->|"HTTP Range Requests (1-32 luồng)"| FileSrv
    StreamDL <--> FileSrv
    YTDLP <--> SocialSrv
    StreamDL --> FFMPEG
    YTDLP --> FFMPEG
```

### 2.3. Luồng Hoạt động Thực tế (End-to-End User Flow)

```mermaid
sequenceDiagram
    actor User as Người dùng
    participant Browser as Trình duyệt + Extension
    participant App as VelocityDM (Windows App)
    participant Server as Máy chủ Tệp / Mạng xã hội

    alt Tải tệp trực tiếp (Giống IDM)
        User->>Browser: Nhấp vào link tải (.zip, .exe, .iso...)
        Browser->>Browser: Chặn tải mặc định, trích xuất Cookies & Referer
        Browser->>App: Gửi thông tin qua Native Messaging
        App->>Server: Gửi HEAD / Range probe lấy tên tệp, dung lượng & khả năng Resume
        App->>User: Bật hộp thoại "Bắt đầu tải" (< 250ms)
        User->>App: Chọn "Tải ngay" (hoặc "Tải sau")
        App->>Server: Mở 8-32 kết nối song song & chia luồng động (Dynamic Split)
        App->>User: Thông báo hoàn tất & mở tệp/thư mục
    else Tải Video trên Web / YouTube / TikTok / Facebook
        User->>Browser: Phát video trên trang web
        Browser->>User: Hiển thị nút nổi "Tải Video này với VelocityDM"
        User->>Browser: Nhấp nút nổi tải Video
        Browser->>App: Truyền URL trang/luồng media + Cookies phiên đăng nhập
        App->>Server: Phân tích danh sách chất lượng (qua Stream Sniffer hoặc yt-dlp)
        App->>User: Hiển thị lựa chọn (4K, 1080p, 720p, MP3, Phụ đề)
        User->>App: Chọn chất lượng & bấm "Tải ngay"
        App->>Server: Tải đa luồng Video + Audio và ghép tự động bằng FFmpeg
        App->>User: Xuất tệp .mp4 / .mp3 hoàn chỉnh vào thư mục Downloads\Video
    end
```

---

## 3. Yêu cầu Chức năng Chi tiết (Phạm vi Sản phẩm Dùng ngay v1.0)

Để sản phẩm **dùng được ngay thay thế IDM**, toàn bộ các nhóm tính năng cốt lõi dưới đây đều thuộc phạm vi **Bắt buộc cho bản phát hành v1.0 (`Core v1.0`)**, chỉ tách một số tiện ích phụ sang bản cập nhật **v1.1 (`Enhancement`)**.

### 3.1. Lõi Tải Đa Luồng & Tăng Tốc (Core Download Engine)

| Mã | Tính năng | Mô tả yêu cầu kỹ thuật | Phạm vi |
| :--- | :--- | :--- | :---: |
| **DL-01** | **Dynamic File Segmentation (Chia luồng động chuẩn IDM)** | Chia tệp thành nhiều phân đoạn tải song song qua `Range: bytes=start-end` (mặc định 8 luồng, tùy chỉnh 1–32 luồng). Khi một luồng tải xong sớm, tự động cắt đôi phần còn lại của luồng đang còn nhiều dữ liệu nhất để tiếp sức mà không cần dừng kết nối đang chạy. Ghi trực tiếp theo byte-offset xuống đĩa (không tốn gấp đôi dung lượng ổ cứng khi ghép file). | **v1.0** |
| **DL-02** | **Pause, Resume & Khôi phục sau sự cố** | Tạm dừng và tải tiếp bất kỳ lúc nào (nếu server hỗ trợ `Accept-Ranges` / `206 Partial Content`). Tự động lưu trạng thái tiến trình vào SQLite để tải tiếp ngay cả khi tắt máy hoặc rớt mạng. | **v1.0** |
| **DL-03** | **Refresh Expired Link (Làm mới link hết hạn)** | Với các dịch vụ lưu trữ dùng link tạm thời (presigned URL hết hạn sau vài giờ), cho phép cập nhật lại link tải mới (hoặc bắt lại từ trình duyệt) để tải tiếp phần còn dở thay vì tải lại từ `0%`. | **v1.0** |
| **DL-04** | **Adaptive Rate-Limit & Auto-Retry** | Tự động giảm số luồng nếu server giới hạn kết nối (`429 Too Many Requests` / `503`) và tự động thử lại theo chu kỳ thông minh (Exponential Backoff) khi mạng chập chờn. | **v1.0** |
| **DL-05** | **Speed Limiter (Giới hạn tốc độ)** | Chế độ giới hạn băng thông toàn cục hoặc theo từng tệp (ví dụ giới hạn `5 MB/s`) bật/tắt nhanh ngay trên thanh công cụ. | **v1.0** |
| **DL-06** | **Kiểm tra tính toàn vẹn Checksum** | Hỗ trợ đối chiếu tự động mã băm `SHA-256` / `MD5` sau khi tải xong để đảm bảo tệp không bị lỗi bit. | **v1.0** |

### 3.2. Tích hợp Trình duyệt & Tải Video Toàn diện (IDM Panel + `yt-dlp`)

| Mã | Tính năng | Mô tả yêu cầu kỹ thuật | Phạm vi |
| :--- | :--- | :--- | :---: |
| **BR-01** | **Tự động bắt sự kiện tải trên trình duyệt** | Tự động bắt link khi người dùng nhấp tải các định dạng cấu hình sẵn (`.zip`, `.rar`, `.7z`, `.exe`, `.msi`, `.iso`, `.mp4`, `.mkv`, `.mp3`, `.pdf`, `.apk`, `.docx`...). Truyền đầy đủ `Cookies`, `Referer`, `User-Agent`, `Authorization` sang VelocityDM để không bị lỗi `403 Forbidden`. | **v1.0** |
| **BR-02** | **Phím tắt bỏ qua & Bật/Tắt nhanh** | Cho phép giữ phím `Alt` khi click để trình duyệt tải mặc định (không dùng VelocityDM), hoặc bật/tắt nhanh chế độ bắt link trên popup của Extension. | **v1.0** |
| **BR-03** | **Nút nổi "Tải Video này" (IDM Floating Bar)** | Hiển thị thanh nút nổi gọn đẹp ở góc trên trình phát video trên mọi trang web. Người dùng có thể kéo vị trí, ẩn tạm trên trang hiện tại, hoặc bấm để chọn độ phân giải/dung lượng tải về. | **v1.0** |
| **BR-04** | **Tải Video/Audio Mạng xã hội qua `yt-dlp` + `FFmpeg`** | Hỗ trợ tải trực tiếp từ YouTube, TikTok, Facebook, Instagram, X (Twitter), Vimeo, Bilibili, SoundCloud... Cho phép chọn chất lượng (`4K`, `2K`, `1080p60`, `720p`, `480p`), chế độ **Chỉ tải âm thanh (`MP3` / `M4A`)**, tải kèm phụ đề (`.srt`) và ảnh thu nhỏ. | **v1.0** |
| **BR-05** | **Tải luồng HLS (`.m3u8`) & DASH (`.mpd`)** | Tự động phát hiện manifest `.m3u8` / `.mpd` trên các trang web phát video chung (ngoài danh sách của `yt-dlp`), tải đa luồng các phân đoạn `.ts`/`.m4s` (hỗ trợ giải mã `AES-128` tiêu chuẩn trong playlist công khai) và ghép thành `.mp4` qua `FFmpeg`. | **v1.0** |
| **BR-06** | **Menu chuột phải & Theo dõi Clipboard** | Tích hợp menu chuột phải trên trình duyệt (*"Tải xuống bằng VelocityDM"*, *"Tải tất cả liên kết đã bôi đen"*) và tính năng tự động bắt link tải khi người dùng Copy URL vào Clipboard Windows. | **v1.0** |
| **BR-07** | **Tải Playlist & Batch Wildcard** | Khi dán link Playlist (ví dụ YouTube Playlist) hoặc chuỗi URL theo mẫu (`https://site.com/tap_[01-24].mp4`), hiển thị danh sách để tick chọn các mục cần đưa vào hàng đợi. | **v1.0** |
| **BR-08** | **Site Grabber (Quét tệp toàn trang)** | Trình thu thập tự động toàn bộ ảnh, tài liệu PDF hoặc tệp âm thanh từ một URL trang web theo bộ lọc. | **v1.1** |

> [!WARNING]
> **Giới hạn pháp lý & Chính sách Cửa hàng Tiện ích:** Phần mềm tuyệt đối **không** giải mã hay vượt rào các luồng có bản quyền DRM (Widevine, PlayReady, FairPlay như Netflix, Disney+, Spotify). Đối với bản Extension phát hành trên *Chrome Web Store* (nơi Google cấm tiện ích tải trực tiếp YouTube), Extension sẽ ẩn nút nổi riêng trên tên miền `youtube.com` để không bị gỡ khỏi chợ, trong khi người dùng vẫn tải YouTube bình thường bằng cách Copy link (Clipboard Monitor) hoặc cài bản Extension đầy đủ từ GitHub Releases / Edge / Firefox.

### 3.3. Quản lý Hàng đợi, Lập lịch & Giao diện Người dùng (UI/UX)

| Mã | Tính năng | Mô tả yêu cầu kỹ thuật | Phạm vi |
| :--- | :--- | :--- | :---: |
| **UI-01** | **Giao diện Chính (Main Dashboard chuẩn IDM hiện đại)** | Thanh danh mục bên trái (*Tất cả, Đang tải, Tạm dừng, Hoàn tất, Hàng đợi* + nhóm thư mục *Video, Âm nhạc, File nén, Phần mềm, Tài liệu*). Bảng danh sách hỗ trợ tìm kiếm tức thì, sắp xếp, kéo-thả URL vào cửa sổ để tải. | **v1.0** |
| **UI-02** | **Tự động phân loại thư mục lưu** | Tự nhận diện loại tệp để gán sẵn thư mục đích (`Downloads\Video`, `Downloads\Programs`, `Downloads\Compressed`...), nhớ thư mục lưu gần nhất theo từng loại tệp. | **v1.0** |
| **UI-03** | **Hộp thoại Xác nhận Tải (Add Download Dialog)** | Bật lên ngay khi bắt được link: Hiển thị tên tệp (cho phép sửa tên), dung lượng thật, trạng thái *Hỗ trợ tải lại (Resume: Có/Không)*, hoặc bộ chọn độ phân giải + ảnh thumbnail nếu là video MXH; kèm 2 nút **"Tải ngay"** và **"Thêm vào hàng đợi"**. | **v1.0** |
| **UI-04** | **Cửa sổ Tiến trình Chi tiết (Progress Window)** | Hiển thị tốc độ thời gian thực (`MB/s`), thời gian ước tính (`ETA`), biểu đồ tốc độ và **thanh tiến trình chi tiết của từng luồng kết nối** giống hệt trải nghiệm trực quan trên IDM. | **v1.0** |
| **UI-05** | **Quản lý Hàng đợi (Queues) & Hẹn giờ (Scheduler)** | Giới hạn số tệp tải đồng thời (ví dụ tối đa 3 tệp cùng lúc, tệp thứ 4 tự chờ). Hỗ trợ hẹn giờ tự động bắt đầu/dừng hàng đợi và tùy chọn **Tắt máy / Sleep** sau khi tải xong toàn bộ. | **v1.0** |
| **UI-06** | **System Tray, Khởi động cùng Windows & Toast Notification** | Chạy ngầm gọn nhẹ ở khay hệ thống Windows, menu chuột phải ở Tray (*Thêm URL, Tạm dừng tất cả, Giới hạn tốc độ, Thoát*), thông báo gốc của Windows khi tải xong. | **v1.0** |
| **UI-07** | **Cập nhật 1-Click cho nhân `yt-dlp`** | Nút kiểm tra và cập nhật nhanh bản `yt-dlp` chính thức mới nhất ngay trong phần *Cài đặt* (có đối chiếu `SHA-256`) để luôn tương thích khi YouTube/TikTok đổi thuật toán. | **v1.0** |
| **UI-08** | **Đa ngôn ngữ (Tiếng Việt & Tiếng Anh)** | Giao diện hỗ trợ đầy đủ Tiếng Việt tự nhiên và Tiếng Anh ngay từ bản đầu tiên. | **v1.0** |

---

## 4. Chiến lược Cài đặt Hợp lệ & Phòng chống Antivirus Nhận nhầm (AV Trust & Clean Installer)

Để người dùng tải bộ cài về máy Windows 10/11 có thể **cài đặt hợp lệ, mượt mà và không bị Windows Defender hay các phần mềm Antivirus (Kaspersky, Bitdefender, Norton, Malwarebytes...) báo nhầm là Malware/Trojan**, dự án áp dụng quy chuẩn kỹ thuật 5 lớp:

```mermaid
flowchart TD
    Src["Mã nguồn mở MIT công khai trên GitHub"] --> Build["GitHub Actions Build (MSVC Chuẩn, Cấm nén UPX)"]
    Build --> Sign["Ký chữ ký số Authenticode (SignPath.io OSS / Azure Trusted Signing)"]
    Sign --> Installer["Đóng gói Bộ cài chuẩn Windows (.msi / NSIS / MSIX)"]
    Installer --> Ch1["Microsoft Store (Chứng chỉ gốc Microsoft, 0 cảnh báo SmartScreen)"]
    Installer --> Ch2["WinGet (winget install VelocityDM)"]
    Installer --> Ch3["GitHub Releases + SHA256 Artifact Attestations"]
```

### 4.1. Kiến trúc "Zero-Hook" (Loại bỏ triệt để hành vi nhạy cảm)
- **Tuyệt đối không dùng DLL Injection hay Network Filter Driver:** Khác với cơ chế can thiệp sâu vào tiến trình trình duyệt hoặc Winsock LSP của các trình tải kiểu cũ (rất dễ bị trình diệt virus gắn cờ hành vi *Process Hollowing / Hooking*), VelocityDM chỉ giao tiếp qua cổng **Native Messaging API** chuẩn của trình duyệt.
- **Không chiếm quyền Quản trị (No UAC Prompt khi sử dụng):** Ứng dụng chạy với quyền người dùng tiêu chuẩn (`requestedExecutionLevel="asInvoker"`). Bộ cài hỗ trợ chế độ *Per-User Install* vào `%LOCALAPPDATA%\Programs\VelocityDM` và ghi khóa Native Messaging vào `HKCU\Software\...`, hoàn toàn hợp chuẩn bảo mật của Microsoft.

### 4.2. Quy chuẩn Biên dịch Sạch (Clean PE Binary Hygiene)
- **Biên dịch bằng Microsoft MSVC Toolchain gốc:** Tạo cấu trúc tệp thực thi PE (`.exe`) chuẩn xác của Windows, kèm đầy đủ thông tin `VersionInfo` (`ProductName: VelocityDM`, `FileVersion`, `Publisher`, `Copyright: MIT License`, `OriginalFilename`).
- **Nghiêm cấm nén hoặc làm rối mã thực thi (No UPX / No Obfuscation):** Không sử dụng `UPX` hay bất kỳ công cụ đóng gói thực thi nào trên cả `VelocityDM.exe`, `yt-dlp.exe` và `ffmpeg.exe` (nguyên nhân hàng đầu gây cảnh báo nhầm `Win32/Wacatac` hoặc `Heur.Packed`).

### 4.3. Quản lý Sidecar `yt-dlp` và `FFmpeg` Minh bạch (Chống cờ "Trojan Downloader")
- Không bao giờ tải ngầm tệp `.exe` không rõ nguồn gốc vào `%TEMP%` rồi tự khởi chạy ẩn.
- Bản phát hành chính thức của `yt-dlp.exe` và `ffmpeg.exe` được đóng gói sẵn, cố định trong thư mục `bin\` của bộ cài đặt đã được ký số.
- Tính năng cập nhật `yt-dlp` chỉ chạy khi có thao tác xác nhận của người dùng, tải qua HTTPS trực tiếp từ kho phát hành chính thức `github.com/yt-dlp/yt-dlp` và **bắt buộc xác thực chữ ký băm `SHA2-256SUMS`** khớp 100% trước khi áp dụng.

### 4.4. Chứng chỉ Chữ ký số (Code Signing) Hợp lệ
Để loại bỏ màn hình cảnh báo *"Windows protected your PC"* của Microsoft Defender SmartScreen:
1. **SignPath Foundation (Miễn phí cho dự án Open Source MIT):** Tích hợp pipeline GitHub Actions với **SignPath.io** để tự động ký số **Authenticode SHA-256 + RFC3161 Timestamp** cho mọi tệp `.exe` và bộ cài `.msi`/`Setup.exe` xuất ra từ mã nguồn công khai.
2. **Đóng gói MSIX trên Microsoft Store & WinGet:** Phát hành song song gói `MSIX` lên Microsoft Store (được Microsoft ký trực tiếp bằng chứng chỉ tin cậy gốc của hệ điều hành Windows) và đăng ký lên kho chính thức `microsoft/winget-pkgs`.

### 4.5. Chuẩn Cài đặt, Gỡ cài đặt & Đăng ký Whitelist Chủ động
- Bộ cài đăng ký đầy đủ vào `Settings > Apps > Installed apps` của Windows; khi gỡ cài đặt sẽ dọn sạch khóa Registry `NativeMessagingHosts`, lối tắt Start Menu/Desktop và đóng tiến trình System Tray an toàn.
- Trước mỗi bản phát hành, pipeline tự động kiểm tra trên **VirusTotal** và thực hiện quy trình gửi mẫu xác nhận phần mềm sạch (*Developer False-Positive Submission*) lên cổng **Microsoft Security Intelligence**.

---

## 5. Yêu cầu Phi chức năng (Non-Functional Requirements)

- **Khả năng tương thích Windows:**
  - Tương thích hoàn toàn với **Windows 10 (1903+)**, **Windows 11 (mọi phiên bản)** và các bản Windows tương lai trên cả hai kiến trúc **`x64`** và **`ARM64`**.
  - Tự động nhận diện tỷ lệ phóng đại màn hình (High-DPI Scaling 100% – 300%) và giao diện Sáng/Tối của hệ điều hành.
- **Chỉ số Hiệu năng (Performance Targets):**
  - Thời gian phản hồi mở hộp thoại bắt link từ trình duyệt: `< 250ms`.
  - Mức tiêu thụ RAM khi thu nhỏ dưới System Tray: `< 35 MB`; CPU khi không tải: `0%`.
  - Khả năng tận dụng băng thông: Đạt `95% – 100%` tốc độ đường truyền tối đa của nhà mạng (hỗ trợ mượt đường truyền Gigabit `1 Gbps+` và tệp đơn lẻ `> 100 GB`).
- **Bảo mật & Quyền riêng tư:**
  - Mọi `Cookies` và `Authorization` nhận từ trình duyệt chỉ dùng trong bộ nhớ cho phiên tải đó và được xóa ngay sau khi tệp hoàn tất.
  - Chỉ chấp nhận kết nối Native Messaging từ đúng `Extension ID` chính thức của VelocityDM (ngăn trang web độc hại gọi trái phép ứng dụng cục bộ).
  - Không thu thập bất kỳ dữ liệu cá nhân hay lịch sử tải nào của người dùng.

---

## 6. Kế hoạch Triển khai đến Bản v1.0 Dùng Ngay & Tiêu chí Nghiệm thu

### 6.1. Các Chặng Xây dựng Bản v1.0 (Milestones)
1. **Chặng 1 — Core Download Engine & Persistence:** Hoàn thiện bộ tải đa luồng Dynamic Segmentation bằng Rust, Pause/Resume, Refresh Link, Speed Limiter, Checksum và lưu trữ SQLite.
2. **Chặng 2 — Media & Social Engine (`yt-dlp` + `FFmpeg` + HLS/DASH):** Hoàn thiện bộ phân tích và tải video mạng xã hội, tải playlist, ghép luồng HLS/DASH và trình cập nhật `yt-dlp` có kiểm chứng `SHA-256`.
3. **Chặng 3 — Giao diện Desktop Windows 11 & Hàng đợi/Hẹn giờ:** Hoàn thiện Dashboard, Add Download Dialog, cửa sổ tiến trình chi tiết từng luồng, Queue Manager, Scheduler, Clipboard Monitor và System Tray.
4. **Chặng 4 — Browser Extension & Native Messaging:** Hoàn thiện tiện ích Chrome/Edge/Cốc Cốc/Firefox với tính năng tự bắt link tải kèm Cookie và nút nổi *"Tải Video này"* trên trình phát web.
5. **Chặng 5 — Đóng gói Bộ cài Chuẩn Windows, Ký số & Kiểm định AV:** Tạo bộ cài `.msi` / `Setup.exe`, tích hợp CI/CD GitHub Actions + Code Signing, kiểm thử thực tế trên Windows 10 & Windows 11 với Windows Defender bật tối đa.

### 6.2. Tiêu chí Nghiệm thu Sản phẩm v1.0 (Acceptance Criteria)
- [ ] Cài đặt tệp `VelocityDM-Setup.exe` / `.msi` trên máy Windows 10 và Windows 11 bật sẵn Windows Defender + SmartScreen mà không phát sinh cảnh báo mã độc, xuất hiện đầy đủ trong *Installed Apps* và *System Tray*.
- [ ] Nhấp tải một tệp `.iso` / `.zip` (`> 1 GB`) trên Chrome/Edge (kể cả trang yêu cầu đăng nhập Cookie): VelocityDM tự chặn tải mặc định, bật hộp thoại xác nhận trong `< 250ms`, chia 8–16 luồng động đạt tốc độ tối đa, hỗ trợ Pause -> Tắt app -> Mở lại -> Resume thành công 100% không lỗi mã băm `SHA-256`.
- [ ] Mở video trên YouTube, TikTok, Facebook và trang web phát luồng `.m3u8`: Xuất hiện nút nổi *"Tải Video này"*, chọn được độ phân giải `1080p`/`4K` hoặc `MP3`, tải và ghép bằng `FFmpeg` ra tệp phát mượt mà cả hình lẫn tiếng.
- [ ] Chạy ổn định Hàng đợi (tải tối đa $N$ tệp cùng lúc), Giới hạn tốc độ chính xác theo ngưỡng đặt trước, và Gỡ cài đặt (Uninstall) sạch sẽ không để lại khóa Registry rác.
