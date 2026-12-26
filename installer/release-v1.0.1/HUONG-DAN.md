# VelocityDM 1.0.1 — cài đặt Windows x64

1. Nhấp đúp `VelocityDM-1.0.1-x64-per-user-setup.exe`. Chọn Next, I Agree, các trình duyệt cần tích hợp, Next và Install. Bỏ chọn cả 5 mục nếu chỉ muốn dùng ứng dụng. Không cần PowerShell hoặc quyền quản trị.
2. Chromium (Chrome / Edge / Cốc Cốc / Brave): mở trang quản lý extension, bật Developer mode, chọn Load unpacked và chọn `%LOCALAPPDATA%\Programs\VelocityDM\extensions\chromium`. Không chọn file ZIP trong hộp thoại Load unpacked. Nếu đổi thư mục cài đặt trong wizard, dùng `extensions\chromium` dưới thư mục đó.
3. ID Chromium: `lnngogndbhaenhkbeeklkkckdmniochd`. Firefox: `velocitydm@velocitydm.org`. Trong Firefox bản local chưa ký, mở `about:debugging` → This Firefox → Load Temporary Add-on, chọn `extensions\firefox\manifest.json`. Firefox sẽ gỡ extension tạm khi khởi động lại; cài lâu dài cần gói được Mozilla ký. Setup không tự bật Developer mode hoặc tự cài extension vào profile.
4. Nếu từng cài bản v1.0 và muốn đổi bộ trình duyệt đã tích hợp, gỡ bản cũ trước rồi chạy wizard mới. Nghiệm thu bản này dùng trạng thái cài sạch. Dùng extension 1.0.1 với Setup 1.0.1; tháo bản unpacked v1.0 khỏi trình duyệt để tránh chạy hai bản.

- Setup và extension là 1.0.1; `VelocityDM.exe` và `velocity-nmh.exe` được giữ nguyên byte của candidate-12 (metadata 1.0.0). Đây là bản local không ký phát hành qua Store; không tắt Windows Defender, SmartScreen hay chính sách của trình duyệt để cài đặt.
- Quản trị viên vẫn có thể dùng `/S /BROWSERS=edge,firefox /CHROMIUM_EXT_IDS=lnngogndbhaenhkbeeklkkckdmniochd`. Sai định dạng thất bại trước khi ghi cài đặt. Allowlist không dùng wildcard. Public key xác định ID cho bản unpacked, không thay thế chữ ký gói và không xác thực nguồn gốc bản unpacked.
- Khi gỡ Setup, Windows gỡ các tệp được đóng gói và khóa Native Messaging do bản cài sở hữu. Nếu còn mục extension trong trang quản lý của trình duyệt, chọn Remove tại đó.
