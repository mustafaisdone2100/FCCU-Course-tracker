"""
Durable storage for the SQLite database on hosts with a throwaway disk (Render free tier).

Render wipes the local filesystem on every deploy and restart, which deletes
data/tracker.db and with it every student's email subscription. When DATABASE_URL
points at a Postgres database (Neon, Supabase, Render Postgres...), this module:

  * restores the latest snapshot of tracker.db from Postgres on startup, before init_db()
  * uploads a fresh gzip snapshot whenever something important changes
    (subscriptions, settings), every SNAPSHOT_INTERVAL_SECONDS while data changes,
    and once more on shutdown.

All existing SQL keeps running on SQLite unchanged. Without DATABASE_URL this is a no-op.
"""

import gzip
import hashlib
import logging
import os
import sqlite3
import tempfile
import threading
from pathlib import Path
from typing import Optional

from app.config import DATABASE_URL, DB_PATH, SNAPSHOT_INTERVAL_SECONDS

logger = logging.getLogger("fccu.persistence")

_SNAPSHOT_ROW_ID = 1

_lock = threading.Lock()
_wake = threading.Event()
_stop = threading.Event()
_worker: Optional[threading.Thread] = None

# Uploading is only allowed once we know Postgres was read successfully, so a
# temporary connection failure at boot can never overwrite good data with an empty DB.
_upload_allowed = False
_last_uploaded_hash: Optional[str] = None
_last_error: Optional[str] = None
_last_saved_at: Optional[str] = None
_snapshot_bytes: int = 0


def is_enabled() -> bool:
    return bool(DATABASE_URL)


def _connect():
    import psycopg  # imported lazily so local dev without Postgres doesn't need it

    return psycopg.connect(DATABASE_URL, connect_timeout=15, autocommit=True)


def _ensure_table(conn) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS fccu_tracker_snapshot (
            id INTEGER PRIMARY KEY,
            data BYTEA NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )


def restore_from_remote(attempts: int = 3) -> None:
    """Download the latest snapshot into DB_PATH. Call before init_db()."""
    global _upload_allowed, _last_uploaded_hash, _last_error

    if not is_enabled():
        if os.environ.get("RENDER"):
            logger.warning(
                "DATABASE_URL is not set: subscriptions are stored on Render's temporary disk "
                "and will be LOST on the next deploy or restart."
            )
        return

    for attempt in range(1, attempts + 1):
        try:
            with _connect() as conn:
                _ensure_table(conn)
                row = conn.execute(
                    "SELECT data, sha256 FROM fccu_tracker_snapshot WHERE id = %s",
                    (_SNAPSHOT_ROW_ID,),
                ).fetchone()

            if row is None:
                logger.info("No saved snapshot in Postgres yet; starting with a fresh database.")
            else:
                raw = gzip.decompress(bytes(row[0]))
                db_path = Path(DB_PATH)
                db_path.parent.mkdir(parents=True, exist_ok=True)
                for suffix in ("-wal", "-shm"):
                    Path(str(db_path) + suffix).unlink(missing_ok=True)
                tmp = db_path.with_suffix(".restore")
                tmp.write_bytes(raw)
                os.replace(tmp, db_path)
                _last_uploaded_hash = row[1]
                logger.info(f"Restored database snapshot from Postgres ({len(raw):,} bytes).")

            _upload_allowed = True
            _last_error = None
            return
        except Exception as e:
            _last_error = f"Restore failed: {e}"
            logger.error(f"Snapshot restore attempt {attempt}/{attempts} failed: {e}")
            if attempt < attempts:
                _stop.wait(3 * attempt)

    logger.error(
        "Could not read the saved snapshot from Postgres. Uploads are DISABLED for this run "
        "so the saved data is not overwritten. Check DATABASE_URL and restart the service."
    )


def _dump_sqlite() -> bytes:
    """Take a consistent copy of the live SQLite database (safe while it is being written)."""
    fd, tmp_name = tempfile.mkstemp(suffix=".db", dir=str(Path(DB_PATH).parent))
    os.close(fd)
    try:
        src = sqlite3.connect(str(DB_PATH), timeout=15.0)
        dst = sqlite3.connect(tmp_name)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        return Path(tmp_name).read_bytes()
    finally:
        Path(tmp_name).unlink(missing_ok=True)


def save_now() -> bool:
    """Upload a snapshot if the database changed since the last upload. Returns True on upload."""
    global _last_uploaded_hash, _last_error, _last_saved_at, _snapshot_bytes

    if not is_enabled() or not _upload_allowed:
        return False

    with _lock:
        try:
            raw = _dump_sqlite()
            digest = hashlib.sha256(raw).hexdigest()
            if digest == _last_uploaded_hash:
                return False
            compressed = gzip.compress(raw, compresslevel=6)
            with _connect() as conn:
                _ensure_table(conn)
                row = conn.execute(
                    """
                    INSERT INTO fccu_tracker_snapshot (id, data, sha256, size_bytes, updated_at)
                    VALUES (%s, %s, %s, %s, NOW())
                    ON CONFLICT (id) DO UPDATE SET
                        data = EXCLUDED.data,
                        sha256 = EXCLUDED.sha256,
                        size_bytes = EXCLUDED.size_bytes,
                        updated_at = EXCLUDED.updated_at
                    RETURNING updated_at
                    """,
                    (_SNAPSHOT_ROW_ID, compressed, digest, len(raw)),
                ).fetchone()
            _last_uploaded_hash = digest
            _last_error = None
            _last_saved_at = row[0].isoformat() if row and row[0] else None
            _snapshot_bytes = len(compressed)
            logger.info(f"Saved database snapshot to Postgres ({len(compressed):,} bytes gzipped).")
            return True
        except Exception as e:
            _last_error = f"Save failed: {e}"
            logger.error(f"Failed to save database snapshot: {e}")
            return False


def request_save() -> None:
    """Ask the background worker to save soon (call after subscription/settings changes)."""
    if is_enabled():
        _wake.set()


def _worker_loop() -> None:
    while not _stop.is_set():
        _wake.wait(timeout=SNAPSHOT_INTERVAL_SECONDS)
        if _stop.is_set():
            break
        _wake.clear()
        save_now()


def start() -> None:
    global _worker
    if not is_enabled() or _worker is not None:
        return
    _stop.clear()
    _worker = threading.Thread(target=_worker_loop, name="db-snapshot", daemon=True)
    _worker.start()
    request_save()  # make sure Postgres has a copy right after boot


def stop() -> None:
    """Stop the worker and upload a final snapshot (called on shutdown / redeploy)."""
    global _worker
    if not is_enabled():
        return
    _stop.set()
    _wake.set()
    if _worker is not None:
        _worker.join(timeout=10)
        _worker = None
    save_now()


def status() -> dict:
    return {
        "enabled": is_enabled(),
        "upload_allowed": _upload_allowed,
        "last_saved_at": _last_saved_at,
        "snapshot_bytes_gzipped": _snapshot_bytes,
        # Full error text stays in the server logs (it can include the database host).
        "healthy": _last_error is None,
        "interval_seconds": SNAPSHOT_INTERVAL_SECONDS,
    }
