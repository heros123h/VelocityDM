"""DB-01: SQLite Pause/Resume state-transition statements.

Stdlib only (unittest + sqlite3). Every test runs against a fresh temporary
synthetic database built by applying the frozen migration
``src-tauri/migrations/0001_init.sql`` verbatim. Nothing here touches the
network, the app, IPC, or any real data.

Contract under test (statements are standalone, one UPDATE each, sole named
parameter ``:id``):

* ``pause_download.sql``  : ``downloading`` -> ``paused`` (CAS on status).
* ``resume_download.sql`` : ``paused`` -> ``queued`` (CAS on status, only when
  ``resumable = 1``); never ``downloading``.

Both are target-only and must leave segments, byte offsets, ETag /
Last-Modified and progress columns untouched. No behavioural integration:
callers must prove worker quiescence before pause and verify source/stage
identity before resume.
"""

import os
import re
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MIGRATION_PATH = REPO_ROOT / "src-tauri" / "migrations" / "0001_init.sql"
SQL_DIR = REPO_ROOT / "src-tauri" / "src" / "db" / "sql"
PAUSE_PATH = SQL_DIR / "pause_download.sql"
RESUME_PATH = SQL_DIR / "resume_download.sql"

# DownloadStatus from packages/contracts/ipc-types.ts (read-only contract).
ALL_STATUSES = (
    "probing",
    "awaiting_confirmation",
    "queued",
    "downloading",
    "paused",
    "expired_link",
    "merging",
    "verifying",
    "completed",
    "failed",
)

# Malformed-but-storable status values (the schema has no CHECK constraint).
MALFORMED_DOWNLOADING = ("Downloading", "DOWNLOADING", " downloading", "downloading ", "")
MALFORMED_PAUSED = ("Paused", "PAUSED", " paused", "paused ", "")

TARGET_ID = "dl-target"
OTHER_ID = "dl-other"

# Malformed / nonexistent ids, all passed as ordinary bound SQLite values.
MALFORMED_IDS = (
    None,
    "",
    " ",
    "dl-missing",
    "DL-TARGET",
    " dl-target",
    "dl-target ",
    "dl-%",
    "dl-_arget",
    0,
    1.5,
    b"dl-target",
)


def _read_text(path):
    return path.read_text(encoding="utf-8-sig")


def _strip_comments_and_literals(sql):
    sql = re.sub(r"--[^\n]*", " ", sql)
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.S)
    sql = re.sub(r"'(?:[^']|'')*'", "''", sql)
    sql = re.sub(r'"(?:[^"]|"")*"', '""', sql)
    return sql


class _DbTestBase(unittest.TestCase):
    """Fresh temp directory + synthetic DB per test; all handles closed before cleanup."""

    def setUp(self):
        self._tmpdir = tempfile.mkdtemp(prefix="vdm_db01_")
        self.addCleanup(shutil.rmtree, self._tmpdir, True)
        self._conns = []
        self.addCleanup(self._close_all)
        self.db_path = os.path.join(self._tmpdir, "synthetic.sqlite3")
        self.pause_sql = _read_text(PAUSE_PATH)
        self.resume_sql = _read_text(RESUME_PATH)
        self.conn = self.open_db()
        self.conn.executescript(_read_text(MIGRATION_PATH))

    def _close_all(self):
        for conn in self._conns:
            try:
                conn.close()
            except sqlite3.Error:
                pass

    def open_db(self):
        conn = sqlite3.connect(self.db_path, isolation_level=None)
        self._conns.append(conn)
        return conn

    def reopen(self):
        self.conn.close()
        self.conn = self.open_db()
        return self.conn

    # ---- synthetic fixtures -------------------------------------------------

    def insert_download(self, download_id, status, resumable=1, seed=0):
        self.conn.execute(
            """
            INSERT INTO downloads (
                id, url, page_url, file_name, save_dir, category, engine_kind, status,
                total_bytes, downloaded_bytes, resumable, max_connections, speed_limit_bps,
                queue_id, expected_checksum, computed_checksum, media_format_id, headers_json,
                etag, last_modified, error_message, created_at, completed_at
            ) VALUES (
                :id, :url, NULL, :file_name, :save_dir, 'general', 'multipart', :status,
                :total, :downloaded, :resumable, 8, 0,
                'main', NULL, NULL, NULL, '{"User-Agent":"synthetic-agent"}',
                :etag, 'synthetic-last-modified', NULL, :created, NULL
            )
            """,
            {
                "id": download_id,
                "url": "synthetic-source-" + str(download_id),
                "file_name": "synthetic-" + str(download_id) + ".bin",
                "save_dir": "synthetic-dir",
                "status": status,
                "total": 8_388_608 + seed,
                "downloaded": 3_145_728 + seed,
                "resumable": resumable,
                "etag": "synthetic-etag-" + str(seed),
                "created": 1_700_000_000_000 + seed,
            },
        )
        segments = (
            (0, 0, 1_048_576 + seed, 2_097_151, "active"),
            (1, 2_097_152, 3_145_728 + seed, 4_194_303, "active"),
            (2, 4_194_304, 4_194_304, 8_388_607 + seed, "idle"),
        )
        for index, start, current, end, state in segments:
            self.conn.execute(
                "INSERT INTO segments (download_id, segment_index, start_byte, current_byte,"
                " end_byte, state) VALUES (?, ?, ?, ?, ?, ?)",
                (download_id, index, start, current, end, state),
            )

    # ---- observation helpers -----------------------------------------------

    def download_row(self, download_id, conn=None):
        conn = conn or self.conn
        cur = conn.execute("SELECT * FROM downloads WHERE id = ?", (download_id,))
        row = cur.fetchone()
        if row is None:
            return None
        return dict(zip([d[0] for d in cur.description], row))

    def status_of(self, download_id, conn=None):
        return self.download_row(download_id, conn)["status"]

    def segments_of(self, download_id, conn=None):
        conn = conn or self.conn
        return conn.execute(
            "SELECT * FROM segments WHERE download_id = ? ORDER BY segment_index",
            (download_id,),
        ).fetchall()

    def snapshot(self, conn=None):
        conn = conn or self.conn
        snap = {
            "schema": conn.execute(
                "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
            ).fetchall()
        }
        for table in ("queues", "downloads", "segments", "settings"):
            snap[table] = conn.execute("SELECT * FROM " + table + " ORDER BY rowid").fetchall()
        return snap

    @staticmethod
    def without_status(row):
        row = dict(row)
        row.pop("status")
        return row

    def run_sql(self, sql, value, conn=None):
        conn = conn or self.conn
        return conn.execute(sql, {"id": value}).rowcount


class TestStatementShape(unittest.TestCase):
    def _assert_shape(self, path):
        self.assertTrue(path.is_file(), str(path))
        raw = _read_text(path)
        self.assertTrue(sqlite3.complete_statement(raw), "statement must be complete")
        body = _strip_comments_and_literals(raw).strip()
        self.assertEqual(body.count(";"), 1, "exactly one statement")
        self.assertTrue(body.endswith(";"))
        self.assertRegex(body, r"(?is)^\s*UPDATE\s+downloads\s+SET\b")
        params = set(re.findall(r"[:@$][A-Za-z_][A-Za-z0-9_]*", body))
        self.assertEqual(params, {":id"}, "sole named parameter must be :id")
        self.assertNotIn("?", body, "no positional parameters")

    def test_pause_statement_shape(self):
        self._assert_shape(PAUSE_PATH)

    def test_resume_statement_shape(self):
        self._assert_shape(RESUME_PATH)


class TestMigration(_DbTestBase):
    def test_migration_applied_verbatim(self):
        tables = {
            r[0]
            for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        self.assertTrue({"queues", "downloads", "segments", "settings"} <= tables)
        self.assertEqual(
            self.conn.execute("SELECT id FROM queues").fetchall(), [("main",)]
        )
        self.assertEqual(
            self.conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal"
        )


class TestPause(_DbTestBase):
    def test_pause_downloading(self):
        self.insert_download(TARGET_ID, "downloading")
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        self.assertEqual(self.status_of(TARGET_ID), "paused")

    def test_pause_is_compare_and_set(self):
        self.insert_download(TARGET_ID, "downloading")
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        after_first = self.snapshot()
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 0)
        self.assertEqual(self.snapshot(), after_first)
        self.assertEqual(self.status_of(TARGET_ID), "paused")

    def test_pause_is_target_only(self):
        self.insert_download(TARGET_ID, "downloading", seed=1)
        self.insert_download(OTHER_ID, "downloading", seed=2)
        other_before = self.download_row(OTHER_ID)
        other_segments = self.segments_of(OTHER_ID)
        queues_before = self.snapshot()["queues"]
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        self.assertEqual(self.status_of(TARGET_ID), "paused")
        self.assertEqual(self.download_row(OTHER_ID), other_before)
        self.assertEqual(self.segments_of(OTHER_ID), other_segments)
        self.assertEqual(self.snapshot()["queues"], queues_before)

    def test_pause_preserves_offsets_etag_and_progress(self):
        self.insert_download(TARGET_ID, "downloading", seed=7)
        row_before = self.download_row(TARGET_ID)
        segments_before = self.segments_of(TARGET_ID)
        schema_before = self.snapshot()["schema"]
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        row_after = self.download_row(TARGET_ID)
        self.assertEqual(row_after["status"], "paused")
        self.assertEqual(self.without_status(row_after), self.without_status(row_before))
        self.assertEqual(self.segments_of(TARGET_ID), segments_before)
        self.assertEqual(self.snapshot()["schema"], schema_before)

    def test_pause_prohibited_states_noop(self):
        prohibited = [s for s in ALL_STATUSES if s != "downloading"] + list(
            MALFORMED_DOWNLOADING
        )
        for n, status in enumerate(prohibited):
            with self.subTest(status=status):
                download_id = "dl-state-" + str(n)
                self.insert_download(download_id, status, seed=n)
                before = self.snapshot()
                self.assertEqual(self.run_sql(self.pause_sql, download_id), 0)
                self.assertEqual(self.snapshot(), before)

    def test_pause_nonexistent_and_malformed_ids_noop(self):
        self.insert_download(TARGET_ID, "downloading")
        before = self.snapshot()
        for value in MALFORMED_IDS:
            with self.subTest(id=value):
                self.assertEqual(self.run_sql(self.pause_sql, value), 0)
                self.assertEqual(self.snapshot(), before)

    def test_pause_on_empty_db_noop(self):
        before = self.snapshot()
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 0)
        self.assertEqual(self.snapshot(), before)

    def test_pause_rollback_restores_state(self):
        self.insert_download(TARGET_ID, "downloading")
        before = self.snapshot()
        self.conn.execute("BEGIN")
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        self.assertEqual(self.status_of(TARGET_ID), "paused")
        self.conn.execute("ROLLBACK")
        self.assertEqual(self.status_of(TARGET_ID), "downloading")
        self.assertEqual(self.snapshot(), before)

    def test_pause_commit_survives_reopen(self):
        self.insert_download(TARGET_ID, "downloading", seed=3)
        row_before = self.download_row(TARGET_ID)
        segments_before = self.segments_of(TARGET_ID)
        self.conn.execute("BEGIN")
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        self.conn.execute("COMMIT")
        conn = self.reopen()
        row_after = self.download_row(TARGET_ID, conn)
        self.assertEqual(row_after["status"], "paused")
        self.assertEqual(self.without_status(row_after), self.without_status(row_before))
        self.assertEqual(self.segments_of(TARGET_ID, conn), segments_before)


class TestResume(_DbTestBase):
    def test_resume_paused_to_queued(self):
        self.insert_download(TARGET_ID, "paused", resumable=1)
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        status = self.status_of(TARGET_ID)
        self.assertEqual(status, "queued")
        self.assertNotEqual(status, "downloading")

    def test_resume_is_compare_and_set(self):
        self.insert_download(TARGET_ID, "paused", resumable=1)
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        after_first = self.snapshot()
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 0)
        self.assertEqual(self.snapshot(), after_first)
        self.assertEqual(self.status_of(TARGET_ID), "queued")

    def test_resume_requires_resumable(self):
        for n, resumable in enumerate((0, 2, -1)):
            with self.subTest(resumable=resumable):
                download_id = "dl-nonresumable-" + str(n)
                self.insert_download(download_id, "paused", resumable=resumable, seed=n)
                before = self.snapshot()
                self.assertEqual(self.run_sql(self.resume_sql, download_id), 0)
                self.assertEqual(self.snapshot(), before)

    def test_resume_is_target_only(self):
        self.insert_download(TARGET_ID, "paused", seed=1)
        self.insert_download(OTHER_ID, "paused", seed=2)
        other_before = self.download_row(OTHER_ID)
        other_segments = self.segments_of(OTHER_ID)
        queues_before = self.snapshot()["queues"]
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        self.assertEqual(self.status_of(TARGET_ID), "queued")
        self.assertEqual(self.download_row(OTHER_ID), other_before)
        self.assertEqual(self.segments_of(OTHER_ID), other_segments)
        self.assertEqual(self.snapshot()["queues"], queues_before)

    def test_resume_preserves_offsets_etag_and_progress(self):
        self.insert_download(TARGET_ID, "paused", seed=9)
        row_before = self.download_row(TARGET_ID)
        segments_before = self.segments_of(TARGET_ID)
        schema_before = self.snapshot()["schema"]
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        row_after = self.download_row(TARGET_ID)
        self.assertEqual(row_after["status"], "queued")
        self.assertEqual(self.without_status(row_after), self.without_status(row_before))
        self.assertEqual(self.segments_of(TARGET_ID), segments_before)
        self.assertEqual(self.snapshot()["schema"], schema_before)

    def test_resume_prohibited_states_noop(self):
        prohibited = [s for s in ALL_STATUSES if s != "paused"] + list(MALFORMED_PAUSED)
        for n, status in enumerate(prohibited):
            with self.subTest(status=status):
                download_id = "dl-state-" + str(n)
                self.insert_download(download_id, status, resumable=1, seed=n)
                before = self.snapshot()
                self.assertEqual(self.run_sql(self.resume_sql, download_id), 0)
                self.assertEqual(self.snapshot(), before)

    def test_resume_nonexistent_and_malformed_ids_noop(self):
        self.insert_download(TARGET_ID, "paused", resumable=1)
        before = self.snapshot()
        for value in MALFORMED_IDS:
            with self.subTest(id=value):
                self.assertEqual(self.run_sql(self.resume_sql, value), 0)
                self.assertEqual(self.snapshot(), before)

    def test_resume_on_empty_db_noop(self):
        before = self.snapshot()
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 0)
        self.assertEqual(self.snapshot(), before)

    def test_resume_rollback_restores_state(self):
        self.insert_download(TARGET_ID, "paused", resumable=1)
        before = self.snapshot()
        self.conn.execute("BEGIN")
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        self.assertEqual(self.status_of(TARGET_ID), "queued")
        self.conn.execute("ROLLBACK")
        self.assertEqual(self.status_of(TARGET_ID), "paused")
        self.assertEqual(self.snapshot(), before)

    def test_resume_commit_survives_reopen(self):
        self.insert_download(TARGET_ID, "paused", resumable=1, seed=4)
        row_before = self.download_row(TARGET_ID)
        segments_before = self.segments_of(TARGET_ID)
        self.conn.execute("BEGIN")
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        self.conn.execute("COMMIT")
        conn = self.reopen()
        row_after = self.download_row(TARGET_ID, conn)
        self.assertEqual(row_after["status"], "queued")
        self.assertEqual(self.without_status(row_after), self.without_status(row_before))
        self.assertEqual(self.segments_of(TARGET_ID, conn), segments_before)


class TestPauseResumeSequence(_DbTestBase):
    def test_pause_then_resume_lands_in_queued(self):
        self.insert_download(TARGET_ID, "downloading", resumable=1, seed=5)
        row_before = self.download_row(TARGET_ID)
        segments_before = self.segments_of(TARGET_ID)
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 1)
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 1)
        row_after = self.download_row(TARGET_ID)
        self.assertEqual(row_after["status"], "queued")
        self.assertEqual(self.without_status(row_after), self.without_status(row_before))
        self.assertEqual(self.segments_of(TARGET_ID), segments_before)
        # Queued is not pausable: pause CAS must not fire again.
        self.assertEqual(self.run_sql(self.pause_sql, TARGET_ID), 0)
        self.assertEqual(self.status_of(TARGET_ID), "queued")

    def test_resume_before_pause_is_noop(self):
        self.insert_download(TARGET_ID, "downloading", resumable=1)
        before = self.snapshot()
        self.assertEqual(self.run_sql(self.resume_sql, TARGET_ID), 0)
        self.assertEqual(self.snapshot(), before)


if __name__ == "__main__":
    unittest.main()
