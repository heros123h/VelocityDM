# VelocityDM — Claude Code

Đọc [AGENTS.md](AGENTS.md) trước khi sửa; dùng [SPEC.md](SPEC.md) làm chuẩn hành vi và [KNOWN_ISSUES.md](KNOWN_ISSUES.md) làm backlog đã ghi nhận. Không duy trì bản sao của các lệnh release hay kết quả QA trong file này.

- Kiểm tra `git worktree list --porcelain` và `git status --short`. Checkout `.14` có thay đổi Core/UI chưa commit: không reset, clean, ghi đè hay stage chúng ngoài phạm vi. Một writer mỗi scope; giữ ranh giới worktree và gate quyền.
- v1.0.1 chỉ đổi đóng gói; không sửa Rust/UI đã freeze nếu task không cho phép. Giữ session-bound handoff, scoped cookie và fail-open cho lượt tải trình duyệt; `recorded` không phải `final`.
- NSIS per-user, exact HKCU ownership, không wildcard; giữ `asInvoker`, không UPX hay tắt bảo vệ kiểm thử. Không đọc/in private key, cookie hoặc credential; không đụng bản cài, DB và profile người dùng khi QA.
- Lệnh nhanh từ repo root sau khi cài dependency theo [README.md](README.md): `pnpm run typecheck`, `pnpm run build`, `node --test src/ui/windows/add-download-shell.test.mjs src/ui/backend/handoff-client.test.mjs`, `cargo test --locked -p velocitydm -p velocity-nmh --target x86_64-pc-windows-msvc`. Build WXT, NSIS, điều kiện môi trường và E2E: [AGENTS.md](AGENTS.md).
- Kết thúc với file/diff, lệnh đã chạy, verdict và blocker. Không gọi unit test là E2E, không tự push hay phát hành.
