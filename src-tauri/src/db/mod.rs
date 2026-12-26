//! SQLite WAL persistence for downloads and segments (DB-01, Milestone A).
//!
//! Uses the frozen schema `src-tauri/migrations/0001_init.sql` verbatim (its
//! `PRAGMA` lines are applied explicitly per connection, because pragmas are
//! connection state) and the reviewed transition statements in `db/sql/`:
//! `pause_download.sql` (`downloading -> paused`) and `resume_download.sql`
//! (`paused -> queued`, only when `resumable = 1`). Their documented caller
//! obligations are met by the download manager: pause runs only after every
//! segment worker has stopped and the payload was synced and its offsets
//! flushed; resume only re-queues, and source/stage identity is re-verified
//! when the scheduler starts the job.
//!
//! What is persisted: URL (required to resume after a restart; userinfo is
//! rejected before it ever gets here), file name, folder, sizes, the strong
//! ETag, segment offsets and status. Never persisted: request headers,
//! cookies or credentials. `headers_json` stays `NULL`, except for the
//! constant, non-secret [`BROWSER_SESSION_MARKER`] on a row created from an
//! authorized browser hand-off (QA-02), cleared on completion.
//!
//! Durability: WAL with `synchronous = FULL`; offsets are written only after
//! the payload's `sync_data`, so a stored `current_byte` never runs ahead of
//! data on disk.

use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use rusqlite::{named_params, params, Connection, OptionalExtension, Row};

const MIGRATION: &str = include_str!("../../migrations/0001_init.sql");
const PAUSE_SQL: &str = include_str!("sql/pause_download.sql");
const RESUME_SQL: &str = include_str!("sql/resume_download.sql");

pub type DbResult<T> = Result<T, rusqlite::Error>;

/// Constant `headers_json` value meaning "this row's requests need the
/// in-memory browser authorization of its hand-off". Contains no request
/// data, cookie, header or anything derived from one.
pub const BROWSER_SESSION_MARKER: &str = "{\"browserSession\":\"required\"}";

/// `segments.state` values from the frozen schema.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegmentState {
    Idle,
    Active,
    Completed,
    Error,
}

impl SegmentState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Active => "active",
            Self::Completed => "completed",
            Self::Error => "error",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "active" => Self::Active,
            "completed" => Self::Completed,
            "error" => Self::Error,
            _ => Self::Idle,
        }
    }
}

/// One `segments` row. `current` is the next byte to fetch; `end` is
/// inclusive; the segment is complete once `current > end`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SegmentRow {
    pub index: u32,
    pub start: u64,
    pub current: u64,
    pub end: u64,
    pub state: SegmentState,
}

impl SegmentRow {
    pub fn fresh(index: u32, start: u64, end: u64) -> Self {
        Self {
            index,
            start,
            current: start,
            end,
            state: SegmentState::Idle,
        }
    }

    pub fn is_complete(&self) -> bool {
        self.current > self.end
    }

    /// Bytes of this segment already on disk.
    pub fn done_bytes(&self) -> u64 {
        self.current.min(self.end.saturating_add(1)).saturating_sub(self.start)
    }
}

/// One `downloads` row (the columns Milestone A reads or writes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadRow {
    pub id: String,
    pub url: String,
    pub page_url: Option<String>,
    pub file_name: String,
    pub save_dir: String,
    pub category: String,
    pub engine_kind: String,
    pub status: String,
    pub total_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub resumable: bool,
    pub max_connections: u32,
    pub speed_limit_bps: u64,
    pub queue_id: String,
    pub expected_checksum: Option<String>,
    pub computed_checksum: Option<String>,
    pub etag: Option<String>,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

const DOWNLOAD_COLUMNS: &str = "id, url, page_url, file_name, save_dir, category, engine_kind, \
     status, total_bytes, downloaded_bytes, resumable, max_connections, speed_limit_bps, \
     queue_id, expected_checksum, computed_checksum, etag, error_message, created_at, completed_at";

fn to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn to_u64(value: i64) -> u64 {
    u64::try_from(value).unwrap_or(0)
}

fn download_from_row(row: &Row<'_>) -> DbResult<DownloadRow> {
    Ok(DownloadRow {
        id: row.get(0)?,
        url: row.get(1)?,
        page_url: row.get(2)?,
        file_name: row.get(3)?,
        save_dir: row.get(4)?,
        category: row.get(5)?,
        engine_kind: row.get(6)?,
        status: row.get(7)?,
        total_bytes: row.get::<_, Option<i64>>(8)?.map(to_u64),
        downloaded_bytes: to_u64(row.get(9)?),
        resumable: row.get::<_, i64>(10)? == 1,
        max_connections: u32::try_from(row.get::<_, i64>(11)?).unwrap_or(8),
        speed_limit_bps: to_u64(row.get(12)?),
        queue_id: row.get(13)?,
        expected_checksum: row.get(14)?,
        computed_checksum: row.get(15)?,
        etag: row.get(16)?,
        error_message: row.get(17)?,
        created_at: row.get(18)?,
        completed_at: row.get(19)?,
    })
}

fn segment_from_row(row: &Row<'_>) -> DbResult<SegmentRow> {
    Ok(SegmentRow {
        index: u32::try_from(row.get::<_, i64>(0)?).unwrap_or(0),
        start: to_u64(row.get(1)?),
        current: to_u64(row.get(2)?),
        end: to_u64(row.get(3)?),
        state: SegmentState::parse(&row.get::<_, String>(4)?),
    })
}

/// The single app-wide SQLite connection (serialized by a mutex; every
/// statement is short and no lock is held across an `.await`).
pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    /// Opens (creating if needed) the database file and applies the frozen
    /// migration. The parent directory must exist.
    pub fn open(path: &Path) -> DbResult<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(rusqlite::Error::InvalidQuery);
        }
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;")?;
        conn.execute_batch(&migration_without_pragmas())?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Startup crash recovery: nothing can be running yet. Resumable jobs that
    /// were transferring or verifying become `paused` (the user resumes them,
    /// QA-01); non-resumable ones become `failed`; `active` segments `idle`.
    pub fn recover_interrupted(&self) -> DbResult<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE downloads SET status = 'paused' \
             WHERE status IN ('downloading', 'verifying') AND resumable = 1",
            [],
        )?;
        tx.execute(
            "UPDATE downloads SET status = 'failed', error_message = 'Interrupted' \
             WHERE status IN ('probing', 'downloading', 'verifying', 'merging')",
            [],
        )?;
        tx.execute("UPDATE segments SET state = 'idle' WHERE state = 'active'", [])?;
        tx.commit()
    }

    pub fn insert_download(&self, row: &DownloadRow, segments: &[SegmentRow]) -> DbResult<()> {
        self.insert_download_with(row, segments, None)
    }

    /// QA-02: a multipart row created from an explicitly authorized browser
    /// hand-off. Only the constant, non-secret [`BROWSER_SESSION_MARKER`] is
    /// stored (never a cookie, header or value derived from one), so a run
    /// without the in-memory credential (restart, expiry) fails closed
    /// instead of fetching unauthenticated. Cleared on completion.
    pub fn insert_download_requiring_browser_session(
        &self,
        row: &DownloadRow,
        segments: &[SegmentRow],
    ) -> DbResult<()> {
        self.insert_download_with(row, segments, Some(BROWSER_SESSION_MARKER))
    }

    /// `true` when the row needs the in-memory browser authorization of its
    /// hand-off (any non-NULL `headers_json` is treated that way: fail closed).
    pub fn requires_browser_session(&self, id: &str) -> DbResult<bool> {
        let conn = self.lock();
        conn.query_row(
            "SELECT headers_json IS NOT NULL FROM downloads WHERE id = ?1",
            params![id],
            |row| row.get::<_, bool>(0),
        )
        .optional()
        .map(|value| value.unwrap_or(false))
    }

    fn insert_download_with(
        &self,
        row: &DownloadRow,
        segments: &[SegmentRow],
        marker: Option<&str>,
    ) -> DbResult<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO downloads (id, url, page_url, file_name, save_dir, category, engine_kind, \
             status, total_bytes, downloaded_bytes, resumable, max_connections, speed_limit_bps, \
             queue_id, expected_checksum, computed_checksum, media_format_id, headers_json, etag, \
             last_modified, error_message, created_at, completed_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, NULL, NULL, \
             ?18, ?16, NULL, NULL, ?17, NULL)",
            params![
                row.id,
                row.url,
                row.page_url,
                row.file_name,
                row.save_dir,
                row.category,
                row.engine_kind,
                row.status,
                row.total_bytes.map(to_i64),
                to_i64(row.downloaded_bytes),
                i64::from(row.resumable),
                i64::from(row.max_connections),
                to_i64(row.speed_limit_bps),
                row.queue_id,
                row.expected_checksum,
                row.etag,
                row.created_at,
                marker,
            ],
        )?;
        insert_segments(&tx, &row.id, segments)?;
        tx.commit()
    }

    /// Milestone B: a media row (`hls_dash` / `ytdlp`) with its selected
    /// `media_format_id`, no segments, unknown size, not resumable.
    pub fn insert_media_download(&self, row: &DownloadRow, media_format_id: &str) -> DbResult<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO downloads (id, url, page_url, file_name, save_dir, category, engine_kind, \
             status, total_bytes, downloaded_bytes, resumable, max_connections, speed_limit_bps, \
             queue_id, expected_checksum, computed_checksum, media_format_id, headers_json, etag, \
             last_modified, error_message, created_at, completed_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, 0, 0, ?9, 0, ?10, NULL, NULL, ?11, \
             NULL, NULL, NULL, NULL, ?12, NULL)",
            params![
                row.id,
                row.url,
                row.page_url,
                row.file_name,
                row.save_dir,
                row.category,
                row.engine_kind,
                row.status,
                i64::from(row.max_connections),
                row.queue_id,
                media_format_id,
                row.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn media_format_id(&self, id: &str) -> DbResult<Option<String>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT media_format_id FROM downloads WHERE id = ?1",
            params![id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map(Option::flatten)
    }

    /// Media restart: progress back to zero, size unknown, no segments.
    pub fn reset_media_job(&self, id: &str) -> DbResult<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE downloads SET total_bytes = NULL, downloaded_bytes = 0, resumable = 0 WHERE id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM segments WHERE download_id = ?1", params![id])?;
        tx.commit()
    }

    pub fn get_download(&self, id: &str) -> DbResult<Option<DownloadRow>> {
        let conn = self.lock();
        conn.query_row(
            &format!("SELECT {DOWNLOAD_COLUMNS} FROM downloads WHERE id = ?1"),
            params![id],
            download_from_row,
        )
        .optional()
    }

    pub fn list_downloads(&self) -> DbResult<Vec<DownloadRow>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!(
            "SELECT {DOWNLOAD_COLUMNS} FROM downloads ORDER BY created_at, rowid"
        ))?;
        let rows = stmt.query_map([], download_from_row)?;
        rows.collect()
    }

    pub fn segments(&self, id: &str) -> DbResult<Vec<SegmentRow>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT segment_index, start_byte, current_byte, end_byte, state FROM segments \
             WHERE download_id = ?1 ORDER BY segment_index",
        )?;
        let rows = stmt.query_map(params![id], segment_from_row)?;
        rows.collect()
    }

    /// Queues with at least one `queued` row, in a stable order.
    pub fn queues_with_queued(&self) -> DbResult<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT queue_id FROM downloads WHERE status = 'queued' ORDER BY queue_id",
        )?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect()
    }

    pub fn queued_ids(&self, queue_id: &str) -> DbResult<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id FROM downloads WHERE status = 'queued' AND queue_id = ?1 \
             ORDER BY created_at, rowid",
        )?;
        let rows = stmt.query_map(params![queue_id], |row| row.get(0))?;
        rows.collect()
    }

    pub fn queue_max_concurrent(&self, queue_id: &str) -> DbResult<Option<u32>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT max_concurrent FROM queues WHERE id = ?1",
            params![queue_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map(|value| value.map(|v| u32::try_from(v).unwrap_or(0)))
    }

    /// Scheduler promotion `queued -> downloading` (compare-and-set).
    pub fn promote_queued(&self, id: &str) -> DbResult<bool> {
        let conn = self.lock();
        let changed = conn.execute(
            "UPDATE downloads SET status = 'downloading', error_message = NULL \
             WHERE id = :id AND status = 'queued'",
            named_params! { ":id": id },
        )?;
        Ok(changed == 1)
    }

    /// `pause_download.sql`: `downloading -> paused`. Caller has quiesced the
    /// workers and flushed offsets (see module docs).
    pub fn pause_transition(&self, id: &str) -> DbResult<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let changed = tx.execute(PAUSE_SQL, named_params! { ":id": id })?;
        tx.commit()?;
        Ok(changed == 1)
    }

    /// `resume_download.sql`: `paused -> queued` when `resumable = 1`.
    pub fn resume_transition(&self, id: &str) -> DbResult<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let changed = tx.execute(RESUME_SQL, named_params! { ":id": id })?;
        tx.commit()?;
        Ok(changed == 1)
    }

    /// Generic compare-and-set status change; `error` replaces
    /// `error_message`.
    pub fn transition(
        &self,
        id: &str,
        from: &str,
        to: &str,
        error: Option<&str>,
    ) -> DbResult<bool> {
        let conn = self.lock();
        let changed = conn.execute(
            "UPDATE downloads SET status = :to, error_message = :error \
             WHERE id = :id AND status = :from",
            named_params! { ":id": id, ":from": from, ":to": to, ":error": error },
        )?;
        Ok(changed == 1)
    }

    /// Re-plans a job that has made no verified progress (fresh start or a
    /// reset after a checksum mismatch): replaces identity and all segments.
    pub fn reset_job(
        &self,
        id: &str,
        total: u64,
        etag: Option<&str>,
        resumable: bool,
        segments: &[SegmentRow],
    ) -> DbResult<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE downloads SET total_bytes = ?2, etag = ?3, resumable = ?4, \
             downloaded_bytes = 0 WHERE id = ?1",
            params![id, to_i64(total), etag, i64::from(resumable)],
        )?;
        tx.execute("DELETE FROM segments WHERE download_id = ?1", params![id])?;
        insert_segments(&tx, id, segments)?;
        tx.commit()
    }

    /// Upserts segment offsets and the aggregate byte count in one
    /// transaction (a split's shrunk victim and its new segment land together).
    pub fn save_progress(&self, id: &str, segments: &[SegmentRow], downloaded: u64) -> DbResult<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO segments (download_id, segment_index, start_byte, current_byte, \
                 end_byte, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                 ON CONFLICT(download_id, segment_index) DO UPDATE SET \
                 start_byte = excluded.start_byte, current_byte = excluded.current_byte, \
                 end_byte = excluded.end_byte, state = excluded.state",
            )?;
            for seg in segments {
                stmt.execute(params![
                    id,
                    i64::from(seg.index),
                    to_i64(seg.start),
                    to_i64(seg.current),
                    to_i64(seg.end),
                    seg.state.as_str(),
                ])?;
            }
        }
        tx.execute(
            "UPDATE downloads SET downloaded_bytes = ?2 WHERE id = ?1",
            params![id, to_i64(downloaded)],
        )?;
        tx.commit()
    }

    /// `downloading|merging|verifying -> completed` with the published name.
    pub fn mark_completed(
        &self,
        id: &str,
        file_name: &str,
        computed_checksum: Option<&str>,
        total: u64,
        completed_at: i64,
    ) -> DbResult<bool> {
        let conn = self.lock();
        let changed = conn.execute(
            "UPDATE downloads SET status = 'completed', file_name = ?2, computed_checksum = ?3, \
             downloaded_bytes = ?4, completed_at = ?5, error_message = NULL, headers_json = NULL \
             WHERE id = ?1 AND status IN ('downloading', 'merging', 'verifying')",
            params![id, file_name, computed_checksum, to_i64(total), completed_at],
        )?;
        Ok(changed == 1)
    }

    pub fn set_speed_limit(&self, id: &str, bytes_per_sec: u64) -> DbResult<bool> {
        let conn = self.lock();
        let changed = conn.execute(
            "UPDATE downloads SET speed_limit_bps = ?2 WHERE id = ?1",
            params![id, to_i64(bytes_per_sec)],
        )?;
        Ok(changed == 1)
    }

    pub fn delete_download(&self, id: &str) -> DbResult<bool> {
        let conn = self.lock();
        // Segments go with it (ON DELETE CASCADE, foreign_keys = ON).
        let changed = conn.execute("DELETE FROM downloads WHERE id = ?1", params![id])?;
        Ok(changed == 1)
    }

    pub fn setting(&self, key: &str) -> DbResult<Option<String>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT value_json FROM settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
    }

    pub fn set_setting(&self, key: &str, value_json: &str) -> DbResult<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO settings (key, value_json) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![key, value_json],
        )?;
        Ok(())
    }
}

fn insert_segments(tx: &rusqlite::Transaction<'_>, id: &str, segments: &[SegmentRow]) -> DbResult<()> {
    let mut stmt = tx.prepare(
        "INSERT INTO segments (download_id, segment_index, start_byte, current_byte, end_byte, \
         state) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for seg in segments {
        stmt.execute(params![
            id,
            i64::from(seg.index),
            to_i64(seg.start),
            to_i64(seg.current),
            to_i64(seg.end),
            seg.state.as_str(),
        ])?;
    }
    Ok(())
}

/// The frozen migration minus its `PRAGMA` lines (applied per connection in
/// [`Store::open`]); every other statement is executed verbatim.
fn migration_without_pragmas() -> String {
    MIGRATION
        .lines()
        .filter(|line| !line.trim_start().to_ascii_uppercase().starts_with("PRAGMA"))
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests;
