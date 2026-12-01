import asyncio
import csv
import html as html_lib
import io
import json
import logging
from typing import Optional, Dict, Any
import hmac
import time
from collections import defaultdict, deque
from fastapi import APIRouter, Depends, Query, HTTPException, Request
from fastapi.responses import HTMLResponse, Response, StreamingResponse

from app.config import (
    SUPPORTED_TERMS,
    DEFAULT_TERM,
    DEFAULT_POLL_INTERVAL_SECONDS,
    EMPOWER_CATALOG_URL,
    REGISTRATION_DEADLINES,
    IS_RENDER,
)
from app.database import (
    get_courses,
    get_stats,
    get_departments,
    get_alerts,
    toggle_watchlist,
    add_email_subscription,
    get_user_subscriptions,
    remove_email_subscription,
    get_removed_sections,
    get_app_setting,
    set_app_setting,
    get_email_log,
    count_email_log,
    get_all_subscriptions,
    get_instructor_changes,
)
from app import persistence
from app import digest
from app.email_service import (
    is_email_configured,
    get_email_provider,
    get_sender_status,
    send_welcome_email,
    dispatch_email_alert,
    verify_unsubscribe_token,
)
from app.tracker import tracker_manager


logger = logging.getLogger("fccu.api")
router = APIRouter(prefix="/api")

# ------------------------------------------------------------------
# Admin password (X-Admin-Key header) for pages that show student emails
# ------------------------------------------------------------------
_failed_admin_attempts: Dict[str, deque] = defaultdict(deque)
_ADMIN_MAX_FAILURES = 10
_ADMIN_FAILURE_WINDOW = 600  # seconds


def require_admin(request: Request) -> None:
    from app.config import ADMIN_PASSWORD

    if not ADMIN_PASSWORD:
        raise HTTPException(
            status_code=503,
            detail="Admin password not set. Add ADMIN_PASSWORD in Render > Environment, then redeploy.",
        )
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "?")).split(",")[0].strip()
    attempts = _failed_admin_attempts[ip]
    now = time.time()
    while attempts and now - attempts[0] > _ADMIN_FAILURE_WINDOW:
        attempts.popleft()
    if len(attempts) >= _ADMIN_MAX_FAILURES:
        raise HTTPException(status_code=429, detail="Too many wrong passwords. Try again in 10 minutes.")

    supplied = request.headers.get("x-admin-key", "")
    if not supplied or not hmac.compare_digest(supplied.encode("utf-8"), ADMIN_PASSWORD.encode("utf-8")):
        attempts.append(now)
        raise HTTPException(status_code=401, detail="Wrong admin password.")
    attempts.clear()

@router.get("/ping")
@router.head("/ping")
def api_ping():
    """Ultra-lightweight ping endpoint for uptime monitors."""
    return {"status": "ok"}

@router.get("/terms")
def list_terms():
    """Return available terms and primary default term."""
    return {
        "default": DEFAULT_TERM,
        "terms": SUPPORTED_TERMS
    }

@router.get("/config")
def get_client_config():
    """Return client configuration including registration deadlines and catalog URL."""
    send_welcome = get_app_setting("send_welcome_email", "true").lower() == "true"
    return {
        "default_term": DEFAULT_TERM,
        "poll_interval_seconds": DEFAULT_POLL_INTERVAL_SECONDS,
        "empower_catalog_url": EMPOWER_CATALOG_URL,
        "deadlines": REGISTRATION_DEADLINES,
        "send_welcome_email": send_welcome,
    }

@router.get("/admin/settings")
def get_admin_settings():
    """Retrieve persistent admin settings."""
    return {
        "send_welcome_email": get_app_setting("send_welcome_email", "true").lower() == "true"
    }

@router.post("/admin/settings", dependencies=[Depends(require_admin)])
def update_admin_settings(payload: Dict[str, Any]):
    """Update persistent admin settings (e.g., welcome email toggle)."""
    if "send_welcome_email" in payload:
        enabled = bool(payload["send_welcome_email"])
        set_app_setting("send_welcome_email", "true" if enabled else "false")
    return {
        "success": True,
        "send_welcome_email": get_app_setting("send_welcome_email", "true").lower() == "true"
    }

@router.get("/status")
def get_tracker_status():
    """Get current status of scraper and background polling."""
    err = tracker_manager.last_sync_error
    if err and len(err) > 150:
        err = err[:150] + "..."
    return {
        "active_term": tracker_manager.active_term,
        "is_running": tracker_manager.is_running,
        "is_refreshing": tracker_manager.is_refreshing,
        "poll_interval_seconds": tracker_manager.poll_interval,
        "last_sync_time": tracker_manager.last_sync_time,
        "last_sync_error": err,
        "active_listeners": len(tracker_manager._listeners),
        "persistence": persistence.status(),
    }

@router.get("/courses")
async def query_courses(
    term: str = Query(DEFAULT_TERM),
    search: Optional[str] = Query(None),
    dept: Optional[str] = Query(None),
    status: Optional[str] = Query("all"),
    level: Optional[str] = Query(None),
    watched_only: bool = Query(False),
    sort_by: str = Query("course_code")
):
    """Retrieve filtered list of courses for a term."""
    courses = await asyncio.to_thread(
        get_courses,
        term=term,
        search=search,
        dept=dept,
        status=status,
        level=level,
        watched_only=watched_only,
        sort_by=sort_by
    )

    # If database is empty (e.g. serverless cold start on Vercel), auto-sync from Empower
    if not courses and not search and not dept and (not status or status == "all") and (not level or level == "ALL") and not watched_only:
        logger.info(f"Database empty on request for {term}. Auto-syncing from Empower...")
        await tracker_manager.sync_term(term)
        courses = await asyncio.to_thread(
            get_courses,
            term=term,
            search=search,
            dept=dept,
            status=status,
            level=level,
            watched_only=watched_only,
            sort_by=sort_by
        )

    return {
        "term": term,
        "count": len(courses),
        "courses": courses
    }

@router.get("/departments")
async def query_departments(term: str = Query(DEFAULT_TERM)):
    """Retrieve list of departments and course numbers for the term."""
    depts = await asyncio.to_thread(get_departments, term=term)
    return {
        "term": term,
        "departments": depts
    }

@router.get("/stats")
async def query_stats(term: str = Query(DEFAULT_TERM)):
    """Get aggregate seat statistics for the term."""
    stats = await asyncio.to_thread(get_stats, term=term)
    return {
        "term": term,
        "stats": stats
    }

@router.get("/alerts")
async def query_alerts(term: Optional[str] = Query(None), limit: int = Query(50)):
    """Get recent seat opened / seat changed alerts."""
    alerts = await asyncio.to_thread(get_alerts, term=term, limit=limit)
    return {
        "alerts": alerts
    }

@router.get("/removed-sections")
async def query_removed_sections(
    term: str = Query(DEFAULT_TERM),
    search: Optional[str] = Query(None),
    dept: Optional[str] = Query(None),
    limit: int = Query(250)
):
    """Retrieve sections that were previously listed on Empower SIS but were removed or cancelled."""
    removed = await asyncio.to_thread(get_removed_sections, term=term, search=search, dept=dept, limit=limit)
    return {
        "term": term,
        "count": len(removed),
        "removed_sections": removed
    }

@router.get("/removed-sections/csv")
def download_removed_sections_csv(
    term: str = Query(DEFAULT_TERM),
    search: Optional[str] = Query(None),
    dept: Optional[str] = Query(None)
):
    """Download a CSV file containing all cancelled/removed sections for the term."""
    removed = get_removed_sections(term=term, search=search, dept=dept, limit=None)

    output = io.StringIO()
    writer = csv.writer(output, quoting=csv.QUOTE_MINIMAL)

    # Headers
    writer.writerow([
        "Term",
        "Department",
        "Course Code",
        "Section",
        "Course Title",
        "Credit Hours",
        "Former Instructor",
        "Classroom",
        "Previous Schedule",
        "Capacity",
        "Enrolled",
        "Date Removed",
        "Status / Reason"
    ])

    for r in removed:
        writer.writerow([
            r.get("term", term),
            r.get("dept", ""),
            r.get("course_code", ""),
            r.get("section", ""),
            r.get("title", ""),
            r.get("credit", "3.00"),
            r.get("instructor", "TBA"),
            r.get("classroom", "TBA"),
            r.get("schedule_raw", "TBA"),
            r.get("capacity", 0),
            r.get("enrolled", 0),
            r.get("removed_at", ""),
            r.get("reason", "Cancelled / Dropped from Empower SIS")
        ])

    csv_bytes = output.getvalue().encode("utf-8-sig")
    filename = f"FCCU_Removed_Sections_{term}.csv"

    return Response(
        content=csv_bytes,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-cache"
        }
    )

@router.get("/admin/digest")
def admin_digest_status():
    """Whether change summary emails are on, how often, and when the last one was sent."""
    return digest.status()

@router.post("/admin/digest/test", dependencies=[Depends(require_admin)])
async def admin_digest_test(minutes: int = Query(60, ge=5, le=1440)):
    """Send a test change summary covering the last N minutes to ADMIN_EMAIL right now."""
    from datetime import datetime, timedelta, timezone
    if not digest.is_enabled():
        raise HTTPException(status_code=400, detail="Set ADMIN_EMAIL on Render to receive change summaries.")
    until = datetime.now(timezone.utc)
    ok, detail, counts = await digest.send_digest(until - timedelta(minutes=minutes), until, test=True)
    return {
        "success": ok,
        "detail": detail,
        "sent_to": digest.masked_admin_email(),
        "minutes": minutes,
        "counts": counts,
    }

@router.get("/instructor-changes")
def list_instructor_changes(
    term: str = Query(DEFAULT_TERM),
    days: int = Query(14, ge=1, le=120),
    limit: int = Query(200, ge=1, le=500),
):
    """Sections whose instructor changed, became TBD, or was assigned (newest first)."""
    changes = get_instructor_changes(term, days=days, limit=limit)
    return {"term": term, "days": days, "count": len(changes), "changes": changes}

@router.post("/refresh")
async def trigger_refresh(term: str = Query(DEFAULT_TERM)):
    """Trigger an immediate scrape of Empower for the specified term."""
    if tracker_manager.is_refreshing:
        return {"status": "already_refreshing", "message": "A sync is already in progress"}
    
    tracker_manager.active_term = term
    result = await tracker_manager.sync_term(term)
    return result

@router.post("/watchlist/toggle")
def handle_toggle_watchlist(payload: Dict[str, str]):
    """Star or unstar a course."""
    uniqueness = payload.get("uniqueness")
    term = payload.get("term", DEFAULT_TERM)
    if not uniqueness:
        raise HTTPException(status_code=400, detail="Missing 'uniqueness'")
    
    is_watched = toggle_watchlist(uniqueness, term)
    return {
        "uniqueness": uniqueness,
        "is_watched": is_watched
    }

@router.post("/simulate")
async def trigger_simulate_alert(payload: Optional[Dict[str, Any]] = None):
    """Simulate a seat opening, filling, or new section addition for immediate alert testing."""
    uniqueness = payload.get("uniqueness") if payload else None
    term = payload.get("term", DEFAULT_TERM) if payload else DEFAULT_TERM
    sim_type = payload.get("type", "seat_opened") if payload else "seat_opened"
    seats = int(payload.get("seats", 1)) if payload else 1

    alert = await tracker_manager.trigger_simulation(
        uniqueness=uniqueness,
        term=term,
        sim_type=sim_type,
        seats=seats
    )
    if not alert:
        raise HTTPException(status_code=404, detail="No course found to simulate on")
    return {
        "success": True,
        "alert": alert
    }

@router.get("/email/status")
def email_status():
    """Return whether email sending is configured and active provider."""
    provider = get_email_provider()
    configured = is_email_configured()
    is_blocked = (IS_RENDER and provider == "gmail_smtp")
    sender = get_sender_status()
    return {
        "configured": configured,
        "provider": provider,
        "is_render": IS_RENDER,
        "is_smtp_blocked": is_blocked,
        "from_email": sender["from_email"],
        "uses_test_sender": sender["uses_test_sender"],
        "can_reach_students": sender["can_reach_students"],
        "hint": sender["hint"],
    }

@router.get("/email/log", dependencies=[Depends(require_admin)])
def email_log(
    limit: int = Query(30, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    kind: Optional[str] = Query(None, pattern="^(alert|welcome|test|digest)$"),
    status: Optional[str] = Query(None, pattern="^(sent|failed)$"),
):
    """Email send attempts (alerts, welcome, test and summary emails) with delivery result. Admin only."""
    success = None if status is None else status == "sent"
    return {
        "log": get_email_log(limit, offset=offset, kind=kind, success=success),
        "totals": count_email_log(),
    }

@router.get("/admin/check", dependencies=[Depends(require_admin)])
def admin_check():
    """Lets the page verify the admin password."""
    return {"ok": True}

@router.get("/admin/subscriptions", dependencies=[Depends(require_admin)])
def admin_list_subscriptions(include_inactive: bool = Query(False)):
    """Every student alert with its course and email delivery history. Admin only."""
    subs = get_all_subscriptions(include_inactive=include_inactive)
    active = [s for s in subs if s["is_active"]]
    return {
        "subscriptions": subs,
        "active_count": len(active),
        "student_count": len({s["email"] for s in active}),
        "course_count": len({s["course_code"] for s in active}),
    }

@router.delete("/admin/subscriptions/{sub_id}", dependencies=[Depends(require_admin)])
def admin_remove_subscription(sub_id: int):
    """Cancel any student's alert from the admin list."""
    if not remove_email_subscription(sub_id):
        raise HTTPException(status_code=404, detail="Alert not found or already cancelled.")
    return {"success": True}

@router.post("/email/test")
async def send_direct_test_email(payload: Dict[str, str]):
    """Send an immediate test seat opening email to verify delivery to an inbox."""
    email = payload.get("email", "").strip()
    if not email or "@" not in email or "." not in email:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")

    course_code = payload.get("course_code", "MCOM 101").strip().upper()
    section = payload.get("section", "A").strip().upper()
    title = payload.get("title", "Intro to Communication Studies")

    delivered, err_detail = await dispatch_email_alert(
        to_email=email,
        alert_type="SEAT_OPENED",
        course_code=course_code,
        section=section,
        title=title,
        message=f"[TEST ALERT] Seat Opened! {course_code} (Sec {section}) has 1 seat available now!",
        available=1,
        capacity=35,
        instructor="Dr. Test Professor",
        room="S-214",
        schedule="M W F 11:00 - 11:50",
        kind="test",
    )

    configured = is_email_configured()
    provider = get_email_provider()

    if configured and delivered:
        msg = f"✅ Test email successfully sent to {email} via {provider}! Please check your Inbox and Spam folder."
    elif not configured:
        msg = f"ℹ️ Email simulated for {email}. (Note: Real delivery requires SMTP_USER & SMTP_PASSWORD or RESEND_API_KEY in Render environment variables)."
    else:
        msg = f"⚠️ Attempted to send via {provider}, but encountered an error: {err_detail}"

    return {
        "success": delivered,
        "configured": configured,
        "provider": provider,
        "recipient": email,
        "message": msg
    }

@router.post("/subscriptions")
async def create_subscription(payload: Dict[str, Any]):
    """Subscribe an email address to course seat openings and new sections."""
    email = payload.get("email", "").strip()
    course_code = payload.get("course_code", "").strip()
    section = payload.get("section", "ALL").strip()
    uniqueness = payload.get("uniqueness")
    title = payload.get("title", "")
    term = payload.get("term", DEFAULT_TERM)
    notify_seat_open = payload.get("notify_seat_open", True)
    notify_new_section = payload.get("notify_new_section", True)

    if not email or "@" not in email or "." not in email:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")
    if not course_code:
        raise HTTPException(status_code=400, detail="Course code is required.")

    sub = add_email_subscription(
        email=email,
        course_code=course_code,
        section=section,
        uniqueness=uniqueness,
        term=term,
        notify_seat_open=notify_seat_open,
        notify_new_section=notify_new_section,
    )

    # Send an instant confirmation email in background if enabled in admin settings
    welcome_enabled = get_app_setting("send_welcome_email", "true").lower() == "true"
    if welcome_enabled:
        asyncio.create_task(send_welcome_email(email, course_code, section, title, sub_id=sub["id"]))

    return {
        "success": True,
        "message": f"Subscribed! You will receive an instant email alert when seats open or new sections are added for {course_code}.",
        "subscription": sub
    }

@router.get("/subscriptions")
def list_subscriptions(email: str = Query(...)):
    """Retrieve all active subscriptions for an email address."""
    email_clean = email.strip()
    if not email_clean:
        return {"subscriptions": []}
    subs = get_user_subscriptions(email_clean)
    return {"subscriptions": subs}

@router.delete("/subscriptions/{sub_id}")
def unsubscribe(sub_id: int, email: Optional[str] = Query(None)):
    """Unsubscribe from a course alert."""
    success = remove_email_subscription(sub_id, email)
    if not success:
        raise HTTPException(status_code=404, detail="Subscription not found or already cancelled.")
    return {"success": True, "message": "Successfully unsubscribed from alerts."}

@router.get("/unsubscribe", response_class=HTMLResponse)
def one_click_unsubscribe_get(token: str = Query(...)):
    """One-click signed-token unsubscribe page (no login required)."""
    verified = verify_unsubscribe_token(token)
    if not verified:
        return HTMLResponse(
            content="""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invalid Unsubscribe Link</title></head>
<body style="margin:0;padding:40px 16px;background:#0b0f0d;color:#e6e2d3;font-family:Arial,sans-serif;text-align:center;">
  <div style="max-width:460px;margin:0 auto;background:#151b18;border:1px solid #2a332e;padding:28px;border-radius:10px;">
    <h2 style="margin-top:0;color:#ff7a8a;">Invalid or Expired Link</h2>
    <p style="color:#9aa5a0;font-size:14px;">We could not verify this unsubscribe link. You can manage your alerts directly on FCCU Seat Command.</p>
    <a href="/" style="display:inline-block;margin-top:12px;padding:10px 18px;background:#1f8a4c;color:#fff;text-decoration:none;font-weight:bold;border-radius:6px;">Open FCCU Seat Command</a>
  </div>
</body></html>""",
            status_code=400,
        )

    sub_id, email = verified
    remove_email_subscription(sub_id, email)
    e_email = html_lib.escape(email)
    return HTMLResponse(
        content=f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Unsubscribed | FCCU Seat Command</title></head>
<body style="margin:0;padding:40px 16px;background:#0b0f0d;color:#e6e2d3;font-family:Arial,sans-serif;text-align:center;">
  <div style="max-width:460px;margin:0 auto;background:#151b18;border:1px solid #1f8a4c;padding:28px;border-radius:10px;">
    <h2 style="margin-top:0;color:#39ff88;">Unsubscribed</h2>
    <p style="color:#d8ddd9;font-size:15px;"><strong>{e_email}</strong> has been unsubscribed from this course alert.</p>
    <p style="color:#9aa5a0;font-size:13px;">You will no longer receive emails for this subscription.</p>
    <a href="/" style="display:inline-block;margin-top:14px;padding:10px 18px;background:#1f8a4c;color:#fff;text-decoration:none;font-weight:bold;border-radius:6px;">Return to FCCU Seat Command</a>
  </div>
</body></html>"""
    )

@router.post("/unsubscribe")
def one_click_unsubscribe_post(token: str = Query(...)):
    """RFC 8058 List-Unsubscribe-Post one-click endpoint for Gmail/Yahoo."""
    verified = verify_unsubscribe_token(token)
    if not verified:
        raise HTTPException(status_code=400, detail="Invalid unsubscribe token.")
    sub_id, email = verified
    remove_email_subscription(sub_id, email)
    return {"success": True, "message": "Unsubscribed"}

@router.get("/stream")

async def event_stream(request: Request):
    """Server-Sent Events (SSE) stream for live alerts and updates."""
    queue = tracker_manager.add_listener()

    async def sse_event_generator():
        try:
            # Yield initial connection confirmation
            init_msg = json.dumps({"type": "connected", "data": {"term": tracker_manager.active_term}})
            yield f"data: {init_msg}\n\n"

            while True:
                # Check client disconnection
                if await request.is_disconnected():
                    break

                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"data: {json.dumps(event)}\n\n"
                except asyncio.TimeoutError:
                    # Heartbeat keepalive
                    yield ": heartbeat\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            tracker_manager.remove_listener(queue)

    return StreamingResponse(
        sse_event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )
