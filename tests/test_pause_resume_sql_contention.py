"""DB-02: contention behaviour of the frozen DB-01 Pause/Resume statements.

Stdlib only (unittest + sqlite3 + tempfile). Each test builds a fresh synthetic
database in a ``tempfile.TemporaryDirectory`` by applying the frozen migration
``src-tauri/migrations/0001_init.sql`` verbatim, then executes the existing
``pause_download.sql`` / ``resume_download.sql`` text verbatim. No production
code, fixtures, network, engine, IPC or real data are involved.

Exactly two connections are used per test (``writer`` and ``competitor``), both
with the busy handler disabled (``timeout=0`` and ``PRAGMA busy_timeout = 0``),
so lock conflicts surface immediately and deterministically: no sleeps, no
threads, no wall-clock assumptions, and at most one explicit retry.

Properties under test:

* Live writer: while ``writer`` holds an uncommitted CAS transition, the same
  CAS on ``competitor`` fails with SQLITE_BUSY even though ``competitor`` can
  still read the stale-but-eligible committed state. BUSY is never reported as
  "0 rows affected". After ``writer`` commits, a single retry on
  ``competitor`` observes 0 rows affected; after ``writer`` rolls back, the
  single retry performs the transition (BUSY carries no eligibility signal).
* Stale WAL snapshot (bounded, optional differentiation): ``competitor`` pins a
  read snapshot showing the eligible state, ``writer`` commits the transition,
  and the CAS on ``competitor`` inside that snapshot fails in the SQLITE_BUSY
  family. SQLITE_BUSY_SNAPSHOT is recognised when the runtime exposes extended
  result codes but is not demanded. After rollback, one retry observes 0.
* Throughout, segments, byte offsets, ETag / Last-Modified, progress and every
  other row/column are untouched; only the target row's status changes, once.

Result-code classification: Python >= 3.11 exposes ``sqlite_errorcode`` (the
extended code) on ``sqlite3.Error``; the primary code is checked via
``code & 0xFF``. Older runtimes fall back to an exact match on the SQLite
message for the BUSY family ("database is locked"), which excludes
SQLITE_LOCKED ("database table is locked").
"""

import copy
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MIGRATION_PATH = REPO_ROOT / "src-tauri" / "migrations" / "0001_init.sql"
SQL_DIR = REPO_ROOT / "src-tauri" / "src" / "db" / "sql"
PAUSE_PATH = SQL_DIR / "pause_download.sql"
RESUME_PATH = SQL_DIR / "resume_download.sql"

# SQLite result codes (stable ABI values; used only when the runtime exposes codes).
SQLITE_BUSY = 5
SQLITE_BUSY_SNAPSHOT = SQLITE_BUSY | (2 << 8)  # 517
BUSY_FALLBACK_MESSAGE = "database is locked"

KIND_BUSY = "busy"
KIND_BUSY_SNAPSHOT = "busy_snapshot"
KIND_BUSY_UNCLASSIFIED = "busy_unclassified"  # runtime exposes no result codes

TARGET_ID = "dl-target"
OTHER_ID = "dl-other"


def _read_text(path):
    return path.read_text(encoding="utf-8-sig")


class _ContentionTestBase(unittest.TestCase):
    """Temp dir + synthetic DB + two no-retry connections; all closed before cleanup."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="vdm_db02_")
        # Cleanups run LIFO: connections are closed first, then the directory is
        # removed (Windows cannot delete files with open handles).
        self.addCleanup(self._tmp.cleanup)
        self._conns = []
        self.addCleanup(self._close_all)

        self.db_path = os.path.join(self._tmp.name, "synthetic.sqlite3")
        self.pause_sql = _read_text(PAUSE_PATH)
        self.resume_sql = _read_text(RESUME_PATH)

        self.writer = self._open_db()
        self.writer.executescript(_read_text(MIGRATION_PATH))
        self.competitor = self._open_db()

        for conn in (self.writer, self.competitor):
            self.assertEqual(conn.execute("PRAGMA busy_timeout").fetchall(), [(0,)])
            self.assertEqual(
                conn.execute("PRAGMA journal_mode").fetchall()[0][0].lower(), "wal"
            )
            self.assertFalse(conn.in_transaction)

    def _open_db(self):
        conn = sqlite3.connect(self.db_path, timeout=0, isolation_level=None)
        self._conns.append(conn)
        conn.execute("PRAGMA busy_timeout = 0")
        return conn

    def _close_all(self):
        while self._conns:
            conn = self._conns.pop()
            try:
                conn.close()
            except sqlite3.Error:
                pass

    # ---- synthetic fixtures -------------------------------------------------

    def seed(self, download_id, status, resumable=1, seed=0):
        conn = self.writer
        conn.execute(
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
                "url": "synthetic-source-" + download_id,
                "file_name": "synthetic-" + download_id + ".bin",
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
            conn.execute(
                "INSERT INTO segments (download_id, segment_index, start_byte, current_byte,"
                " end_byte, state) VALUES (?, ?, ?, ?, ?, ?)",
                (download_id, index, start, current, end, state),
            )
        self.assertFalse(conn.in_transaction)

    # ---- observation helpers -----------------------------------------------

    @staticmethod
    def state(conn):
        cur = conn.execute("SELECT * FROM downloads ORDER BY id")
        cols = [d[0] for d in cur.description]
        downloads = {}
        for row in cur.fetchall():
            record = dict(zip(cols, row))
            downloads[record["id"]] = record
        return {
            "schema": conn.execute(
                "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
            ).fetchall(),
            "queues": conn.execute("SELECT * FROM queues ORDER BY rowid").fetchall(),
            "settings": conn.execute("SELECT * FROM settings ORDER BY rowid").fetchall(),
            "segments": conn.execute(
                "SELECT * FROM segments ORDER BY download_id, segment_index"
            ).fetchall(),
            "downloads": downloads,
        }

    @staticmethod
    def status_of(conn, download_id):
        # fetchall() steps every read to completion so no statement (and thus no
        # implicit read snapshot) lingers on an autocommit connection.
        rows = conn.execute(
            "SELECT status FROM downloads WHERE id = ?", (download_id,)
        ).fetchall()
        assert len(rows) == 1, rows
        return rows[0][0]

    @staticmethod
    def run_sql(conn, sql):
        return conn.execute(sql, {"id": TARGET_ID}).rowcount

    def assert_only_target_status_changed(self, before, after, target_status):
        self.assertEqual(after["segments"], before["segments"], "segment progress mutated")
        self.assertEqual(after["schema"], before["schema"])
        self.assertEqual(after["queues"], before["queues"])
        self.assertEqual(after["settings"], before["settings"])
        self.assertEqual(set(after["downloads"]), set(before["downloads"]))
        for download_id, row_before in before["downloads"].items():
            row_after = after["downloads"][download_id]
            if download_id == TARGET_ID:
                self.assertEqual(row_after["status"], target_status)
                stripped_before = dict(row_before)
                stripped_after = dict(row_after)
                stripped_before.pop("status")
                stripped_after.pop("status")
                self.assertEqual(stripped_after, stripped_before)
            else:
                self.assertEqual(row_after, row_before)

    def expected_after(self, before, target_status):
        expected = copy.deepcopy(before)
        expected["downloads"][TARGET_ID]["status"] = target_status
        return expected

    # ---- BUSY classification ------------------------------------------------

    def classify_busy(self, exc):
        """Assert ``exc`` is in the SQLITE_BUSY family and return its kind."""
        self.assertIsInstance(exc, sqlite3.OperationalError, repr(exc))
        code = getattr(exc, "sqlite_errorcode", None)
        if code is None:
            # No result codes exposed: tight fallback on the exact BUSY-family message.
            self.assertEqual(str(exc), BUSY_FALLBACK_MESSAGE, repr(exc))
            return KIND_BUSY_UNCLASSIFIED
        name = getattr(exc, "sqlite_errorname", None)
        self.assertEqual(
            code & 0xFF,
            SQLITE_BUSY,
            "expected SQLITE_BUSY family, got code %r (%s)" % (code, name),
        )
        if code == SQLITE_BUSY_SNAPSHOT:
            if name is not None:
                self.assertEqual(name, "SQLITE_BUSY_SNAPSHOT")
            return KIND_BUSY_SNAPSHOT
        return KIND_BUSY

    def expect_busy(self, conn, sql):
        """Run ``sql`` once on ``conn``; it must raise BUSY, never return a rowcount."""
        try:
            rowcount = self.run_sql(conn, sql)
        except sqlite3.OperationalError as exc:
            return self.classify_busy(exc)
        self.fail(
            "competing call completed with rowcount %r; expected SQLITE_BUSY, which "
            "must never be conflated with zero affected rows" % (rowcount,)
        )


class TestConnectionSetup(_ContentionTestBase):
    def test_two_connections_without_busy_retry(self):
        self.assertEqual(len(self._conns), 2)
        self.assertIsNot(self.writer, self.competitor)
        self.assertEqual(self.state(self.writer), self.state(self.competitor))


class TestLiveWriterContention(_ContentionTestBase):
    """One connection holds an uncommitted CAS; the competing CAS must get BUSY."""

    def _run(self, sql, initial, target, writer_outcome, expected_retry_rowcount):
        self.seed(TARGET_ID, initial, resumable=1, seed=11)
        self.seed(OTHER_ID, initial, resumable=1, seed=12)
        baseline = self.state(self.competitor)

        # Writer opens the CAS transition and holds it uncommitted.
        self.writer.execute("BEGIN")
        self.assertEqual(self.run_sql(self.writer, sql), 1)
        self.assertTrue(self.writer.in_transaction)
        self.assertEqual(self.status_of(self.writer, TARGET_ID), target)

        # Competitor still reads the committed, stale-but-eligible state...
        self.assertFalse(self.competitor.in_transaction)
        self.assertEqual(self.status_of(self.competitor, TARGET_ID), initial)
        self.assertEqual(self.state(self.competitor), baseline)

        # ...yet its identical CAS fails with BUSY instead of reporting a rowcount.
        kind = self.expect_busy(self.competitor, sql)
        # A live write lock is plain BUSY, not a stale-snapshot condition.
        self.assertNotEqual(kind, KIND_BUSY_SNAPSHOT)
        self.assertFalse(self.competitor.in_transaction)
        self.assertEqual(self.state(self.competitor), baseline, "failed call wrote data")
        self.assertTrue(self.writer.in_transaction)

        self.writer.execute(writer_outcome)
        self.assertFalse(self.writer.in_transaction)

        # Exactly one explicit retry on the competitor, no busy handler.
        self.assertEqual(self.run_sql(self.competitor, sql), expected_retry_rowcount)
        self.assertFalse(self.competitor.in_transaction)

        expected = self.expected_after(baseline, target)
        for conn in (self.competitor, self.writer):
            final = self.state(conn)
            self.assert_only_target_status_changed(baseline, final, target)
            self.assertEqual(final, expected)

    def test_pause_busy_then_retry_sees_zero_after_commit(self):
        self._run(self.pause_sql, "downloading", "paused", "COMMIT", 0)

    def test_resume_busy_then_retry_sees_zero_after_commit(self):
        self._run(self.resume_sql, "paused", "queued", "COMMIT", 0)

    def test_pause_busy_is_not_ineligibility_after_rollback(self):
        self._run(self.pause_sql, "downloading", "paused", "ROLLBACK", 1)

    def test_resume_busy_is_not_ineligibility_after_rollback(self):
        self._run(self.resume_sql, "paused", "queued", "ROLLBACK", 1)


class TestStaleSnapshotContention(_ContentionTestBase):
    """Bounded WAL scenario: CAS inside a stale read snapshot must fail with BUSY."""

    def _run(self, sql, initial, target):
        self.seed(TARGET_ID, initial, resumable=1, seed=21)
        self.seed(OTHER_ID, initial, resumable=1, seed=22)
        baseline = self.state(self.writer)

        # Competitor pins a read snapshot that shows the eligible state.
        self.competitor.execute("BEGIN")
        self.assertEqual(self.status_of(self.competitor, TARGET_ID), initial)
        self.assertTrue(self.competitor.in_transaction)

        # Writer commits the transition (autocommit) while that snapshot is open.
        self.assertEqual(self.run_sql(self.writer, sql), 1)
        self.assertFalse(self.writer.in_transaction)
        expected = self.expected_after(baseline, target)
        self.assertEqual(self.state(self.writer), expected)

        # Snapshot isolation: competitor still sees the stale, eligible row.
        self.assertEqual(self.status_of(self.competitor, TARGET_ID), initial)
        self.assertEqual(self.state(self.competitor), baseline)

        # Upgrading the stale snapshot to a writer fails in the BUSY family.
        # SQLITE_BUSY_SNAPSHOT is recognised when exposed but not required.
        kind = self.expect_busy(self.competitor, sql)
        self.assertIn(kind, (KIND_BUSY_SNAPSHOT, KIND_BUSY, KIND_BUSY_UNCLASSIFIED))

        # SQLite may or may not have rolled back automatically; end it explicitly.
        if self.competitor.in_transaction:
            self.competitor.execute("ROLLBACK")
        self.assertFalse(self.competitor.in_transaction)
        self.assertEqual(self.state(self.writer), expected, "failed call wrote data")

        # Exactly one explicit retry on a fresh snapshot observes the CAS as spent.
        self.assertEqual(self.run_sql(self.competitor, sql), 0)
        self.assertFalse(self.competitor.in_transaction)

        for conn in (self.competitor, self.writer):
            final = self.state(conn)
            self.assert_only_target_status_changed(baseline, final, target)
            self.assertEqual(final, expected)

    def test_pause_stale_snapshot_busy_then_retry_sees_zero(self):
        self._run(self.pause_sql, "downloading", "paused")

    def test_resume_stale_snapshot_busy_then_retry_sees_zero(self):
        self._run(self.resume_sql, "paused", "queued")


if __name__ == "__main__":
    unittest.main()
