import asyncio
import base64
import hashlib
import hmac
import html as html_lib
import logging
import smtplib
from datetime import datetime, timedelta, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Optional, Tuple
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx

from app.config import (
    BREVO_API_KEY,
    BREVO_SENDER_EMAIL,
    EMPOWER_CATALOG_URL,
    IS_RENDER,
    PUBLIC_BASE_URL,
    RESEND_API_KEY,
    RESEND_FROM_EMAIL,
    SMTP_FROM_NAME,
    SMTP_HOST,
    SMTP_PASSWORD,
    SMTP_PORT,
    SMTP_USER,
    UNSUBSCRIBE_SECRET,
)

logger = logging.getLogger("fccu.email")


def is_email_configured() -> bool:
    """Returns True if any valid email provider is configured."""
    return bool(BREVO_API_KEY or RESEND_API_KEY or (SMTP_USER and SMTP_PASSWORD))


def get_email_provider() -> str:
    """Returns the active provider, prioritizing HTTPS API providers on cloud hosts."""
    if BREVO_API_KEY:
        return "brevo_api"
    elif RESEND_API_KEY:
        return "resend_api"
    elif SMTP_USER and SMTP_PASSWORD:
        return "gmail_smtp"
    return "simulation"


RESEND_TEST_DOMAIN = "resend.dev"


def get_sender_status() -> dict:
    """
    Describe the From address and whether students can actually receive mail.

    Resend's shared test sender (onboarding@resend.dev) only delivers to the Resend
    account owner's own address; every other recipient (i.e. every student) is rejected.
    """
    provider = get_email_provider()
    if provider == "resend_api":
        from_email = (RESEND_FROM_EMAIL or "onboarding@resend.dev").strip()
        uses_test_sender = from_email.lower().endswith("@" + RESEND_TEST_DOMAIN)
        hint = (
            "Using Resend's test sender (onboarding@resend.dev): emails only reach the address you "
            "signed up to Resend with. Students will NOT receive alerts. Verify a domain in Resend "
            "(Domains tab) and set RESEND_FROM_EMAIL on Render to an address on that domain, "
            "e.g. alerts@yourdomain.com."
            if uses_test_sender else ""
        )
        return {
            "from_email": from_email,
            "uses_test_sender": uses_test_sender,
            "can_reach_students": not uses_test_sender,
            "hint": hint,
        }
    if provider == "brevo_api":
        from_email = (BREVO_SENDER_EMAIL or SMTP_USER or "").strip()
        return {
            "from_email": from_email,
            "uses_test_sender": False,
            "can_reach_students": bool(from_email),
            "hint": "" if from_email else "Set BREVO_SENDER_EMAIL to a sender verified in Brevo.",
        }
    if provider == "gmail_smtp":
        return {
            "from_email": SMTP_USER,
            "uses_test_sender": False,
            "can_reach_students": not IS_RENDER,
            "hint": "Render's free tier blocks Gmail SMTP. Use RESEND_API_KEY instead." if IS_RENDER else "",
        }
    return {
        "from_email": "",
        "uses_test_sender": False,
        "can_reach_students": False,
        "hint": "No email provider configured: alerts are only simulated in the server logs.",
    }


def log_sender_warning_on_startup() -> None:
    status = get_sender_status()
    if not status["can_reach_students"]:
        logger.warning(f"EMAIL ALERTS WILL NOT REACH STUDENTS: {status['hint']}")
    else:
        logger.info(f"Email alerts will be sent from {status['from_email']} via {get_email_provider()}.")


async def _record_send(**fields) -> None:
    """Write to the email log without blocking the event loop (never raises)."""
    try:
        from app.database import log_email_send
        await asyncio.to_thread(log_email_send, provider=get_email_provider(), **fields)
    except Exception as e:
        logger.warning(f"Could not record email send: {e}")


def generate_unsubscribe_token(sub_id: int, email: str) -> str:
    """Create a URL-safe HMAC-SHA256 signed token for one-click unsubscribe."""
    email_clean = (email or "").strip().lower()
    raw_payload = f"{int(sub_id)}:{email_clean}".encode("utf-8")
    b64_payload = base64.urlsafe_b64encode(raw_payload).decode("ascii").rstrip("=")
    sig = hmac.new(
        UNSUBSCRIBE_SECRET.encode("utf-8"),
        b64_payload.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()[:32]
    return f"{b64_payload}.{sig}"


def verify_unsubscribe_token(token: str) -> Optional[Tuple[int, str]]:
    """Verify signed unsubscribe token and return (sub_id, email) if valid."""
    if not token or "." not in token:
        return None
    try:
        b64_payload, sig = token.strip().split(".", 1)
        expected_sig = hmac.new(
            UNSUBSCRIBE_SECRET.encode("utf-8"),
            b64_payload.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()[:32]
        if not hmac.compare_digest(sig, expected_sig):
            return None
        padded = b64_payload + "=" * (-len(b64_payload) % 4)
        decoded = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        sub_id_str, email_clean = decoded.split(":", 1)
        return int(sub_id_str), email_clean.strip().lower()
    except Exception:
        return None


def build_unsubscribe_url(sub_id: Optional[int], email: str) -> Optional[str]:
    """Build full one-click unsubscribe URL for a subscription."""
    if not sub_id or not email:
        return None
    token = generate_unsubscribe_token(sub_id, email)
    return f"{PUBLIC_BASE_URL}/api/unsubscribe?token={quote(token, safe='')}"


def format_karachi_time(detected_at: Optional[str] = None) -> str:
    """Format timestamp in Pakistan Standard Time (Asia/Karachi)."""
    try:
        pkt_tz = ZoneInfo("Asia/Karachi")
    except Exception:
        pkt_tz = timezone(timedelta(hours=5))

    dt: datetime
    if detected_at:
        try:
            dt = datetime.fromisoformat(str(detected_at).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
        except Exception:
            dt = datetime.now(timezone.utc)
    else:
        dt = datetime.now(timezone.utc)

    pkt_dt = dt.astimezone(pkt_tz)
    return pkt_dt.strftime("%d %b %Y, %I:%M:%S %p PKT (Asia/Karachi)")


def build_alert_html(
    alert_type: str,
    course_code: str,
    section: str,
    title: str,
    available: int,
    capacity: int,
    instructor: str = "TBA",
    room: str = "TBA",
    schedule: str = "TBA",
    detected_at: Optional[str] = None,
    unsubscribe_url: Optional[str] = None,
) -> str:
    """Build an Outlook- and Gmail-compatible table-based HTML alert email with inline CSS."""
    is_seat_open = alert_type == "SEAT_OPENED"
    badge_label = "SEAT OPEN" if is_seat_open else "NEW SECTION ADDED"
    accent_bg = "#1f8a4c" if is_seat_open else "#1b6ca8"
    status_color = "#156537" if is_seat_open else "#1b6ca8"

    e_code = html_lib.escape(str(course_code or ""))
    e_sec = html_lib.escape(str(section or ""))
    e_title = html_lib.escape(str(title or "Course Section"))
    e_inst = html_lib.escape(str(instructor or "TBA"))
    e_room = html_lib.escape(str(room or "TBA"))
    e_sched = html_lib.escape(str(schedule or "Schedule TBA"))
    e_time = html_lib.escape(format_karachi_time(detected_at))
    e_catalog = html_lib.escape(EMPOWER_CATALOG_URL, quote=True)

    unsub_html = ""
    if unsubscribe_url:
        e_unsub = html_lib.escape(unsubscribe_url, quote=True)
        unsub_html = (
            f'<p style="margin: 10px 0 0 0; font-size: 12px; line-height: 18px; color: #5b6660;">'
            f'No longer need alerts for this course? '
            f'<a href="{e_unsub}" style="color: #1f8a4c; text-decoration: underline; font-weight: 600;">Unsubscribe with one click</a>'
            f"</p>"
        )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{badge_label}: {e_code} Sec {e_sec}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #eef2ef; font-family: Arial, Helvetica, sans-serif; color: #1b221e; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #eef2ef; width: 100%;">
    <tr>
      <td align="center" style="padding: 20px 12px;">
        <!--[if mso]>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="560" align="center">
        <tr><td>
        <![endif]-->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width: 560px; width: 100%; background-color: #ffffff; border: 1px solid #cfd8d2;">
          <!-- Header -->
          <tr>
            <td style="background-color: #151b18; padding: 22px 24px; border-bottom: 3px solid {accent_bg};">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td>
                    <span style="display: inline-block; background-color: {accent_bg}; color: #ffffff; font-size: 11px; font-weight: 700; letter-spacing: 1px; padding: 4px 10px; text-transform: uppercase;">{badge_label}</span>
                  </td>
                </tr>
                <tr>
                  <td style="padding-top: 12px;">
                    <h1 style="margin: 0; font-size: 22px; line-height: 28px; font-weight: 700; color: #e6e2d3;">{e_code} &mdash; Sec {e_sec}</h1>
                    <p style="margin: 4px 0 0 0; font-size: 15px; line-height: 21px; color: #b8c2bc;">{e_title}</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Urgency Notice -->
          <tr>
            <td style="padding: 20px 24px 8px 24px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #fff8eb; border-left: 4px solid #d9820b;">
                <tr>
                  <td style="padding: 12px 14px; font-size: 14px; line-height: 20px; color: #6b4100; font-weight: 700;">
                    Seats go fast. This seat may already be taken when you open this.
                    <span style="display: block; margin-top: 4px; font-weight: 400;">Missed it? Your alert stays on, so you'll get another email the next time a seat opens up again.</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Course Details Table -->
          <tr>
            <td style="padding: 12px 24px 20px 24px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse: collapse; border: 1px solid #dce3de;">
                <tr>
                  <td width="40%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Course &amp; Section</td>
                  <td width="60%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; font-size: 14px; font-weight: 700; color: #151b18;">{e_code} (Sec {e_sec})</td>
                </tr>
                <tr>
                  <td width="40%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Title</td>
                  <td width="60%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; font-size: 14px; color: #151b18;">{e_title}</td>
                </tr>
                <tr>
                  <td width="40%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Seats Available</td>
                  <td width="60%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; font-size: 15px; font-weight: 700; color: {status_color};">{int(available)} / {int(capacity)}</td>
                </tr>
                <tr>
                  <td width="40%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Days &amp; Time</td>
                  <td width="60%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; font-size: 14px; color: #151b18;">{e_sched}</td>
                </tr>
                <tr>
                  <td width="40%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Instructor</td>
                  <td width="60%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; font-size: 14px; color: #151b18;">{e_inst}</td>
                </tr>
                <tr>
                  <td width="40%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Room</td>
                  <td width="60%" style="padding: 10px 12px; border-bottom: 1px solid #dce3de; font-size: 14px; color: #151b18;">{e_room}</td>
                </tr>
                <tr>
                  <td width="40%" style="padding: 10px 12px; background-color: #f6f8f7; font-size: 13px; font-weight: 700; color: #47544d;">Time Detected</td>
                  <td width="60%" style="padding: 10px 12px; font-size: 13px; color: #151b18;">{e_time}</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Bulletproof CTA Button -->
          <tr>
            <td align="center" style="padding: 0 24px 26px 24px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td align="center" bgcolor="#1f8a4c" style="background-color: #1f8a4c;">
                    <a href="{e_catalog}" target="_blank" style="display: block; padding: 15px 20px; font-size: 16px; font-weight: 700; color: #ffffff; text-decoration: none; text-align: center;">
                      Register on Empower &rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #f4f6f5; padding: 16px 24px; border-top: 1px solid #dce3de; text-align: center;">
              <p style="margin: 0; font-size: 12px; line-height: 18px; color: #5b6660;">
                FCCU Spring 2027 Seat Command &bull; Real-time Empower SIS Monitor
              </p>
              {unsub_html}
            </td>
          </tr>
        </table>
        <!--[if mso]>
        </td></tr></table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>"""


def build_welcome_html(
    course_code: str,
    section: str,
    title: str,
    unsubscribe_url: Optional[str] = None,
) -> str:
    """Build a short confirmation email so students recognize future alerts."""
    sec_display = f"Sec {section}" if section and section != "ALL" else "All Sections"
    e_code = html_lib.escape(str(course_code or ""))
    e_sec = html_lib.escape(sec_display)
    e_title = html_lib.escape(str(title or ""))
    e_catalog = html_lib.escape(EMPOWER_CATALOG_URL, quote=True)

    course_label = f"{e_code} ({e_sec})" + (f" &mdash; {e_title}" if e_title else "")

    unsub_html = ""
    if unsubscribe_url:
        e_unsub = html_lib.escape(unsubscribe_url, quote=True)
        unsub_html = (
            f'<p style="margin: 10px 0 0 0; font-size: 12px; line-height: 18px; color: #5b6660;">'
            f'Didn\'t request this? '
            f'<a href="{e_unsub}" style="color: #1f8a4c; text-decoration: underline; font-weight: 600;">Unsubscribe with one click</a>'
            f"</p>"
        )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Added to seat alerts: {e_code} {e_sec}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #eef2ef; font-family: Arial, Helvetica, sans-serif; color: #1b221e;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: #eef2ef; width: 100%;">
    <tr>
      <td align="center" style="padding: 20px 12px;">
        <!--[if mso]>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="520" align="center">
        <tr><td>
        <![endif]-->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width: 520px; width: 100%; background-color: #ffffff; border: 1px solid #cfd8d2;">
          <tr>
            <td style="background-color: #151b18; padding: 18px 24px; border-bottom: 3px solid #1f8a4c;">
              <h1 style="margin: 0; font-size: 18px; line-height: 24px; font-weight: 700; color: #e6e2d3;">FCCU Seat Command</h1>
            </td>
          </tr>
          <tr>
            <td style="padding: 22px 24px;">
              <p style="margin: 0 0 12px 0; font-size: 16px; line-height: 23px; font-weight: 700; color: #151b18;">
                You've been added to seat alerts for {course_label}.
              </p>
              <p style="margin: 0 0 18px 0; font-size: 14px; line-height: 21px; color: #47544d;">
                We will email you from this address as soon as a seat opens or a new section is added on Empower SIS. Please keep this sender out of spam so you don't miss an opening.
              </p>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td align="center" bgcolor="#1f8a4c" style="background-color: #1f8a4c;">
                    <a href="{e_catalog}" target="_blank" style="display: block; padding: 12px 18px; font-size: 14px; font-weight: 700; color: #ffffff; text-decoration: none; text-align: center;">
                      Open Empower SIS Catalog &rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="background-color: #f4f6f5; padding: 14px 24px; border-top: 1px solid #dce3de; text-align: center;">
              <p style="margin: 0; font-size: 12px; line-height: 18px; color: #5b6660;">
                FCCU Spring 2027 Seat Command
              </p>
              {unsub_html}
            </td>
          </tr>
        </table>
        <!--[if mso]>
        </td></tr></table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>"""


def _send_smtp(
    to_email: str,
    subject: str,
    html_content: str,
    unsubscribe_url: Optional[str] = None,
) -> Tuple[bool, str]:
    """Send email via SMTP with dual-port fallback (587 STARTTLS & 465 SSL)."""
    user = (SMTP_USER or "").strip()
    password = (SMTP_PASSWORD or "").replace(" ", "").strip()
    host = (SMTP_HOST or "smtp.gmail.com").strip()
    port = int(SMTP_PORT) if SMTP_PORT else 587

    if not user or not password:
        return False, "SMTP_USER or SMTP_PASSWORD is not configured in environment variables."

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = f"{SMTP_FROM_NAME} <{user}>"
    msg["To"] = to_email
    if unsubscribe_url:
        msg["List-Unsubscribe"] = f"<{unsubscribe_url}>"
        msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"

    part = MIMEText(html_content, "html", "utf-8")
    msg.attach(part)

    ports_to_try = [port]
    if port == 587 and 465 not in ports_to_try:
        ports_to_try.append(465)
    elif port == 465 and 587 not in ports_to_try:
        ports_to_try.append(587)

    last_error = ""
    for p in ports_to_try:
        try:
            if p == 465:
                with smtplib.SMTP_SSL(host, 465, timeout=12) as server:
                    server.login(user, password)
                    server.sendmail(user, [to_email], msg.as_string())
                logger.info(f"Successfully sent email to {to_email} via SMTP_SSL (port 465).")
                return True, "Delivered via SSL port 465"
            else:
                with smtplib.SMTP(host, p, timeout=12) as server:
                    server.ehlo()
                    server.starttls()
                    server.ehlo()
                    server.login(user, password)
                    server.sendmail(user, [to_email], msg.as_string())
                logger.info(f"Successfully sent email to {to_email} via SMTP STARTTLS (port {p}).")
                return True, f"Delivered via STARTTLS port {p}"

        except smtplib.SMTPAuthenticationError as auth_err:
            auth_msg = (
                "Google Authentication Failed (Code 535): Username and password not accepted. "
                "Google requires a 16-character App Password (not your normal Gmail login password)."
            )
            logger.error(f"Gmail SMTP Auth Error: {auth_err}")
            return False, auth_msg

        except Exception as e:
            err_str = str(e)
            logger.warning(f"SMTP attempt on port {p} failed: {err_str}")
            if "101" in err_str or "unreachable" in err_str.lower() or "timeout" in err_str.lower():
                last_error = (
                    f"Port {p} error: {err_str}. NOTE: Render's Free Tier blocks outbound SMTP ports (25, 465, 587). "
                    "Use Resend (RESEND_API_KEY) or Brevo (BREVO_API_KEY) which send over HTTPS (port 443)."
                )
            else:
                last_error = f"Port {p} error: {err_str}"

    return False, f"Could not connect to {host} ({last_error})"


async def _send_brevo(
    to_email: str,
    subject: str,
    html_content: str,
    unsubscribe_url: Optional[str] = None,
) -> Tuple[bool, str]:
    """Send email via Brevo HTTP API over HTTPS (port 443)."""
    try:
        api_key = (BREVO_API_KEY or "").strip()
        sender_email = (BREVO_SENDER_EMAIL or SMTP_USER or "").strip()
        if not sender_email:
            return False, "BREVO_SENDER_EMAIL or SMTP_USER must be set to your registered Brevo email address."

        headers = {
            "accept": "application/json",
            "api-key": api_key,
            "content-type": "application/json",
        }
        payload = {
            "sender": {"name": SMTP_FROM_NAME, "email": sender_email},
            "to": [{"email": to_email}],
            "subject": subject,
            "htmlContent": html_content,
        }
        if unsubscribe_url:
            payload["headers"] = {
                "List-Unsubscribe": f"<{unsubscribe_url}>",
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            }
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post("https://api.brevo.com/v3/smtp/email", json=payload, headers=headers)
            if resp.status_code in [200, 201]:
                logger.info(f"Successfully sent email to {to_email} via Brevo API.")
                return True, "Delivered via Brevo HTTPS API"
            err_detail = f"Brevo API error ({resp.status_code}): {resp.text}"
            logger.error(err_detail)
            return False, err_detail
    except Exception as e:
        err_detail = f"Brevo network error: {e}"
        logger.error(err_detail)
        return False, err_detail


async def _send_resend(
    to_email: str,
    subject: str,
    html_content: str,
    unsubscribe_url: Optional[str] = None,
) -> Tuple[bool, str]:
    """Send email via Resend API."""
    try:
        api_key = (RESEND_API_KEY or "").strip()
        from_email = (RESEND_FROM_EMAIL or "onboarding@resend.dev").strip()
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "from": f"{SMTP_FROM_NAME} <{from_email}>",
            "to": [to_email],
            "subject": subject,
            "html": html_content,
        }
        if unsubscribe_url:
            payload["headers"] = {
                "List-Unsubscribe": f"<{unsubscribe_url}>",
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            }
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post("https://api.resend.com/emails", json=payload, headers=headers)
            if resp.status_code in [200, 201]:
                logger.info(f"Successfully sent email to {to_email} via Resend.")
                return True, "Delivered via Resend API"
            err_text = resp.text
            if "testing emails" in err_text.lower() or "verify a domain" in err_text.lower():
                err_detail = (
                    "Resend test restriction: When using the default onboarding sender, "
                    "you can only send test emails to the email address you signed up with on Resend."
                )
            else:
                err_detail = f"Resend API error ({resp.status_code}): {err_text}"
            logger.error(err_detail)
            return False, err_detail
    except Exception as e:
        err_detail = f"Resend network error: {e}"
        logger.error(err_detail)
        return False, err_detail


async def _dispatch_via_provider(
    to_email: str,
    subject: str,
    html_content: str,
    unsubscribe_url: Optional[str] = None,
) -> Tuple[bool, str]:
    if BREVO_API_KEY:
        return await _send_brevo(to_email, subject, html_content, unsubscribe_url)
    elif RESEND_API_KEY:
        return await _send_resend(to_email, subject, html_content, unsubscribe_url)
    elif SMTP_USER and SMTP_PASSWORD:
        return await asyncio.to_thread(_send_smtp, to_email, subject, html_content, unsubscribe_url)
    else:
        logger.info(f"[EMAIL SIMULATION] To: '{to_email}' | Subject: '{subject}' | Unsub: {unsubscribe_url}")
        return True, "Email simulated (no credentials set)"


async def dispatch_email_alert(
    to_email: str,
    alert_type: str,
    course_code: str,
    section: str,
    title: str,
    message: str,
    available: int,
    capacity: int,
    instructor: str = "TBA",
    room: str = "TBA",
    schedule: str = "",
    detected_at: Optional[str] = None,
    sub_id: Optional[int] = None,
    uniqueness: Optional[str] = None,
    kind: str = "alert",
) -> Tuple[bool, str]:
    """Dispatch an alert email to a subscriber via the best available provider."""
    is_seat_open = alert_type == "SEAT_OPENED"
    if is_seat_open:
        seat_word = "seat" if int(available) == 1 else "seats"
        subject = f"Seat open: {course_code} Sec {section} ({int(available)} {seat_word})"
    else:
        subject = f"New section: {course_code} Sec {section}"

    unsubscribe_url = build_unsubscribe_url(sub_id, to_email)

    html_content = build_alert_html(
        alert_type=alert_type,
        course_code=course_code,
        section=section,
        title=title,
        available=available,
        capacity=capacity,
        instructor=instructor,
        room=room,
        schedule=schedule or "Schedule TBA",
        detected_at=detected_at,
        unsubscribe_url=unsubscribe_url,
    )

    ok, detail = await _dispatch_via_provider(to_email, subject, html_content, unsubscribe_url)
    await _record_send(
        kind=kind, to_email=to_email, success=ok, detail=detail, subscription_id=sub_id,
        uniqueness=uniqueness, course_code=course_code, section=section, alert_type=alert_type,
    )
    return ok, detail


async def send_welcome_email(
    to_email: str,
    course_code: str,
    section: str,
    title: str,
    sub_id: Optional[int] = None,
) -> bool:
    """Send short confirmation email when a student is added to seat alerts."""
    sec_display = f"Sec {section}" if section and section != "ALL" else "All Sections"
    subject = f"Added to seat alerts: {course_code} ({sec_display})"
    unsubscribe_url = build_unsubscribe_url(sub_id, to_email)
    html_content = build_welcome_html(
        course_code=course_code,
        section=section,
        title=title,
        unsubscribe_url=unsubscribe_url,
    )
    ok, detail = await _dispatch_via_provider(to_email, subject, html_content, unsubscribe_url)
    await _record_send(
        kind="welcome", to_email=to_email, success=ok, detail=detail, subscription_id=sub_id,
        course_code=course_code, section=section,
    )
    return ok
