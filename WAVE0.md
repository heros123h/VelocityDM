# VelocityDM Wave 0

The Tauri 2 app opens a React scaffold window. All 15 commands in SPEC §4.2 reject valid invocations with the string `Unimplemented`. The native host writes a scaffold message to stderr and exits with status 1. The app has no event emitters. The SQL migration runs in the schema tests.

The TypeScript and SQL fenced blocks in SPEC §§4.1–4.2 are copied verbatim into `packages/contracts/ipc-types.ts` and `src-tauri/migrations/0001_init.sql`. The adjacent `tauri-ipc.ts` describes the command table and the four event payloads. The frozen fields and the media-tool command and event names are retained as declarations.

## Orchestrator checks

From the repository root on Windows, use Node.js 22.12 or later, pnpm 10.34.10, and a Windows MSVC Rust toolchain with Visual Studio C++ Build Tools and the Windows SDK. Use WebView2 to open the app. The local schema test uses Python 3.11 or later and its standard-library SQLite.

```powershell
pnpm.cmd --version
pnpm.cmd install --ignore-scripts
cargo check --workspace
pnpm.cmd --filter contracts typecheck
pnpm.cmd typecheck
python -B -m unittest discover -s tests -v
cargo test --workspace
```

The first successful dependency resolution should generate `Cargo.lock` and `pnpm-lock.yaml` for review. To open the scaffold window after dependencies are available, run `pnpm.cmd run tauri dev`.

## Decisions for review

- **Queue and settings DTOs.** SPEC §4.2 names `QueueConfigDto` and `AppSettingsDto` without field definitions. Both are provisional opaque object types. Confirm wire fields, defaults, validation, and how queue configuration identifies the queue. The shared settings row describes `settings?` for both commands. The stubs accept it as optional on both. Clarify whether the getter should take arguments, whether the saver requires settings, and whether a save replaces or patches them.
- **Commands and events missing from §4.2.** The dashboard requirements in PRD UI-01 need a way to load the saved download list or initial state. Queue configuration and control have entries, while queue discovery and lifecycle are unspecified. SPEC §5.1 calls for a 60-second power-action countdown and cancellation without an event name, payload, or cancel command. The settings row also leaves change notifications unspecified.
- **Status and persistence.** SPEC §3.1 omits the completion path for a direct download without a checksum. The §4.1 download table has a per-task speed-limit column with no corresponding §4.2 setter. The migration enables foreign keys on the applying SQLite connection. A future persistence layer must enable them on each connection and decide how to handle values above JavaScript's safe integer range.
- **Bridge and sensitive data.** SPEC §4.3 supplies a success example but leaves the negative response and `PING` payload unspecified. SPEC §5.3 describes both browser cancellation and fail-open behavior, leaving the acknowledgement order to resolve. The §4.1 header comment mentions clearing cookies at completion, while PRD §5 requires in-memory-only credentials. Review these contracts before any bridge implementation.
- **Wave boundary.** SPEC's Wave 0 runbook lists worktrees. This approved pass is confined to the current repository. The production behavior and release requirements apply to later work.
