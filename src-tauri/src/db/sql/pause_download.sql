-- DB-01 pause_download
-- Contract: single standalone UPDATE, sole named parameter :id.
-- Transition: downloads.status exactly 'downloading' -> 'paused' (compare-and-set on status,
-- BINARY collation, so no case/whitespace variants match). Target row only.
-- Writes no other value: segments, byte offsets, ETag/Last-Modified, progress and every other
-- downloads column are left untouched. No stale or terminal state is ever a source or target.
-- Rows affected: 1 on transition, 0 for any other state, unknown id, or repeated call.
--
-- NOT enforced here: this statement performs no worker-quiescence check and no source
-- fingerprint validation. It has no caller yet; the pending caller may use it only on verified
-- metadata, after proving all segment workers are stopped and current_byte is flushed, inside
-- its own transaction.
UPDATE downloads
SET status = 'paused'
WHERE id = :id
  AND status = 'downloading';
