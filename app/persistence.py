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
import re
import sqlite3
import tempfile
import threading
from pathlib import Path
from typing import Optional

from datetime import date, datetime, timedelta, timezone

from app.config import (
    BACKUP_WINDOW_END,
    BACKUP_WINDOW_START,
    DATABASE_URL,
    DB_PATH,
    SNAPSHOT_INTERVAL_SECONDS,
)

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
_problem: Optional[str] = None  # plain-language, password-free description shown in /api/status


def _redact(text: str) -> str:
    """Remove passwords from error text before it is logged."""
    out = str(text)
    try:
        from urllib.parse import urlsplit
        pw = urlsplit(DATABASE_URL).password
        if pw:
            out = out.replace(pw, "***")
    except Exception:
        pass
    out = re.sub(r"npg_[A-Za-z0-9]+", "npg_***", out)  # Neon passwords
    out = re.sub(r"(postgres(?:ql)?://[^:/@\s]+:)[^@\s]+@", r"\1***@", out)
    out = re.sub(r"(password\s*=\s*)\S+", r"\1***", out, flags=re.I)
    return out


def _format_problem() -> Optional[str]:
    """Explain an obviously malformed DATABASE_URL without connecting."""
    if not DATABASE_URL.lower().startswith(("postgresql://", "postgres://")):
        return ("DATABASE_URL is not in the right format: it must start with postgresql:// "
                "(copy the whole connection string from Neon's Connect button).")
    if "@" not in DATABASE_URL:
        return "DATABASE_URL is missing the user:password@host part. Copy the whole string from Neon again."
    return None


def _classify(error: Exception) -> str:
    msg = str(error).lower()
    if isinstance(error, ImportError) or "psycopg" in msg and "module" in msg:
        return "The database library is not installed. On Render: Manual Deploy > Clear build cache & deploy."
    if "password authentication failed" in msg:
        return "Neon rejected the username or password. Copy the connection string from Neon again (after a password reset, the old one stops working)."
    if "could not translate host name" in msg or "name or service not known" in msg:
        return "The database address in DATABASE_URL could not be found. Copy the string from Neon again; part of it may be missing."
    if "invalid connection option" in msg or "invalid dsn" in msg or "missing \"=\"" in msg:
        return "DATABASE_URL is not in the right format. It must start with postgresql:// and contain no spaces."
    if "does not exist" in msg:
        return "The database or user named in DATABASE_URL does not exist in Neon. Copy the string from Neon again."
    if "timeout" in msg or "timed out" in msg or "connection refused" in msg:
        return "Could not reach Neon (timed out). It will keep retrying every minute."
    return "Could not connect to the database. See the Render logs for details (passwords are hidden)."


def is_enabled() -> bool:
    return bool(DATABASE_URL)


_PKT = timezone(timedelta(hours=5))


def _parse_day(value: str) -> Optional[date]:
    try:
        return date.fromisoformat(value) if value else None
    except ValueError:
        logger.error(f"Ignoring invalid backup window date {value!r}; use YYYY-MM-DD.")
        return None


def window_active(now: Optional[datetime] = None) -> bool:
    """True when backups to Postgres are allowed today (Pakistan time). No window set = always."""
    start, end = _parse_day(BACKUP_WINDOW_START), _parse_day(BACKUP_WINDOW_END)
    if not start and not end:
        return True
    today = (now or datetime.now(timezone.utc)).astimezone(_PKT).date()
    if start and today < start:
        return False
    if end and today > end:
        return False
    return True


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
    global _upload_allowed, _last_uploaded_hash, _last_error, _problem

    if not is_enabled():
        if os.environ.get("RENDER"):
            logger.warning(
                "DATABASE_URL is not set: subscriptions are stored on Render's temporary disk "
                "and will be LOST on the next deploy or restart."
            )
        return

    _problem = _format_problem()
    if _problem:
        _last_error = _problem
        logger.error(f"Backup to Postgres is OFF: {_problem}")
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
            _problem = None
            return
        except Exception as e:
            _problem = _classify(e)
            _last_error = f"Restore failed: {_redact(e)}"
            logger.error(f"Snapshot restore attempt {attempt}/{attempts} failed: {_redact(e)}")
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
    global _last_uploaded_hash, _last_error, _last_saved_at, _snapshot_bytes, _problem

    if not is_enabled() or not _upload_allowed or not window_active():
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
            _problem = None
            _last_saved_at = row[0].isoformat() if row and row[0] else None
            _snapshot_bytes = len(compressed)
            logger.info(f"Saved database snapshot to Postgres ({len(compressed):,} bytes gzipped).")
            return True
        except Exception as e:
            _last_error = f"Save failed: {_redact(e)}"
            _problem = _classify(e)
            logger.error(f"Failed to save database snapshot: {_redact(e)}")
            return False


def request_save() -> None:
    """Ask the background worker to save soon (call after subscription/settings changes)."""
    if is_enabled():
        _wake.set()


def _try_late_connect() -> None:
    """
    The boot-time restore failed (e.g. Neon was asleep or timed out). Retry the connection; if
    Postgres turns out to hold no snapshot yet, there is nothing to overwrite, so backups start.
    If a snapshot does exist, keep uploads off: only a restart can safely restore it.
    """
    global _upload_allowed, _problem, _last_error
    if _format_problem():
        return
    try:
        with _connect() as conn:
            _ensure_table(conn)
            row = conn.execute(
                "SELECT 1 FROM fccu_tracker_snapshot WHERE id = %s", (_SNAPSHOT_ROW_ID,)
            ).fetchone()
        if row is None:
            _upload_allowed = True
            _problem = None
            _last_error = None
            logger.info("Connected to Postgres; no saved snapshot yet, so backups are now ON.")
        else:
            _problem = ("Connected now, but a saved backup exists that could not be loaded at startup. "
                        "Restart the service (Render: Manual Deploy) to load it.")
            logger.error(_problem)
    except Exception as e:
        _problem = _classify(e)
        _last_error = f"Retry failed: {_redact(e)}"
        logger.error(f"Postgres still unreachable: {_redact(e)}")


def _worker_loop() -> None:
    while not _stop.is_set():
        timeout = SNAPSHOT_INTERVAL_SECONDS if _upload_allowed else 60
        _wake.wait(timeout=timeout)
        if _stop.is_set():
            break
        _wake.clear()
        if not window_active():
            continue  # outside the backup window: don't contact Postgres at all
        if not _upload_allowed:
            _try_late_connect()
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
        "healthy": _last_error is None and (_upload_allowed or not is_enabled()),
        "problem": _problem,
        "backup_window": {
            "start": BACKUP_WINDOW_START or None,
            "end": BACKUP_WINDOW_END or None,
            "active_now": window_active(),
        },
        "paused_until_window": is_enabled() and not window_active(),
        "interval_seconds": SNAPSHOT_INTERVAL_SECONDS,
    }
