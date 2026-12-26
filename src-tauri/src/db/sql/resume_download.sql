-- DB-01 resume_download
-- Contract: single standalone UPDATE, sole named parameter :id.
-- Transition: downloads.status exactly 'paused' -> 'queued' (compare-and-set on status,
-- BINARY collation, so no case/whitespace variants match), only when resumable = 1.
-- Never sets 'downloading'; only the scheduler promotes queued rows. Target row only.
-- Writes no other value: segments, byte offsets, ETag/Last-Modified, progress and every other
-- downloads column are left untouched. No stale or terminal state is ever a source or target.
-- Rows affected: 1 on transition, 0 for any other state, resumable other than 1, unknown id,
-- or repeated call.
--
-- NOT enforced here: this statement performs no worker-quiescence check and no source
-- fingerprint validation (URL, ETag/Last-Modified, stage file identity). It has no caller yet;
-- the pending caller may use it only on verified metadata, inside its own transaction.
UPDATE downloads
SET status = 'queued'
WHERE id = :id
  AND status = 'paused'
  AND resumable = 1;
