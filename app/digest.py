"""
Admin change summary email.

Every ADMIN_DIGEST_MINUTES, if anything changed on Empower, one email goes to ADMIN_EMAIL with:
  * seats freed (a student dropped / seats added)
  * sections that just became full
  * new sections added
  * sections removed / cancelled
  * instructor changes

Seats being taken (but not reaching full) are left out on purpose: they are the noisiest
part and would bury the useful changes. Events come from the seat_history and
instructor_changes tables, and the "last summary sent" marker is stored in app_settings,
so a restart or redeploy neither re-sends nor skips a window.
"""

import asyncio
import html as html_lib
import logging
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from app.config import ADMIN_DIGEST_MINUTES, ADMIN_EMAIL, DEFAULT_TERM, EMPOWER_CATALOG_URL
from app.database import get_app_setting, get_connection, set_app_setting

logger = logging.getLogger("fccu.digest")

LAST_SENT_KEY = "admin_digest_last_at"
MAX_ROWS_PER_GROUP = 150
MAX_WINDOW = timedelta(hours=24)  # never summarise more than a day at once (e.g. after long downtime)
RETRY_AFTER_FAILURE = timedelta(minutes=10)

_next_attempt_at: Optional[datetime] = None

_DAY_NAMES = {"M": "Mon", "T": "Tue", "W": "Wed", "R": "Thu", "F": "Fri", "S": "Sat", "U": "Sun"}
_MEETING_RE = re.compile(r"^((?:[MTWRFSU]\s*)+)(?:\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2}))?\s*$")


def is_enabled() -> bool:
    return bool(ADMIN_EMAIL)


def masked_admin_email() -> str:
    if not ADMIN_EMAIL or "@" not in ADMIN_EMAIL:
        return ""
    name, domain = ADMIN_EMAIL.split("@", 1)
    return f"{name[:2]}***@{domain}"


def format_schedule(raw: Optional[str]) -> str:
    """'start:02/02/2027 T R 12:30 - 13:45 | ...' -> 'Tue Thu 12:30–13:45, ...'"""
    meetings: List[str] = []
    for part in str(raw or "").split("|"):
        cleaned = " ".join(re.sub(r"start:\s*\S+", "", part, flags=re.I).split())
        if not cleaned:
            continue
        m = _MEETING_RE.match(cleaned)
        if m:
            days = " ".join(_DAY_NAMES.get(d, d) for d in m.group(1).replace(" ", ""))
            text = f"{days} {m.group(2)}–{m.group(3)}" if m.group(2) else f"{days} (time TBA)"
        else:
            text = cleaned
        if text not in meetings:
            meetings.append(text)
    return ", ".join(meetings) or "Schedule TBA"


def _pkt(dt: datetime) -> datetime:
    try:
        from zoneinfo import ZoneInfo
        return dt.astimezone(ZoneInfo("Asia/Karachi"))
    except Exception:
        return dt.astimezone(timezone(timedelta(hours=5)))


def _parse_iso(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def collect_changes(since: datetime, until: datetime, term: str = DEFAULT_TERM) -> Dict[str, List[Dict[str, Any]]]:
    """Gather everything that changed in (since, until], one row per section per group."""
    since_iso, until_iso = since.isoformat(), until.isoformat()
    with get_connection() as conn:
        history = [dict(r) for r in conn.execute(
            """
            SELECT h.uniqueness, h.course_code, h.section, h.title, h.old_available, h.new_available,
                   h.capacity, h.change_type, h.created_at,
                   COALESCE(c.instructor, r.instructor) AS instructor,
                   COALESCE(c.schedule_raw, r.schedule_raw) AS schedule_raw,
                   c.available AS current_available
            FROM seat_history h
            LEFT JOIN courses c ON c.uniqueness = h.uniqueness
            LEFT JOIN removed_sections r ON r.uniqueness = h.uniqueness
            WHERE h.term = ? AND h.created_at > ? AND h.created_at <= ?
              AND h.change_type IN ('SEAT_OPENED', 'SEATS_INCREASED', 'COURSE_FULL', 'NEW_SECTION', 'SECTION_REMOVED')
            ORDER BY h.created_at ASC, h.id ASC
            """,
            (term, since_iso, until_iso),
        ).fetchall()]
        instructor_rows = [dict(r) for r in conn.execute(
            """
            SELECT ic.*, c.available, c.capacity, c.schedule_raw
            FROM instructor_changes ic
            LEFT JOIN courses c ON c.uniqueness = ic.uniqueness
            WHERE ic.term = ? AND ic.created_at > ? AND ic.created_at <= ?
            ORDER BY ic.created_at ASC, ic.id ASC
            """,
            (term, since_iso, until_iso),
        ).fetchall()]

    freed: Dict[str, Dict[str, Any]] = {}
    full: Dict[str, Dict[str, Any]] = {}
    new: Dict[str, Dict[str, Any]] = {}
    removed: Dict[str, Dict[str, Any]] = {}

    for h in history:
        key = h["uniqueness"]
        kind = h["change_type"]
        if kind in ("SEAT_OPENED", "SEATS_INCREASED"):
            if (h["new_available"] or 0) <= (h["old_available"] or 0):
                continue
            row = freed.get(key)
            if row is None:
                freed[key] = dict(h, first_old=h["old_available"], times=1)
            else:
                row.update(new_available=h["new_available"], capacity=h["capacity"], created_at=h["created_at"],
                           current_available=h["current_available"])
                row["times"] += 1
        elif kind == "COURSE_FULL":
            full[key] = dict(h)
        elif kind == "NEW_SECTION":
            new[key] = dict(h)
        elif kind == "SECTION_REMOVED":
            removed[key] = dict(h)

    instructors: Dict[str, Dict[str, Any]] = {}
    for ic in instructor_rows:
        key = ic["uniqueness"]
        if key in instructors:
            # Several changes in one window: show the first "from" and the latest "to"
            instructors[key].update(new_instructor=ic["new_instructor"], change_kind=ic["change_kind"],
                                    created_at=ic["created_at"])
        else:
            instructors[key] = dict(ic)

    def ordered(rows: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
        return sorted(rows.values(), key=lambda r: (r["course_code"], r["section"]))

    return {
        "freed": ordered(freed),
        "full": ordered(full),
        "new": ordered(new),
        "removed": ordered(removed),
        "instructors": ordered(instructors),
    }


def count_changes(groups: Dict[str, List[Dict[str, Any]]]) -> int:
    return sum(len(v) for v in groups.values())


def build_subject(groups: Dict[str, List[Dict[str, Any]]], since: datetime, until: datetime, test: bool = False) -> str:
    parts = []
    seats = sum(max(0, (r["new_available"] or 0) - (r["first_old"] or 0)) for r in groups["freed"])
    if groups["freed"]:
        parts.append(f"{seats} seat{'s' if seats != 1 else ''} freed")
    labels = [("new", "new section"), ("removed", "removed"), ("instructors", "instructor change"), ("full", "now full")]
    for key, label in labels:
        n = len(groups[key])
        if n:
            plural = "s" if n != 1 and label not in ("removed", "now full") else ""
            parts.append(f"{n} {label}{plural}")
    summary = " · ".join(parts) if parts else "no changes"
    window = f"{_pkt(since).strftime('%H:%M')}–{_pkt(until).strftime('%H:%M')} PKT"
    return f"{'[Test] ' if test else ''}FCCU: {summary} ({window})"


def _esc(value: Any) -> str:
    return html_lib.escape(str(value if value is not None else ""))


def _section_table(title: str, accent: str, headers: List[str], rows: List[List[str]], total: int) -> str:
    if not total:
        return ""
    head = "".join(
        f'<th align="left" style="padding: 8px 10px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; '
        f'color: #47544d; background-color: #f6f8f7; border-bottom: 1px solid #dce3de;">{h}</th>'
        for h in headers
    )
    body = ""
    for r in rows:
        cells = "".join(
            f'<td valign="top" style="padding: 8px 10px; font-size: 13px; line-height: 18px; color: #151b18; '
            f'border-bottom: 1px solid #eef2ef;">{c}</td>'
            for c in r
        )
        body += f"<tr>{cells}</tr>"
    more = ""
    if total > len(rows):
        more = (f'<p style="margin: 6px 0 0 0; font-size: 12px; color: #5b6660;">'
                f'…and {total - len(rows)} more. Open the tracker to see them all.</p>')
    return f"""
          <tr>
            <td style="padding: 18px 24px 0 24px;">
              <h2 style="margin: 0 0 8px 0; font-size: 15px; line-height: 20px; color: #151b18; border-left: 4px solid {accent}; padding-left: 8px;">
                {title} <span style="color: #5b6660; font-weight: 400;">({total})</span>
              </h2>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse: collapse; border: 1px solid #dce3de;">
                <tr>{head}</tr>
                {body}
              </table>
              {more}
            </td>
          </tr>"""


def _course_cell(r: Dict[str, Any]) -> str:
    return (f'<strong>{_esc(r["course_code"])}</strong> Sec {_esc(r["section"])}'
            f'<br><span style="color: #5b6660; font-size: 12px;">{_esc(r.get("title"))}</span>')


def _time_cell(iso: str) -> str:
    dt = _parse_iso(iso)
    return _esc(_pkt(dt).strftime("%H:%M")) if dt else ""


WHATSAPP_LINK_MAX_CHARS = 1800  # longer texts make the wa.me link unreliable; the copy box still works


def _twelve_hour(dt: datetime) -> str:
    return _pkt(dt).strftime("%I:%M %p").lstrip("0")


def build_whatsapp_text(groups: Dict[str, List[Dict[str, Any]]], since: datetime, until: datetime) -> str:
    """Plain text with WhatsApp formatting (*bold*), ready to paste into a chat or group."""
    def line_sec(r: Dict[str, Any]) -> str:
        return f"{r['course_code']} Sec {r['section']}"

    groups = {k: [dict(r, title=" ".join(str(r.get("title") or "").split())) for r in v] for k, v in groups.items()}

    def teacher_time(r: Dict[str, Any]) -> str:
        bits = [str(r.get("instructor") or "TBA")]
        sched = format_schedule(r.get("schedule_raw"))
        if sched and sched != "Schedule TBA":
            bits.append(sched)
        return " · ".join(bits)

    out: List[str] = [f"*FCCU Seat Update* ({_twelve_hour(since)} – {_twelve_hour(until)})", ""]

    if groups["freed"]:
        out.append("⚡ *Seats opened*")
        for r in groups["freed"]:
            n = r["new_available"]
            out.append(f"• {line_sec(r)} – {n} seat{'s' if n != 1 else ''} open ({r['first_old']}→{n}/{r['capacity']})")
            out.append(f"   {r.get('title') or ''} | {teacher_time(r)}".rstrip(" |"))
        out.append("")
    if groups["new"]:
        out.append("🆕 *New sections*")
        for r in groups["new"]:
            out.append(f"• {line_sec(r)} – {r['new_available']}/{r['capacity']} seats")
            out.append(f"   {r.get('title') or ''} | {teacher_time(r)}".rstrip(" |"))
        out.append("")
    if groups["instructors"]:
        out.append("👤 *Instructor changes*")
        for r in groups["instructors"]:
            out.append(f"• {line_sec(r)}: {r['old_instructor']} → {r['new_instructor']}")
        out.append("")
    if groups["removed"]:
        out.append("❌ *Sections removed*")
        for r in groups["removed"]:
            out.append(f"• {line_sec(r)} – {r.get('title') or ''}".rstrip(" –"))
        out.append("")
    if groups["full"]:
        out.append("🔴 *Now full*")
        out.append("• " + ", ".join(line_sec(r) for r in groups["full"]))
        out.append("")

    if len(out) == 2:
        out.append("No changes in this window.")
        out.append("")
    out.append("Seats go fast – register on Empower:")
    out.append(EMPOWER_CATALOG_URL)
    return "\n".join(out)


def _whatsapp_block(text: str) -> str:
    from urllib.parse import quote

    e_text = html_lib.escape(text)
    share = ""
    if len(text) <= WHATSAPP_LINK_MAX_CHARS:
        link = html_lib.escape("https://wa.me/?text=" + quote(text, safe=""), quote=True)
        share = f"""
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top: 10px;">
                <tr>
                  <td bgcolor="#25D366" style="background-color: #25D366;">
                    <a href="{link}" target="_blank" style="display: block; padding: 10px 16px; font-size: 14px; font-weight: 700; color: #ffffff; text-decoration: none;">Share on WhatsApp &rarr;</a>
                  </td>
                </tr>
              </table>"""
    return f"""
          <tr>
            <td style="padding: 18px 24px 0 24px;">
              <h2 style="margin: 0 0 6px 0; font-size: 15px; line-height: 20px; color: #151b18; border-left: 4px solid #25D366; padding-left: 8px;">Copy for WhatsApp</h2>
              <p style="margin: 0 0 8px 0; font-size: 12px; color: #5b6660;">Long-press (phone) or select (computer) the box below and paste it into WhatsApp, or tap the green button to open WhatsApp with it ready to send.</p>
              <div style="background-color: #f0f7f2; border: 1px dashed #25D366; padding: 12px 14px; font-family: Arial, Helvetica, sans-serif; font-size: 13px; line-height: 19px; color: #151b18; white-space: pre-wrap; word-break: break-word;">{e_text}</div>
              {share}
            </td>
          </tr>"""


def _details_cell(instructor: Optional[str], schedule_raw: Optional[str], iso: str, show_schedule: bool = True) -> str:
    parts = [_esc(instructor or "TBA")]
    if show_schedule:
        parts.append(f'<span style="color: #5b6660; font-size: 12px;">{_esc(format_schedule(schedule_raw))}</span>')
    parts.append(f'<span style="color: #5b6660; font-size: 12px;">at {_time_cell(iso)}</span>')
    return "<br>".join(parts)


def build_digest_html(groups: Dict[str, List[Dict[str, Any]]], since: datetime, until: datetime,
                      site_url: str, test: bool = False) -> str:
    cap = MAX_ROWS_PER_GROUP

    freed_rows = []
    for r in groups["freed"][:cap]:
        change = f'<strong style="color: #156537; white-space: nowrap;">{_esc(r["first_old"])} → {_esc(r["new_available"])}</strong> / {_esc(r["capacity"])}'
        if r["times"] > 1:
            change += f'<br><span style="color: #5b6660; font-size: 12px;">freed {r["times"]}×</span>'
        if r.get("current_available") is not None and r["current_available"] != r["new_available"]:
            change += f'<br><span style="color: #9a5b00; font-size: 12px;">now {_esc(r["current_available"])}</span>'
        freed_rows.append([_course_cell(r), change, _details_cell(r.get("instructor"), r.get("schedule_raw"), r["created_at"])])

    full_rows = [[_course_cell(r), f'0 / {_esc(r["capacity"])}',
                  _details_cell(r.get("instructor"), r.get("schedule_raw"), r["created_at"], show_schedule=False)]
                 for r in groups["full"][:cap]]

    new_rows = [[_course_cell(r), f'{_esc(r["new_available"])} / {_esc(r["capacity"])}',
                 _details_cell(r.get("instructor"), r.get("schedule_raw"), r["created_at"])]
                for r in groups["new"][:cap]]

    removed_rows = [[_course_cell(r), _details_cell(r.get("instructor"), r.get("schedule_raw"), r["created_at"])]
                    for r in groups["removed"][:cap]]

    kind_label = {"BECAME_TBD": "Now TBD", "ASSIGNED": "Assigned", "CHANGED": "Changed"}
    instr_rows = []
    for r in groups["instructors"][:cap]:
        names = (f'<span style="color: #5b6660; text-decoration: line-through;">{_esc(r["old_instructor"])}</span>'
                 f' → <strong>{_esc(r["new_instructor"])}</strong>'
                 f'<br><span style="color: #5b6660; font-size: 12px;">{_esc(kind_label.get(r["change_kind"], r["change_kind"]))}'
                 f' · at {_time_cell(r["created_at"])}</span>')
        seats = f'{_esc(r["available"])} / {_esc(r["capacity"])}' if r.get("capacity") is not None else "—"
        instr_rows.append([_course_cell(r), names, seats])

    sections = "".join([
        _section_table("Seats freed", "#1f8a4c", ["Section", "Seats", "Details"], freed_rows, len(groups["freed"])),
        _section_table("New sections added", "#1b6ca8", ["Section", "Seats", "Details"], new_rows, len(groups["new"])),
        _section_table("Instructor changes", "#2b8fc4", ["Section", "Instructor", "Seats"], instr_rows, len(groups["instructors"])),
        _section_table("Sections removed / cancelled", "#8a1f2c", ["Section", "Details"], removed_rows, len(groups["removed"])),
        _section_table("Just became full", "#c2263a", ["Section", "Seats", "Details"], full_rows, len(groups["full"])),
    ])
    if not sections:
        sections = """
          <tr>
            <td style="padding: 20px 24px 0 24px; font-size: 14px; color: #47544d;">
              No seats freed, new, removed, full or instructor changes in this window.
            </td>
          </tr>"""

    window = f"{_pkt(since).strftime('%d %b, %H:%M')} – {_pkt(until).strftime('%H:%M')} PKT"
    whatsapp = _whatsapp_block(build_whatsapp_text(groups, since, until))
    e_site = html_lib.escape(site_url, quote=True)
    e_catalog = html_lib.escape(EMPOWER_CATALOG_URL, quote=True)
    test_note = ('<p style="margin: 6px 0 0 0; font-size: 12px; color: #f5a524;">Test summary sent from the tracker '
                 'menu. Regular summaries are not affected.</p>') if test else ""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>FCCU change summary</title>
</head>
<body style="margin: 0; padding: 0; background-color: #eef2ef; font-family: Arial, Helvetica, sans-serif; color: #1b221e;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #eef2ef; width: 100%;">
    <tr>
      <td align="center" style="padding: 20px 8px;">
        <!--[if mso]><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="720" align="center"><tr><td><![endif]-->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width: 720px; width: 100%; background-color: #ffffff; border: 1px solid #cfd8d2;">
          <tr>
            <td style="background-color: #151b18; padding: 18px 24px; border-bottom: 3px solid #1f8a4c;">
              <span style="display: inline-block; background-color: #1f8a4c; color: #ffffff; font-size: 11px; font-weight: 700; letter-spacing: 1px; padding: 4px 10px; text-transform: uppercase;">Change summary</span>
              <h1 style="margin: 10px 0 0 0; font-size: 20px; line-height: 26px; color: #e6e2d3;">Empower changes, {_esc(window)}</h1>
              {test_note}
            </td>
          </tr>
          {whatsapp}
          {sections}
          <tr>
            <td style="padding: 22px 24px 24px 24px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td bgcolor="#1f8a4c" style="background-color: #1f8a4c;">
                    <a href="{e_site}" target="_blank" style="display: block; padding: 11px 18px; font-size: 14px; font-weight: 700; color: #ffffff; text-decoration: none;">Open tracker &rarr;</a>
                  </td>
                  <td width="10"></td>
                  <td style="border: 1px solid #1f8a4c;">
                    <a href="{e_catalog}" target="_blank" style="display: block; padding: 10px 18px; font-size: 14px; font-weight: 700; color: #156537; text-decoration: none;">Empower catalog</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="background-color: #f4f6f5; padding: 14px 24px; border-top: 1px solid #dce3de; font-size: 12px; line-height: 18px; color: #5b6660;">
              Sent to the tracker admin every {ADMIN_DIGEST_MINUTES} minutes when something changes. Seats being taken are not listed.
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>"""


async def send_digest(since: datetime, until: datetime, test: bool = False,
                      term: str = DEFAULT_TERM) -> Tuple[bool, str, Dict[str, int]]:
    """Build and send one summary. Returns (sent_ok, detail, counts per group)."""
    from app.config import PUBLIC_BASE_URL
    from app.email_service import _dispatch_via_provider, _record_send

    groups = await asyncio.to_thread(collect_changes, since, until, term)
    counts = {k: len(v) for k, v in groups.items()}
    if not test and count_changes(groups) == 0:
        return True, "No changes", counts
    if not ADMIN_EMAIL:
        return False, "ADMIN_EMAIL is not set on the server.", counts

    subject = build_subject(groups, since, until, test=test)
    html_content = build_digest_html(groups, since, until, PUBLIC_BASE_URL, test=test)
    ok, detail = await _dispatch_via_provider(ADMIN_EMAIL, subject, html_content)
    await _record_send(kind="digest", to_email=ADMIN_EMAIL, success=ok, detail=detail)
    return ok, detail, counts


async def digest_loop() -> None:
    """Background worker: checks once a minute, sends when the interval has passed."""
    if not is_enabled():
        logger.info("ADMIN_EMAIL not set: change summary emails are off.")
        return
    logger.info(f"Change summary emails on: every {ADMIN_DIGEST_MINUTES} min to {masked_admin_email()}.")
    while True:
        try:
            await _tick()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"Change summary error: {e}")
        await asyncio.sleep(60)


async def _tick() -> None:
    global _next_attempt_at
    now = datetime.now(timezone.utc)
    if _next_attempt_at and now < _next_attempt_at:
        return
    last = _parse_iso(await asyncio.to_thread(get_app_setting, LAST_SENT_KEY, ""))
    if last is None:
        # First run: start counting from now rather than emailing the whole history.
        await asyncio.to_thread(set_app_setting, LAST_SENT_KEY, now.isoformat(), False)
        return
    if now - last < timedelta(minutes=ADMIN_DIGEST_MINUTES):
        return
    since = max(last, now - MAX_WINDOW)
    ok, detail, counts = await send_digest(since, now)
    if ok:
        _next_attempt_at = None
        await asyncio.to_thread(set_app_setting, LAST_SENT_KEY, now.isoformat(), False)
        if detail != "No changes":
            logger.info(f"Sent change summary to {masked_admin_email()}: {counts}")
    else:
        # Keep the marker so the next attempt covers this window too, but don't hammer the provider.
        _next_attempt_at = now + RETRY_AFTER_FAILURE
        logger.error(f"Change summary failed, retrying in 10 min: {detail}")


def status() -> Dict[str, Any]:
    return {
        "enabled": is_enabled(),
        "admin_email": masked_admin_email(),
        "interval_minutes": ADMIN_DIGEST_MINUTES,
        "last_sent_at": get_app_setting(LAST_SENT_KEY, "") or None,
    }
