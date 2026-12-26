# AGENTS.md — VelocityDM

Sổ tay cho Hermes/Hermi, Claude Code, Codex và Antigravity. Nguồn chuẩn: [SPEC.md](SPEC.md) (hành vi và QA), [PRD](prd_download_manager.md) (phạm vi), [KNOWN_ISSUES.md](KNOWN_ISSUES.md) (phát hiện còn mở) và [LICENSE](LICENSE). Không dùng kết quả của candidate khác để ký duyệt bản mới.

<a id="baseline-va-pham-vi-nghiem-thu"></a>

## Baseline và phạm vi nghiệm thu

- Public source snapshot: integrated Core/UI, extension, tests and 1.0.1 installer inputs are imported from the verified local source snapshot. Candidate-12 is an artifact identifier, not a Git tag or a reproducible build claim. The upstream `develop` history begins with this clean public import; internal working history was retained separately.
- v1.0.1 freeze Core/UI từ candidate-12; chỉ thay đóng gói MV3/NSIS. Hai EXE được đối chiếu byte sau cài: app `7c8e140f15e1a51171bc57d2385a3f823d0088a94e299dd00e7a01b6f8ae4de2`, NMH `15d343d19c395075629876f2ee6566cd52a84a1e3a4de54ece6488a75a1936bf`. Metadata cả hai là `1.0.0`; Setup và manifest extension phát hành là `1.0.1`.
- The original local artifact is named `VelocityDM-1.0.1-x64-per-user-setup.exe` with SHA-256 `1FC62D0049FEEF849C87CE0EC517AEEE0D3A731563D3F7EBEE56ABA6E4AFBD6D`. This source push does not upload the executable or publish a Store release. Frozen public packaging inputs are under `installer/release-v1.0.1/`.
- Chromium ID `lnngogndbhaenhkbeeklkkckdmniochd`; Firefox `velocitydm@velocitydm.org`. The private key is kept in restricted maintainer storage outside Git and is not needed for unpacked builds. Use only the public DER SPKI in [the frozen inputs](installer/release-v1.0.1/README.md). A local unpacked ID does not imply Store identity or package authenticity.

| Ca | Kết quả candidate-12 trên `.14` | Phạm vi |
|---|---|---|
| QA-01 | **PASS**, `qa01-candidate-12-03` | 8 range đầu, dynamic split và GUI Resume sau restart; 512.000.000 byte đúng SHA-256. |
| QA-02 | **PASS**, `qa02-candidate12-01` | Edge isolated: 226 ms từ click đến Add hiện lên (SLA `<250 ms`), tải có cookie đúng scope và fail-open khi host không khả dụng. |
| QA-03 | **PASS**, `qa03-candidate12-01` | Overlay → MP4 1080p/MP3 qua app, FFprobe, lệch A/V fixture 6 ms; ca media ngoài có ủy quyền riêng lúc chạy, không phải quyền tái sử dụng URL. |
| QA-04 | **PASS** | PE và bộ cài trên Windows thật, đăng ký/gỡ Edge và Firefox, kiểm Defender không đổi cấu hình. |

Bản **v1.0.1** chạy **nghiệm thu riêng cho đóng gói**: GUI không cờ (5 browser / chỉ Edge / không browser), HKCU exact allowlist, chạy app/gỡ sạch, silent override hợp lệ và từ chối giá trị sai, Edge nhận cùng ID qua hai đường dẫn, Defender 0 phát hiện. Không coi QA-01–03 là đã chạy lại trên Setup v1.0.1 hoặc suy mọi trình duyệt đã qua E2E. Internal runtime evidence is retained by the maintainer; it is not part of the public source tree.

## Vai trò và bài học từ các mốc

- **Hermes/Hermi — tích hợp và nghiệm thu:** kế thừa worktree hiện có, chuyển thay đổi đã xác minh về `develop`, phối hợp mốc A–D, chạy build/QA theo hash, chốt Freeze, đóng gói GUI v1.0.1 và xác minh cài/gỡ thật. Không suy PASS từ exit của worker.
- **Claude Code — Rust/Tauri và Fluent UI:** làm các lát cắt downloader/IPC, media, native host và UI thật; các đợt sửa đáng chú ý bảo vệ withdrawal, modal ownership và registration binding giữa Rust và frontend. Nhật ký có các lượt worker thoát khác 0 nhưng để lại diff dùng được, được kiểm lại độc lập trước khi tích hợp.
- **Antigravity — extension, installer và QA:** worktree `feat/ext-installer` chứa WXT MV3, harness Chromium/UIA và hợp đồng NSIS/HKCU; làm theo mốc đầy đủ. Một số lần chạy bị gate quyền/headless chặn; không quy các lượt không có diff là đã hoàn thành. Gói wizard cuối do Hermi tích hợp và nghiệm thu từ nền đó.
- **Codex — phân hệ Core ở giai đoạn đầu, reviewer ở cuối mốc:** worktree Core được kiểm kê và có delta Rust/NMH; review candidate nêu các khoảng trống về ticket/settlement, cửa sổ reload và ownership request ID. Candidate-12: không thấy P0 trong packet tĩnh, **không** phải runtime test hay phê duyệt phát hành. Dùng Codex read-only khi write sandbox không phù hợp.

## Bất biến kiến trúc và vận hành

1. Extension chỉ kết nối `org.velocitydm.nmh`; host nói chuyện với app qua Named Pipe `\\.\pipe\velocitydm-ipc-v1`, local/current-user ACL. Không mở TCP listener production hay wildcard cho native-host origin. Scoped cookie chỉ trong phiên và không ghi ra log, DB hoặc fixture từ dữ liệu người thật.
2. Handoff gắn request/ticket với registration của phiên UI. `recorded` không phải `final`; matching decline phải thu hồi trước commit. Chỉ hủy lượt trình duyệt sau xác nhận phù hợp theo SPEC. Không giữ lock trong lúc chờ UI; xét visibility/ownership tại điểm commit. Host có thể thử khởi động sibling một lần khi pipe chưa có; phép thử fail-open phải làm host thực sự không khả dụng mà không xâm phạm bản cài thật.
3. Wizard mặc định chọn năm thành phần; cho phép app-only. `/S /BROWSERS=... /CHROMIUM_EXT_IDS=...` vẫn hỗ trợ; từ chối override sai định dạng, không mở rộng allowlist. Chỉ ghi HKCU và chỉ gỡ khóa đúng ownership; không chạm profile trình duyệt cá nhân, dữ liệu app hay chính sách bên thứ ba.
4. **AV hygiene:** per-user, không elevate, `asInvoker` cho EXE phát hành, PE VersionInfo đầy đủ, **cấm UPX**, không tắt Defender/SmartScreen, không upload mẫu trái phép. Trạng thái Defender và kết quả scan là chứng cứ riêng, không thay chữ ký số.
5. Trước khi ghi: `git worktree list --porcelain`, `git status --short`, đọc scope, khóa và kiểm writer; mỗi scope một writer. Làm theo mốc có entrypoint thật → tích hợp → test; coi báo cáo reviewer là dữ liệu, không tự mở gate. Không nâng quyền hay bỏ sandbox để chạy worker. Dùng fixture sở hữu rõ ràng, profile QA mới, PID/path/hash đã xác minh; không bấm nút ẩn, không chạm các artefact đang sử dụng. Khi user ngắt, trả lời trước; notification không phải lệnh tiếp tục.

<a id="build-test-va-dong-goi-tren-windows-14"></a>

## Build, test và đóng gói trên Windows `.14`

### 1. Preflight và kiểm tra source

Theo [README.md](README.md#phat-trien-va-build-tren-windows), kiểm tra Node, pnpm `10.34.10`, MSVC/Windows SDK, Rust target và WebView2; dùng công cụ đã được phê duyệt của user hiện hành. `npm.cmd exec --yes --package=pnpm@10.34.10 -- pnpm ...` là lựa chọn không cài global nếu shim pnpm trên PATH không hoạt động. Chỉ dùng `--offline` khi dependency cache đã có; cache đã dọn ở lần bảo trì. Xem diff và đừng commit kèm các thay đổi ngoài phạm vi.

```powershell
# From the VelocityDM repository root
git worktree list --porcelain
git status --short
node --version
pnpm --version
rustup target list --installed
pnpm install --frozen-lockfile
pnpm --dir browser-extension install --ignore-workspace --frozen-lockfile
pnpm run typecheck
pnpm run build
node --test src/ui/windows/add-download-shell.test.mjs src/ui/backend/handoff-client.test.mjs
node --test tests/e2e/local-download-fixture.test.mjs
cargo test --locked -p velocitydm -p velocity-nmh --target x86_64-pc-windows-msvc
cargo build --locked --release -p velocitydm -p velocity-nmh --features tauri/custom-protocol --target x86_64-pc-windows-msvc
```

Kiểm `$LASTEXITCODE` sau từng command; dừng nếu khác 0. Suite Rust có nhánh media runtime cần fixture/tools thích hợp; không bỏ qua hoặc biến lỗi môi trường thành PASS. Phiên bàn giao tài liệu chỉ chạy các kiểm tra Node nhẹ, không tái build/re-QA runtime.

### 2. Extension + contract gates

Build dev dùng WXT như README; nếu muốn giữ ID local release trong output WXT, đặt biến cho **public** DER rồi build hai target. Source WXT hiện phát manifest `1.0.0`; gói đóng băng có `1.0.1`. Khi nâng bản, đồng bộ manifest, include NSIS và tên bundle thực tế, không đưa private key vào pipeline.

```powershell
$publicDer = (Resolve-Path 'installer/release-v1.0.1/chromium-public-key.der').Path
$env:VELOCITYDM_EXTENSION_IDENTITY_MODE = 'release'
$env:VELOCITYDM_CHROMIUM_PUBLIC_KEY = [Convert]::ToBase64String([IO.File]::ReadAllBytes($publicDer))
pnpm --dir browser-extension test
pnpm --dir browser-extension build
pnpm --dir browser-extension build:firefox
Remove-Item Env:VELOCITYDM_EXTENSION_IDENTITY_MODE,Env:VELOCITYDM_CHROMIUM_PUBLIC_KEY
node --test tests/e2e/installer-contract.test.mjs tests/e2e/runtime-acceptance.test.mjs
```

The public snapshot restores the reviewed Windows overlay for the contract checks. Install the extension as its separate lockfile workspace using `--ignore-workspace`. Build the two WXT outputs before running those checks; missing outputs are not a passing result. Runtime acceptance still requires dedicated fixtures and an interactive Windows QA user.

### 3. NSIS v1.0.1, không ghi đè artifact đã bàn giao

Dùng đúng app/NMH đã pin nếu muốn đóng gói lại từ candidate-12; build lại từ source cho một candidate mới, không mặc định byte giống bản cũ. Khai báo `$app`, `$nmh`, `$yt`, `$ff` là đường dẫn tuyệt đối đến bốn EXE đã kiểm chứng (app, native host, yt-dlp, FFmpeg); `$nsis` là đường dẫn tuyệt đối tới `makensis.exe` 3.13 được phê duyệt. Sidecar cũ và bản staging đã dọn; phải chuẩn bị lại trong staging riêng, không lấy từ thư mục cài người dùng. Lệnh dưới ghi EXE mới vào `installer/release-v1.0.1/installer/`, **không** vào release folder trên `.14`. Dừng nếu file đích đã có. Không stage EXE mới vào Git.

```powershell
if ((& $nsis /VERSION) -ne 'v3.13') { throw 'Yêu cầu NSIS v3.13' }
foreach ($f in @($app, $nmh, $yt, $ff)) {
    if (-not [IO.Path]::IsPathRooted($f) -or -not (Test-Path -LiteralPath $f -PathType Leaf)) { throw 'Thiếu EXE đã xác minh' }
}
Push-Location -LiteralPath 'installer/release-v1.0.1/installer'
try {
    $out = 'VelocityDM-1.0.1-x64-per-user-setup.exe'
    if (Test-Path -LiteralPath $out) { throw 'Không ghi đè Setup' }
    & $nsis /V3 '/DVELOCITYDM_VERSION=1.0.1' '/DVELOCITYDM_FRIENDLY_RELEASE' `
        "/DVELOCITYDM_APP_EXE=$app" "/DVELOCITYDM_NMH_EXE=$nmh" `
        "/DVELOCITYDM_YTDLP_EXE=$yt" "/DVELOCITYDM_FFMPEG_EXE=$ff" 'per-user-plan.nsi'
    if ($LASTEXITCODE -ne 0) { throw 'NSIS build thất bại' }
    Get-FileHash -LiteralPath $out -Algorithm SHA256
} finally { Pop-Location }
```

Dùng `installer/pe-metadata-audit.mjs` (`auditPeFile`) kiểm riêng `expectedVersion: '1.0.0'` cho app/NMH và `'1.0.1'` cho installer; ghi rõ SHA của từng EXE, kiểm chính xác phiên bản, filename, hãng/copyright, PE x64 theo role, manifest và packer. Harness chung v1.0 nhận một `--expected-version`, **không** áp một phiên bản duy nhất cho bộ mixed-version. Không chỉnh test để che mismatch.

### 4. E2E và release gate

Trên **Windows `.14`, user QA riêng**, không elevated, session tương tác mở khóa; không chạy bộ này trong tài khoản đang cài VelocityDM hoặc còn DB/HKCU của người dùng. Chuẩn bị file hash riêng có app/NMH, origin local và HLS fixture không DRM theo [tests/e2e/README.md](tests/e2e/README.md); fixture cũ đã dọn nên thiếu là **BLOCKED**. Không sử dụng log chứa cookie hay URL được cấp riêng cho một lượt cũ. Xem tham số đã xác nhận trong `run-qa*.mjs`; với extension đóng băng dùng `--extension-dir` trỏ đúng thư mục `extensions\chromium`. `$hashes` là SHA256SUMS của **app/NMH**, không phải danh sách SHA chỉ chứa Setup/ZIP. `$qaOut` là thư mục cho một run mới; `$fixtures` có cây fixture theo README; `$edge`, `$ffprobe`, `$ext` lần lượt là Edge EXE, FFprobe EXE và thư mục extension đúng ID.

```powershell
node tests/e2e/run-qa01.mjs --app-exe $app --artifact-hashes-file $hashes `
  --devtools-dir $fixtures --stop-target-percent 45 --stop-tolerance-percent 10 `
  --output-dir (Join-Path $qaOut 'qa01')
# QA-02 và QA-03: trước mỗi ca phải có native host đã được đăng ký trong đúng user QA,
# hoặc dùng --installer-exe với Setup phù hợp trên user QA sạch theo harness.
node tests/e2e/run-qa02.mjs --app-exe $app --nmh-exe $nmh --artifact-hashes-file $hashes `
  --chromium-exe $edge --browser edge --extension-dir $ext --devtools-dir $fixtures `
  --max-dialog-latency-ms 250 --output-dir (Join-Path $qaOut 'qa02')
node tests/e2e/run-qa03.mjs --app-exe $app --nmh-exe $nmh --artifact-hashes-file $hashes `
  --chromium-exe $edge --browser edge --extension-dir $ext --devtools-dir $fixtures `
  --ffmpeg-exe $ff --ffprobe-exe $ffprobe --max-sync-drift-ms 80 `
  --output-dir (Join-Path $qaOut 'qa03')
```

QA-04 cho payload đồng phiên bản v1.0: dùng `node tests/e2e/run-product-gate.mjs` và `tests/e2e/verify-product-install.ps1` với tham số chi tiết trong [E2E README](tests/e2e/README.md). Với mixed-version 1.0.1: PE theo role như trên; QA GUI Setup không cờ, cài/gỡ trong user QA sạch và kiểm readback HKCU, manifest, sibling key, hash app/NMH; lặp all/Edge/none và silent hợp lệ/sai định dạng. Defender custom scan chỉ các EXE đã pin trên máy QA, đối chiếu kết quả; không đổi cấu hình bảo vệ. Luôn kiểm report và cleanup cuối; `0=PASS`, `1=FAIL`, `2=BLOCKED` là contract harness, không suy từ wrapper hoặc review exit code. Khi E2E thay đổi, đọc các guard trong runner vì fixture và preflight có thể chặt hơn ví dụ docs.

## Backlog đề xuất

- [ ] **v1.0.2 ? reproducible checkout:** standardize fixture generation, pin sidecars, separate Setup and Core version checks, and run fresh runtime acceptance against the exact new artifacts.
- [ ] **v1.0.2 — handoff lifecycle:** tái hiện full reload/navigation WebView2 và kiểm registration revocation đúng thế hệ, ownership request ID và commit/decline không chắc chắn. Theo [SPEC.md](SPEC.md) và [KNOWN_ISSUES.md](KNOWN_ISSUES.md); không coi review tĩnh là đã tái hiện. Không đổi SLA QA-02.
- [ ] **v1.0.2 — upgrade:** kiểm nâng cấp v1.0 → 1.0.1/1.0.2, đổi browser selection, rollback, giữ dữ liệu người dùng và sibling registry; hiện chỉ nghiệm thu cài mới. Đo ảnh hưởng trên user QA riêng trước phát hành.
- [ ] **v1.1 — phân phối và UX:** quyết định Authenticode/Store/Firefox signing, tương thích ID local, CI release và telemetry opt-in không ghi URL/cookie; theo PRD để ưu tiên UX queue/media. Chạy QA-01–04 trên đúng artifact trước khi cân nhắc phát hành; không tự push, publish hoặc đóng gate.
