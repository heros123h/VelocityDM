# VelocityDM v1.0.1

VelocityDM là trình quản lý tải xuống mã nguồn mở cho **Windows x64**, phát hành theo [MIT](LICENSE). Bản local v1.0.1 cập nhật wizard và định danh extension; `VelocityDM.exe` và `velocity-nmh.exe` giữ nguyên từ candidate-12, nên metadata của hai EXE vẫn là `1.0.0`.

## Tính năng

- Tải HTTP(S) nhiều luồng khi máy chủ hỗ trợ Range; tự chia đoạn đang tải, giới hạn tốc độ, quản lý hàng đợi và hiển thị tiến độ. Pause/Resume lưu checkpoint trong SQLite WAL.
- Tải nguồn media được phép qua yt-dlp/FFmpeg, gồm HLS không DRM; chọn MP4 hoặc MP3 theo định dạng nguồn hỗ trợ.
- Extension MV3 chuyển yêu cầu tải sang hộp thoại Add và hiển thị nút tải video trong Shadow DOM. Khi app không nhận được yêu cầu, trình duyệt tiếp tục tải theo cơ chế mặc định.

## Cài và sử dụng

1. Nhấp đúp `VelocityDM-1.0.1-x64-per-user-setup.exe` → **Next** → **I Agree** → chọn trình duyệt → **Next** → **Install**. Không cần PowerShell hay quyền quản trị. Bỏ chọn hết nếu chỉ muốn Desktop App.
2. **Chrome / Edge / Cốc Cốc / Brave:** trong trang quản lý extension, bật **Developer mode** → **Load unpacked**, chọn thư mục `%LOCALAPPDATA%\Programs\VelocityDM\extensions\chromium`. Nếu chọn thư mục cài khác thì dùng `extensions\chromium` bên dưới thư mục đó. ID của gói local: `lnngogndbhaenhkbeeklkkckdmniochd`.
3. **Firefox:** mở `about:debugging` → **This Firefox** → **Load Temporary Add-on**, chọn `extensions\firefox\manifest.json`. Gecko ID: `velocitydm@velocitydm.org`. Gói local chưa ký, không cài lâu dài trên Firefox thông thường và biến mất khi khởi động lại trình duyệt.
4. Mở popup VelocityDM và bật tính năng tiếp nhận download nếu muốn trình duyệt chuyển lượt tải sang app. Có thể dùng app độc lập bằng cách dán URL vào hộp thoại Add.

Setup đăng ký Native Messaging cho các trình duyệt đã chọn; **không tự cài extension vào profile**. Bản này đã nghiệm thu khi cài mới; nếu đang dùng v1.0 và muốn đổi danh sách trình duyệt, hãy gỡ bản cũ trước. Khi gỡ, nếu mục extension còn trong trình duyệt, hãy chọn **Remove** tại đó. Không tắt Defender hoặc SmartScreen để cài. Setup local chưa có chữ ký Authenticode, không phải bản phân phối trên Store.

## Kiến trúc và cấu trúc repo

```text
Extension MV3 → Native Messaging (org.velocitydm.nmh) → velocity-nmh.exe
                  → Named Pipe nội bộ → Rust/Tauri → Add dialog (React)
Rust/Tauri → HTTP Range / hàng đợi / SQLite WAL
           → yt-dlp + FFmpeg (media)
```

- `src/`, `src/ui/` — frontend React/TypeScript và giao diện Fluent.
- `src-tauri/` — Tauri IPC, downloader, media, queue và lưu trữ SQLite.
- `crates/velocity-nmh/` — native host và protocol Named Pipe.
- `packages/contracts/` — hợp đồng TypeScript; [SPEC.md](SPEC.md) là đặc tả hành vi.
- `browser-extension/` — WXT, popup, interceptor và video overlay.
- `installer/`, `installer/release-v1.0.1/` — nguồn NSIS và đầu vào đóng băng của bộ cài local.
- `tests/e2e/` — kiểm tra contract, PE/installer và bộ test chạy trên Windows thật.

<a id="phat-trien-va-build-tren-windows"></a>

## Phát triển và build trên Windows

Cần Git, Rust stable với target `x86_64-pc-windows-msvc`, Visual Studio Build Tools với **Desktop development with C++** và Windows SDK, WebView2 Runtime, Node.js tương thích Vite/WXT và **pnpm 10.34.10**. Dùng PowerShell tại repo root. `python.exe` và FFprobe phục vụ các ca QA tương ứng; NSIS **3.13** dùng cho đóng gói. Nếu `pnpm --version` không trả về `10.34.10`, sửa PATH hoặc dùng `npm.cmd exec --yes --package=pnpm@10.34.10 -- pnpm <args>` thay cho lệnh `pnpm` (cần tải package nếu chưa có cache).

> Public source snapshot: this repository includes the integrated source and the frozen 1.0.1 packaging inputs. A fresh build creates a new candidate; it does not certify byte-for-byte reproduction of the original local release.

```powershell
rustup target add x86_64-pc-windows-msvc
pnpm install --frozen-lockfile
pnpm --dir browser-extension install --ignore-workspace --frozen-lockfile
pnpm run typecheck
pnpm run build
cargo build --locked --release -p velocitydm -p velocity-nmh --features tauri/custom-protocol --target x86_64-pc-windows-msvc
pnpm --dir browser-extension build
pnpm --dir browser-extension build:firefox
```

- Dev desktop: `pnpm run tauri dev`. Rust build ở trên dùng frontend trong `dist/` và tạo hai EXE dưới `target\x86_64-pc-windows-msvc\release\` nếu không đặt `CARGO_TARGET_DIR`.
- WXT sinh `.output/chrome-mv3` và `.output/firefox-mv3` trong thư mục extension. Đây là build từ source, không phải bản đóng băng 1.0.1. Dùng [runbook](AGENTS.md#build-test-va-dong-goi-tren-windows-14) để nạp public key, chạy test và tạo Setup với NSIS; không ghép tùy ý manifest hoặc EXE từ các phiên bản khác nhau.

## Định hướng

Ưu tiên khóa snapshot nguồn có thể checkout độc lập, xử lý vòng đời handoff khi reload và kiểm thử nâng cấp cài đặt. Sau đó cân nhắc extension ký/phân phối chính thức, tự động hóa release và UX hàng đợi cho v1.1. Đây là kế hoạch, chưa phải cam kết tính năng. Xem [KNOWN_ISSUES.md](KNOWN_ISSUES.md), [PRD](prd_download_manager.md) và [AGENTS.md](AGENTS.md).
