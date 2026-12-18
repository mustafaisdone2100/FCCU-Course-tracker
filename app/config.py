import json
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

# On Vercel serverless, filesystem outside /tmp is read-only
if os.environ.get("VERCEL"):
    DATA_DIR = Path("/tmp")
    DB_PATH = Path("/tmp/tracker.db")
else:
    DATA_DIR = BASE_DIR / "data"
    DATA_DIR.mkdir(exist_ok=True)
    DB_PATH = DATA_DIR / "tracker.db"

# Empower SIS Settings
EMPOWER_BASE_URL = "https://mysis-fccollege.empower-xl.com"
EMPOWER_CATALOG_URL = f"{EMPOWER_BASE_URL}/fusebox.cfm?fuseaction=CourseCatalog&rpt=1"
EMPOWER_GET_LIST_URL = f"{EMPOWER_BASE_URL}/cfcs/courseCatalog.cfc?method=GetList"

DEFAULT_TERM = "2027SP"
SUPPORTED_TERMS = [
    {"id": "2027SP", "name": "Spring 2027 (Undergraduate)", "is_primary": True},
    {"id": "2026FA", "name": "Fall 2026 (Test Mode)", "is_primary": False},
]

# Durable storage: Postgres URL used to back up the SQLite database (see app/persistence.py).
# Render's free disk is wiped on every deploy/restart, so without this subscriptions are lost.
def _clean_database_url(raw: str) -> str:
    """Undo common copy-paste mistakes: surrounding quotes/spaces and a leading `psql` command."""
    value = (raw or "").strip().strip("'\"").strip()
    if value.lower().startswith("psql "):
        value = value[5:].strip().strip("'\"").strip()
    return value


DATABASE_URL = _clean_database_url(os.environ.get("DATABASE_URL") or "")
# Routine backups (seat data, history, email log) run once an hour so the Neon database can sleep
# between them: Neon counts compute hours whenever it is awake and only sleeps after 5 idle minutes,
# so frequent uploads would keep it awake 24/7 and use up the free plan's monthly hours.
# Alert and settings changes are still backed up immediately.
SNAPSHOT_INTERVAL_SECONDS = max(300, int(os.environ.get("SNAPSHOT_INTERVAL_SECONDS", "3600") or 3600))

# Optional backup window (dates in Pakistan time, inclusive), e.g. BACKUP_WINDOW_START=2027-01-11 and
# BACKUP_WINDOW_END=2027-01-29. Outside the window the site never uploads to Postgres, so Neon's free
# compute hours are only spent when it matters (e.g. during add/drop). The saved backup is still
# loaded if the site restarts. Leave both unset to back up all the time.
BACKUP_WINDOW_START = (os.environ.get("BACKUP_WINDOW_START") or "").strip()
BACKUP_WINDOW_END = (os.environ.get("BACKUP_WINDOW_END") or "").strip()

# Email alert throttle. Default 0 = OFF: every time a full section opens again the student gets
# another email, so a student who missed the first seat hears about the next one. Set e.g. 10 on
# Render to cap repeat emails per section per student (helps stay under the email provider's daily limit).
ALERT_COOLDOWN_MINUTES = max(0, int(os.environ.get("ALERT_COOLDOWN_MINUTES", "0") or 0))

# Password for admin-only pages (the list of all students' alerts and the email log).
# These views show student email addresses, so they stay locked until this is set on Render.
ADMIN_PASSWORD = (os.environ.get("ADMIN_PASSWORD") or "").strip()

# Admin change summary: one email every ADMIN_DIGEST_MINUTES to ADMIN_EMAIL listing seats freed,
# sections that became full, new / removed sections and instructor changes (only when something changed).
ADMIN_EMAIL = (os.environ.get("ADMIN_EMAIL") or "").strip().strip("'\"")
ADMIN_DIGEST_MINUTES = max(5, int(os.environ.get("ADMIN_DIGEST_MINUTES", "15") or 15))

# Registration & Add/Drop Deadlines (PKT UTC+05:00) for Doomsday Clock
_DEFAULT_DEADLINES = [
    {
        "id": "registration_close",
        "label": "REGISTRATION ENDS IN",
        "sublabel": "Closes 18 Dec • Add/Drop opens 11 Jan",
        "target_iso": "2026-12-18T23:59:59+05:00",
    },
    {
        "id": "add_drop_open",
        "label": "ADD-DROP BEGINS IN",
        "sublabel": "Opens 11 Jan • Closes 29 Jan",
        "target_iso": "2027-01-11T09:00:00+05:00",
    },
    {
        "id": "add_drop_close",
        "label": "ADD-DROP ENDS IN",
        "sublabel": "Final deadline 29 Jan",
        "target_iso": "2027-01-29T23:59:59+05:00",
    },
]

def _load_deadlines():
    raw = os.environ.get("REGISTRATION_DEADLINES_JSON", "").strip()
    if not raw:
        return _DEFAULT_DEADLINES
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list) and all(
            isinstance(d, dict) and "label" in d and "target_iso" in d for d in parsed
        ):
            return parsed
    except Exception:
        pass
    return _DEFAULT_DEADLINES

REGISTRATION_DEADLINES = _load_deadlines()

# Polling configuration
DEFAULT_POLL_INTERVAL_SECONDS = 30
REQUEST_TIMEOUT_SECONDS = 35

# Server config
SERVER_HOST = os.environ.get("HOST", "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1")
SERVER_PORT = int(os.environ.get("PORT", "8000"))

# External Notifications (Mobile alerts when computer is closed)
DISCORD_WEBHOOK_URL = os.environ.get("DISCORD_WEBHOOK_URL", "")
TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "")

# Email Alert Configuration (Gmail SMTP, Resend API, Brevo API)
SMTP_HOST = os.environ.get("SMTP_HOST", "smtp.gmail.com").strip()
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587").strip()) if os.environ.get("SMTP_PORT") else 587
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASSWORD = os.environ.get("SMTP_PASSWORD", "").replace(" ", "").strip()
SMTP_FROM_NAME = os.environ.get("SMTP_FROM_NAME", "FCCU Course Tracker").strip()
RESEND_API_KEY = (
    os.environ.get("RESEND_API_KEY")
    or os.environ.get("resend_api_key")
    or os.environ.get("RESEND_KEY")
    or os.environ.get("RESEND_TOKEN")
    or os.environ.get("RESEND_API_TOKEN")
    or ""
).strip().strip("'\"")
RESEND_FROM_EMAIL = (os.environ.get("RESEND_FROM_EMAIL") or "onboarding@resend.dev").strip().strip("'\"")
BREVO_API_KEY = (
    os.environ.get("BREVO_API_KEY")
    or os.environ.get("brevo_api_key")
    or os.environ.get("BRAVO_API_KEY")
    or os.environ.get("bravo_api_key")
    or os.environ.get("BREVO_KEY")
    or os.environ.get("BRAVO_KEY")
    or os.environ.get("BREVO_TOKEN")
    or os.environ.get("BRAVO_TOKEN")
    or os.environ.get("BREVO_API_TOKEN")
    or os.environ.get("BRAVO_API_TOKEN")
    or ""
).strip().strip("'\"")
BREVO_SENDER_EMAIL = (
    os.environ.get("BREVO_SENDER_EMAIL")
    or os.environ.get("BRAVO_SENDER_EMAIL")
    or os.environ.get("brevo_sender_email")
    or os.environ.get("bravo_sender_email")
    or ""
).strip().strip("'\"") or SMTP_USER
IS_RENDER = bool(os.environ.get("RENDER"))

# Auto-detect if user entered Resend API key into SMTP_PASSWORD field
if not RESEND_API_KEY and SMTP_PASSWORD.startswith("re_"):
    RESEND_API_KEY = SMTP_PASSWORD
    SMTP_PASSWORD = ""

# Auto-detect if user entered Brevo API key into SMTP_PASSWORD field
if not BREVO_API_KEY and SMTP_PASSWORD.startswith("xkeysib-"):
    BREVO_API_KEY = SMTP_PASSWORD
    SMTP_PASSWORD = ""

PUBLIC_BASE_URL = (
    os.environ.get("PUBLIC_BASE_URL")
    or os.environ.get("RENDER_EXTERNAL_URL")
    or "https://fccu-course-tracker.onrender.com"
).strip().rstrip("/")

UNSUBSCRIBE_SECRET = (
    os.environ.get("UNSUBSCRIBE_SECRET")
    or RESEND_API_KEY
    or BREVO_API_KEY
    or SMTP_PASSWORD
    or "fccu-seat-command-unsub-secret-2027"
).strip()





