import re
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SPEC = ROOT / "SPEC.md"
CONTRACT = ROOT / "packages/contracts/ipc-types.ts"
TAURI_TYPES = ROOT / "packages/contracts/tauri-ipc.ts"
TAURI_IPC = ROOT / "src-tauri/src/ipc/mod.rs"
MIGRATION = ROOT / "src-tauri/migrations/0001_init.sql"

# Milestone A additive IPC (not part of the SPEC section 4.2 table): the main
# list after a restart and the per-task limit setter the section 4.1
# `speed_limit_bps` column lacked (see WAVE0.md). Closed, explicit list: every
# section 4.2 command must still be declared and registered, and nothing else.
#
# Native Messaging hand-off (SPEC 3.3 / 4.3): the local main webview reports
# that its `bridge://open-add-dialog` listener is registered, and settles one
# delivered `requestId` (accepted only once the populated Add dialog shows).
ADDITIVE_COMMANDS = [
    "list_downloads",
    "set_download_speed_limit",
    "bridge_handoff_ready",
    "bridge_settle_handoff",
]


class SpecExcerptTests(unittest.TestCase):
    def check_excerpt(self, language, path):
        # text mode normalizes checkout line endings while preserving all other text
        spec = SPEC.read_text(encoding="utf-8")
        block = spec.split(f"```{language}\n", 1)[1].split("\n```", 1)[0]
        self.assertEqual(path.read_text(encoding="utf-8"), block + "\n")

    def test_typescript_matches_the_section_4_2_block(self):
        self.check_excerpt("typescript", CONTRACT)

    def test_sql_matches_the_section_4_1_block(self):
        self.check_excerpt("sql", MIGRATION)

    def test_section_4_2_commands_and_events_are_all_declared(self):
        spec = SPEC.read_text(encoding="utf-8").split("### 4.2.", 1)[1]
        spec = spec.split("### 4.3.", 1)[0]
        commands = [
            name
            for row in re.findall(r"^\| ((?:`\w+`)(?: / `\w+`)*) \|", spec, re.M)
            for name in re.findall(r"`(\w+)`", row)
        ]
        events = re.findall(r"^- `([\w-]+://[\w-]+)`", spec, re.M)
        types = TAURI_TYPES.read_text(encoding="utf-8")
        command_types, event_types = types.split("export interface TauriEvents")
        handlers = TAURI_IPC.read_text(encoding="utf-8")
        registered = handlers.split("generate_handler![", 1)[1].split("]", 1)[0]

        self.assertEqual(len(commands), 15)
        self.assertEqual(len(events), 4)
        self.assertFalse(set(ADDITIVE_COMMANDS) & set(commands))
        self.assertCountEqual(
            re.findall(r"^  (\w+):", command_types, re.M), commands + ADDITIVE_COMMANDS
        )
        self.assertCountEqual(re.findall(r"^  '([^']+)':", event_types, re.M), events)
        self.assertCountEqual(re.findall(r"\w+", registered), commands + ADDITIVE_COMMANDS)


class SchemaTests(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / "target"
        scratch.mkdir(exist_ok=True)
        directory = self.enterContext(
            tempfile.TemporaryDirectory(prefix="wave0-sqlite-", dir=scratch)
        )
        self.db = self.enterContext(closing(sqlite3.connect(Path(directory) / "wave0.sqlite")))
        self.migration = MIGRATION.read_text(encoding="utf-8")
        self.db.executescript(self.migration)

    def insert_download(self, download_id, **overrides):
        values = {
            "id": download_id,
            "url": "https://example.invalid/file.zip",
            "file_name": "file.zip",
            "save_dir": ".",
            "category": "compressed",
            "engine_kind": "multipart",
            "status": "queued",
            "created_at": 1,
        } | overrides
        columns = ", ".join(values)
        placeholders = ", ".join("?" for _ in values)
        self.db.execute(
            f"INSERT INTO downloads ({columns}) VALUES ({placeholders})",
            tuple(values.values()),
        )

    def test_wal_defaults_and_repeatable_bootstrap(self):
        self.db.executescript(self.migration)
        self.assertEqual(self.db.execute("PRAGMA journal_mode").fetchone(), ("wal",))
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone(), (1,))
        self.assertEqual(
            self.db.execute(
                "SELECT id, name, max_concurrent, start_time, stop_time, days_of_week, "
                "post_action FROM queues"
            ).fetchall(),
            [("main", "Hàng đợi chính", 3, None, None, "1,2,3,4,5,6,7", "none")],
        )
        self.insert_download("download")
        self.assertEqual(
            self.db.execute(
                "SELECT queue_id, total_bytes, downloaded_bytes, resumable, "
                "max_connections, speed_limit_bps FROM downloads"
            ).fetchone(),
            ("main", None, 0, 0, 8, 0),
        )

    def test_foreign_keys_composite_key_and_cascade(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_download("bad-queue", queue_id="missing")

        insert_segment = "INSERT INTO segments VALUES (?, ?, 0, 0, 1023, 'idle')"
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(insert_segment, ("missing", 0))

        self.insert_download("first")
        self.insert_download("second")
        self.db.execute(insert_segment, ("first", 0))
        self.db.execute(insert_segment, ("second", 0))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(insert_segment, ("first", 0))
        self.db.execute("DELETE FROM downloads WHERE id = 'first'")
        self.assertEqual(
            self.db.execute("SELECT download_id, segment_index FROM segments").fetchall(),
            [("second", 0)],
        )


if __name__ == "__main__":
    unittest.main()
