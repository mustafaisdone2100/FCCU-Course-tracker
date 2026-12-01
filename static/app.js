/**
 * FCCU Seat Command — Spring 2027 Course & Seat Availability Frontend
 */

const PREFS_STORAGE_KEY = "fccu_command_prefs_v1";
const PAGE_SIZE = 50;
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const CRITICAL_DEADLINE_MS = 72 * 60 * 60 * 1000;

const DEFAULT_PREFS = {
  viewMode: "table",
  selectedDept: "ALL",
  selectedStatus: "all",
  selectedLevel: "ALL",
  selectedDay: "ALL",
  sortBy: "course_code",
  searchQuery: "",
};

const state = {
  activeTerm: "2027SP",
  terms: [],
  courses: [],
  departments: [],
  stats: null,
  alerts: [],
  removedSections: [],
  deadlines: [],
  empowerCatalogUrl: "https://mysis-fccollege.empower-xl.com/fusebox.cfm?fuseaction=CourseCatalog&rpt=1",
  pollIntervalSeconds: 30,
  searchQuery: DEFAULT_PREFS.searchQuery,
  selectedDept: DEFAULT_PREFS.selectedDept,
  selectedStatus: DEFAULT_PREFS.selectedStatus,
  selectedLevel: DEFAULT_PREFS.selectedLevel,
  selectedDay: DEFAULT_PREFS.selectedDay,
  sortBy: DEFAULT_PREFS.sortBy,
  viewMode: DEFAULT_PREFS.viewMode,
  currentPage: 1,
  soundEnabled: localStorage.getItem("fccu_sound") !== "false",
  desktopNotifications: typeof Notification !== "undefined" && Notification.permission === "granted",
  sendWelcomeEmail: true,
  autoSyncEnabled: true,
  syncCountdown: 30,
  countdownTimer: null,
  doomsdayTimer: null,
  eventSource: null,
  radarInitialized: false,
  knownNewIds: new Set(),
  knownBreachedIds: new Set(),
  seenAlertKeys: new Set(),
  instructorChanges: [],
  instructorKindFilter: "all",
};

// How long a teacher change stays highlighted in the catalog (matches the panel window)
const INSTRUCTOR_CHANGE_DAYS = 14;

let currentSubTarget = null;
let audioCtx = null;

// ==========================================
// Security & Formatting Helpers
// ==========================================

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;

    if (parsed.viewMode === "table" || parsed.viewMode === "grid") {
      state.viewMode = parsed.viewMode;
    }
    if (typeof parsed.selectedDept === "string") {
      state.selectedDept = parsed.selectedDept;
    }
    if (["all", "open", "low", "full", "new", "teacher", "watched", "removed"].includes(parsed.selectedStatus)) {
      state.selectedStatus = parsed.selectedStatus;
    }
    if (["ALL", "100", "200", "300", "400", "095"].includes(parsed.selectedLevel)) {
      state.selectedLevel = parsed.selectedLevel;
    }
    if (["ALL", "M", "T", "W", "R", "F", "S"].includes(parsed.selectedDay)) {
      state.selectedDay = parsed.selectedDay;
    }
    if (["course_code", "available_asc", "available_desc", "title", "dept"].includes(parsed.sortBy)) {
      state.sortBy = parsed.sortBy;
    }
    if (typeof parsed.searchQuery === "string") {
      state.searchQuery = parsed.searchQuery;
    }
  } catch (e) {
    console.warn("Could not parse saved preferences:", e);
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        viewMode: state.viewMode,
        selectedDept: state.selectedDept,
        selectedStatus: state.selectedStatus,
        selectedLevel: state.selectedLevel,
        selectedDay: state.selectedDay,
        sortBy: state.sortBy,
        searchQuery: state.searchQuery,
      })
    );
  } catch (e) {
    console.warn("Could not save preferences:", e);
  }
}

function syncControlsWithState() {
  const searchInput = document.getElementById("search-input");
  if (searchInput) searchInput.value = state.searchQuery;

  const sortSelect = document.getElementById("sort-select");
  if (sortSelect) sortSelect.value = state.sortBy;

  const deptSelect = document.getElementById("dept-select");
  if (deptSelect && Array.from(deptSelect.options).some((o) => o.value === state.selectedDept)) {
    deptSelect.value = state.selectedDept;
  }

  document.querySelectorAll(".chip[data-status]").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.status === state.selectedStatus);
  });
  document.querySelectorAll(".chip[data-level]").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.level === state.selectedLevel);
  });
  document.querySelectorAll(".chip[data-day]").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.day === state.selectedDay);
  });

  const viewTableBtn = document.getElementById("view-table-btn");
  const viewGridBtn = document.getElementById("view-grid-btn");
  if (viewTableBtn && viewGridBtn) {
    const isTable = state.viewMode === "table";
    viewTableBtn.classList.toggle("active", isTable);
    viewTableBtn.setAttribute("aria-pressed", String(isTable));
    viewGridBtn.classList.toggle("active", !isTable);
    viewGridBtn.setAttribute("aria-pressed", String(!isTable));
  }
}

// ==========================================
// Audio, Desktop Notifications & Screen Shake
// ==========================================

function playAlertChime() {
  if (!state.soundEnabled) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioCtx) audioCtx = new AudioContextClass();
    if (audioCtx.state === "suspended") audioCtx.resume();

    const now = audioCtx.currentTime;

    const osc1 = audioCtx.createOscillator();
    const gain1 = audioCtx.createGain();
    osc1.type = "sine";
    osc1.frequency.setValueAtTime(659.25, now);
    gain1.gain.setValueAtTime(0.22, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.35);
    osc1.connect(gain1);
    gain1.connect(audioCtx.destination);
    osc1.start(now);
    osc1.stop(now + 0.35);

    const osc2 = audioCtx.createOscillator();
    const gain2 = audioCtx.createGain();
    osc2.type = "sine";
    osc2.frequency.setValueAtTime(880.0, now + 0.12);
    gain2.gain.setValueAtTime(0.26, now + 0.12);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.55);
    osc2.connect(gain2);
    gain2.connect(audioCtx.destination);
    osc2.start(now + 0.12);
    osc2.stop(now + 0.55);
  } catch (e) {
    console.warn("Could not play alert chime:", e);
  }
}

function triggerScreenShake() {
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return;
  }
  const workspace = document.getElementById("main-workspace");
  if (!workspace) return;
  workspace.classList.remove("is-shaking");
  void workspace.offsetWidth;
  workspace.classList.add("is-shaking");
  setTimeout(() => workspace.classList.remove("is-shaking"), 420);
}

function requestDesktopNotification() {
  if (!("Notification" in window)) {
    showToast("Your browser does not support desktop notifications.", "warning");
    return;
  }
  Notification.requestPermission().then((perm) => {
    state.desktopNotifications = perm === "granted";
    updateNotificationBtnUI();
    if (perm === "granted") {
      showToast("Desktop notifications enabled.", "success");
      sendNotification("FCCU Seat Command", "You will be alerted when seats open up.");
    } else {
      showToast("Desktop notifications were disabled or denied.", "warning");
    }
  });
}

function sendNotification(title, body) {
  if (state.desktopNotifications && typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      new Notification(title, {
        body,
        icon: "/static/fccu-logo.png",
      });
    } catch (e) {
      console.warn("Desktop notification error:", e);
    }
  }
}

function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  const span = document.createElement("span");
  span.textContent = message;
  toast.appendChild(span);
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add("is-closing");
    setTimeout(() => toast.remove(), 280);
  }, 4000);
}

function updateSoundBtnUI() {
  const btn = document.getElementById("sound-toggle-btn");
  if (!btn) return;
  btn.innerHTML = state.soundEnabled
    ? `<span aria-hidden="true">🔊</span><span>Sound: On</span>`
    : `<span aria-hidden="true">🔇</span><span>Sound: Muted</span>`;
  btn.classList.toggle("is-active-setting", state.soundEnabled);
}

function updateNotificationBtnUI() {
  const btn = document.getElementById("notify-toggle-btn");
  if (!btn) return;
  btn.innerHTML = state.desktopNotifications
    ? `<span aria-hidden="true">🔔</span><span>Desktop Alerts: On</span>`
    : `<span aria-hidden="true">🔕</span><span>Desktop Notifications</span>`;
  btn.classList.toggle("is-active-setting", state.desktopNotifications);
}

function toggleSound() {
  state.soundEnabled = !state.soundEnabled;
  localStorage.setItem("fccu_sound", state.soundEnabled);
  updateSoundBtnUI();
  if (state.soundEnabled) playAlertChime();
  showToast(state.soundEnabled ? "Audio chimes enabled" : "Audio chimes muted", "info");
}

function updateWelcomeEmailBtnUI() {
  const btn = document.getElementById("welcome-email-toggle-btn");
  if (!btn) return;
  btn.innerHTML = state.sendWelcomeEmail
    ? `<span aria-hidden="true">📩</span><span>Welcome Email: On</span>`
    : `<span aria-hidden="true">📭</span><span>Welcome Email: Off</span>`;
  btn.classList.toggle("is-active-setting", state.sendWelcomeEmail);
}

async function toggleWelcomeEmailSetting() {
  const nextVal = !state.sendWelcomeEmail;
  try {
    const res = await adminFetch("/api/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ send_welcome_email: nextVal }),
    }, toggleWelcomeEmailSetting);
    if (!res) return;
    const data = await res.json();
    state.sendWelcomeEmail = Boolean(data.send_welcome_email);
    updateWelcomeEmailBtnUI();
    showToast(
      state.sendWelcomeEmail
        ? "Confirmation email enabled for new subscriptions."
        : "Confirmation email disabled for new subscriptions.",
      "info"
    );
  } catch (e) {
    showToast("Failed to update welcome email setting.", "warning");
  }
}

// ==========================================
// Live Status & Doomsday Clock
// ==========================================

function updateLiveLinkStatus(isActive, errorMsg = "") {
  const pill = document.getElementById("live-indicator");
  const textEl = document.getElementById("live-indicator-text");
  if (!pill || !textEl) return;

  if (isActive) {
    pill.classList.remove("is-severed");
    pill.classList.add("is-active");
    textEl.textContent = "EMPOWER LINK ACTIVE";
    pill.title = "Connected to Empower SIS monitor";
  } else {
    pill.classList.remove("is-active");
    pill.classList.add("is-severed");
    textEl.textContent = "LINK SEVERED";
    pill.title = errorMsg ? `Sync issue: ${errorMsg}` : "Empower SIS sync failed";
  }
}

async function loadConfig() {
  try {
    const res = await fetch("/api/config");
    const data = await res.json();
    if (Array.isArray(data.deadlines)) {
      state.deadlines = data.deadlines;
    }
    if (data.empower_catalog_url) {
      state.empowerCatalogUrl = data.empower_catalog_url;
      const linkEl = document.getElementById("empower-catalog-link");
      if (linkEl) linkEl.href = data.empower_catalog_url;
    }
    if (data.poll_interval_seconds) {
      state.pollIntervalSeconds = data.poll_interval_seconds;
    }
    if (typeof data.send_welcome_email === "boolean") {
      state.sendWelcomeEmail = data.send_welcome_email;
      updateWelcomeEmailBtnUI();
    }
  } catch (e) {
    console.error("Failed to load config:", e);
  } finally {
    startDoomsdayClock();
  }
}

function updateDoomsdayClock() {
  const bar = document.getElementById("doomsday-clock-bar");
  const labelEl = document.getElementById("doomsday-label");
  const sublabelEl = document.getElementById("doomsday-sublabel");
  const dEl = document.getElementById("dc-days");
  const hEl = document.getElementById("dc-hours");
  const mEl = document.getElementById("dc-mins");
  const sEl = document.getElementById("dc-secs");
  if (!bar || !labelEl || !dEl || !hEl || !mEl || !sEl) return;

  const now = Date.now();
  const nextDeadline = state.deadlines.find((d) => {
    const ts = Date.parse(d.target_iso);
    return Number.isFinite(ts) && ts > now;
  });

  if (!nextDeadline) {
    labelEl.textContent = state.deadlines.length ? "ADD-DROP CLOSED" : "DEADLINE UNAVAILABLE";
    if (sublabelEl) sublabelEl.textContent = state.deadlines.length ? "All registration deadlines have passed." : "";
    dEl.textContent = "00";
    hEl.textContent = "00";
    mEl.textContent = "00";
    sEl.textContent = "00";
    bar.classList.remove("is-critical");
    return;
  }

  const targetMs = Date.parse(nextDeadline.target_iso);
  const remaining = Math.max(0, targetMs - now);

  const days = Math.floor(remaining / (1000 * 60 * 60 * 24));
  const hours = Math.floor((remaining / (1000 * 60 * 60)) % 24);
  const mins = Math.floor((remaining / (1000 * 60)) % 60);
  const secs = Math.floor((remaining / 1000) % 60);

  labelEl.textContent = nextDeadline.label || "NEXT DEADLINE";
  if (sublabelEl) sublabelEl.textContent = nextDeadline.sublabel || "";

  dEl.textContent = String(days).padStart(2, "0");
  hEl.textContent = String(hours).padStart(2, "0");
  mEl.textContent = String(mins).padStart(2, "0");
  sEl.textContent = String(secs).padStart(2, "0");

  bar.classList.toggle("is-critical", remaining > 0 && remaining < CRITICAL_DEADLINE_MS);
}

function startDoomsdayClock() {
  if (state.doomsdayTimer) clearInterval(state.doomsdayTimer);
  updateDoomsdayClock();
  state.doomsdayTimer = setInterval(updateDoomsdayClock, 1000);
}

// ==========================================
// Server-Sent Events (SSE) & Real-Time Alerts
// ==========================================

function setupEventStream() {
  if (state.eventSource) {
    state.eventSource.close();
  }

  state.eventSource = new EventSource("/api/stream");

  state.eventSource.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === "seat_alert") {
        handleIncomingSeatAlert(payload.data);
      } else if (payload.type === "sync_completed") {
        handleSyncCompleted(payload.data);
      } else if (payload.type === "instructor_changes") {
        handleIncomingInstructorChanges(payload.data);
      } else if (payload.type === "sync_failed") {
        updateLiveLinkStatus(false, payload.data && payload.data.error);
      }
    } catch (e) {
      console.error("SSE parse error:", e);
    }
  };

  state.eventSource.onerror = () => {
    console.warn("SSE connection interrupted, waiting for automatic reconnect...");
  };
}

function handleIncomingSeatAlert(alertData) {
  if (!alertData) return;
  const alertKey = `${alertData.uniqueness || ""}_${alertData.alert_type || ""}_${alertData.created_at || ""}_${alertData.new_available || ""}`;
  if (state.seenAlertKeys.has(alertKey)) return;
  state.seenAlertKeys.add(alertKey);
  if (state.seenAlertKeys.size > 200) {
    const first = state.seenAlertKeys.values().next().value;
    state.seenAlertKeys.delete(first);
  }

  playAlertChime();
  triggerScreenShake();

  const isNewSec = alertData.alert_type === "NEW_SECTION";
  const notifTitle = isNewSec ? "New Section Detected — FCCU" : "Seat Opened — FCCU";
  sendNotification(notifTitle, alertData.message);

  state.alerts.unshift(alertData);
  updateAlertBadge();
  displayTopAlertBanner(alertData);

  if (isNewSec) {
    loadCourses(false);
  } else {
    const match = state.courses.find((c) => c.uniqueness === alertData.uniqueness);
    if (match) {
      match.available = alertData.new_available;
      match.capacity = alertData.capacity;
      match.enrolled = Math.max(0, alertData.capacity - alertData.new_available);
      match.is_full = alertData.new_available <= 0;
      match.seat_status = alertData.new_available <= 0 ? "full" : (alertData.new_available <= 3 ? "low" : "open");
      renderCourses();
      renderTopRadarFeed();
    } else {
      loadCourses(false);
    }
  }

  loadStats();
}

function displayTopAlertBanner(alertData) {
  const bannerContainer = document.getElementById("alert-banner-container");
  if (!bannerContainer) return;

  const isNewSec = alertData.alert_type === "NEW_SECTION";
  const icon = isNewSec ? "🆕" : "⚡";
  const timeText = new Date(alertData.created_at || Date.now()).toLocaleTimeString();

  bannerContainer.innerHTML = `
    <div class="alert-banner ${isNewSec ? "banner-new-section" : ""}" role="alert">
      <div class="alert-banner-content">
        <span class="alert-banner-icon" aria-hidden="true">${icon}</span>
        <div>
          <div>${escapeHtml(alertData.message)}</div>
          <div class="alert-banner-time">${escapeHtml(timeText)} &bull; Empower SIS Live Alert</div>
        </div>
      </div>
      <div class="alert-banner-actions">
        <button type="button" class="btn btn-emerald btn-sm" data-action="filter-course" data-code="${escapeHtml(alertData.course_code)}">View Course</button>
        <button type="button" class="btn btn-iron btn-sm" data-action="dismiss-banner">Dismiss</button>
      </div>
    </div>
  `;
}

function dismissBanner() {
  const bannerContainer = document.getElementById("alert-banner-container");
  if (bannerContainer) bannerContainer.innerHTML = "";
}

function handleSyncCompleted(syncData) {
  updateLiveLinkStatus(true);
  const timeEl = document.getElementById("last-sync-time");
  if (timeEl && syncData.last_sync) {
    timeEl.textContent = new Date(syncData.last_sync).toLocaleTimeString();
  }
  if (syncData.stats) {
    state.stats = syncData.stats;
    renderStats();
  }
  if (syncData.changes_count > 0 || syncData.alerts_count > 0 || syncData.instructor_changes_count > 0) {
    loadCourses(false);
    loadRemovedSections();
  }
  if (syncData.instructor_changes_count > 0) {
    loadInstructorChanges();
  }
}

function handleIncomingInstructorChanges(data) {
  const changes = (data && data.changes) || [];
  if (!changes.length) return;
  const first = changes[0];
  const label = changes.length === 1
    ? `${first.course_code} Sec ${first.section}: ${first.old_instructor} → ${first.new_instructor}`
    : `${changes.length} sections had instructor changes`;
  showToast(`👤 ${label}`, "info");
  loadInstructorChanges();
}

// ==========================================
// Instructor Changes (teacher changed / became TBD / assigned)
// ==========================================

function hasRecentInstructorChange(c) {
  if (!c || !c.instructor_changed_at) return false;
  const changedMs = new Date(c.instructor_changed_at).getTime();
  return Number.isFinite(changedMs) && Date.now() - changedMs <= INSTRUCTOR_CHANGE_DAYS * 86400000;
}

// Instructor name, plus a "was X" note when it changed recently
function instructorHtml(c, fallback = "TBA") {
  const name = escapeHtml(c.instructor || fallback);
  if (!hasRecentInstructorChange(c)) return name;
  const isTbd = String(c.instructor || "").trim().toUpperCase() === "TBD";
  const wasTbd = String(c.prev_instructor || "TBD").trim().toUpperCase() === "TBD";
  const cls = isTbd ? "instr-now-tbd" : (wasTbd ? "instr-assigned" : "instr-changed");
  return `<span class="instr-name ${cls}">${name}</span>` +
    `<span class="instr-was" title="Instructor changed on Empower">was ${escapeHtml(c.prev_instructor || "TBD")}</span>`;
}

function timeAgo(iso) {
  const ms = Math.max(0, Date.now() - new Date(iso).getTime());
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

async function loadInstructorChanges() {
  try {
    const res = await fetch(
      `/api/instructor-changes?term=${encodeURIComponent(state.activeTerm)}&days=${INSTRUCTOR_CHANGE_DAYS}`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.instructorChanges = data.changes || [];
    renderInstructorChanges();
  } catch (e) {
    console.error("Failed to load instructor changes:", e);
  }
}

function renderInstructorChanges() {
  const listEl = document.getElementById("instructor-changes-list");
  if (!listEl) return;
  const all = state.instructorChanges || [];
  const counts = {
    all: all.length,
    tbd: all.filter((x) => x.change_kind === "BECAME_TBD").length,
    changed: all.filter((x) => x.change_kind === "CHANGED").length,
    assigned: all.filter((x) => x.change_kind === "ASSIGNED").length,
  };
  const setText = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };
  setText("instructor-changes-badge", counts.all);
  setText("instr-count-all", counts.all);
  setText("instr-count-tbd", counts.tbd);
  setText("instr-count-changed", counts.changed);
  setText("instr-count-assigned", counts.assigned);

  document.querySelectorAll(".chip[data-instr-kind]").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.instrKind === state.instructorKindFilter);
  });

  const shown = state.instructorKindFilter === "all"
    ? all
    : all.filter((x) => x.change_kind === state.instructorKindFilter);

  if (!shown.length) {
    listEl.innerHTML = `
      <div class="radar-empty-state">
        <div class="radar-empty-title">${all.length ? "Nothing in this filter" : "No Instructor Changes Yet"}</div>
        <div class="radar-empty-desc">
          When a section's teacher is changed or set to TBD on Empower, it shows up here for ${INSTRUCTOR_CHANGE_DAYS} days.
        </div>
      </div>`;
    return;
  }

  const kindMeta = {
    BECAME_TBD: { label: "NOW TBD", cls: "kind-tbd" },
    CHANGED: { label: "CHANGED", cls: "kind-changed" },
    ASSIGNED: { label: "ASSIGNED", cls: "kind-assigned" },
  };

  listEl.innerHTML = shown.map((x) => {
    const meta = kindMeta[x.change_kind] || kindMeta.CHANGED;
    const seats = x.section_removed
      ? `<span class="instr-seats is-removed">Section removed</span>`
      : (x.capacity != null
        ? `<span class="instr-seats mono-num">${x.available} / ${x.capacity} seats</span>`
        : "");
    return `
      <article class="instr-change-item ${meta.cls}">
        <div class="instr-change-top">
          <strong class="radar-course-code">${escapeHtml(x.course_code)}</strong>
          <span class="section-badge">Sec ${escapeHtml(x.section)}</span>
          <span class="instr-kind-pill ${meta.cls}">${meta.label}</span>
          <span class="badge-time-pill" title="${escapeHtml(new Date(x.created_at).toLocaleString())}">${escapeHtml(timeAgo(x.created_at))}</span>
        </div>
        <div class="instr-change-title">${escapeHtml(x.title)}</div>
        <div class="instr-change-names">
          <span class="instr-old">${escapeHtml(x.old_instructor || "TBD")}</span>
          <span class="instr-arrow" aria-label="changed to">→</span>
          <span class="instr-new">${escapeHtml(x.new_instructor || "TBD")}</span>
          ${seats}
        </div>
        <div class="instr-change-actions">
          <button type="button" class="btn btn-iron btn-xs" data-action="filter-course" data-code="${escapeHtml(x.course_code)}">
            View sections →
          </button>
        </div>
      </article>`;
  }).join("");
}

// ==========================================
// API Data Loading
// ==========================================

async function loadStatus() {
  try {
    const res = await fetch("/api/status");
    const data = await res.json();
    const timeEl = document.getElementById("last-sync-time");
    if (timeEl) {
      timeEl.textContent = data.last_sync_time
        ? new Date(data.last_sync_time).toLocaleTimeString()
        : "Pending first sync";
    }
    updateLiveLinkStatus(!data.last_sync_error, data.last_sync_error || "");
  } catch (e) {
    updateLiveLinkStatus(false, "Cannot reach backend server");
  }
}

async function loadTerms() {
  try {
    const res = await fetch("/api/terms");
    const data = await res.json();
    state.terms = data.terms || [];
    state.activeTerm = data.default || "2027SP";
    renderTermSelector();
  } catch (e) {
    console.error("Failed to load terms:", e);
  }
}

async function loadDepartments() {
  try {
    const res = await fetch(`/api/departments?term=${encodeURIComponent(state.activeTerm)}`);
    const data = await res.json();
    state.departments = data.departments || [];
    renderDepartmentFilter();
  } catch (e) {
    console.error("Failed to load departments:", e);
  }
}

async function loadStats() {
  try {
    const res = await fetch(`/api/stats?term=${encodeURIComponent(state.activeTerm)}`);
    const data = await res.json();
    state.stats = data.stats;
    renderStats();
  } catch (e) {
    console.error("Failed to load stats:", e);
  }
}

async function loadAlerts() {
  try {
    const res = await fetch(`/api/alerts?term=${encodeURIComponent(state.activeTerm)}&limit=50`);
    const data = await res.json();
    state.alerts = data.alerts || [];
    updateAlertBadge();
  } catch (e) {
    console.error("Failed to load alerts:", e);
  }
}

async function loadRemovedSections() {
  try {
    const res = await fetch(`/api/removed-sections?term=${encodeURIComponent(state.activeTerm)}`);
    const data = await res.json();
    state.removedSections = data.removed_sections || [];
    const count = state.removedSections.length;
    const chipCount = document.getElementById("chip-removed-count");
    if (chipCount) chipCount.textContent = count;
    const statRem = document.getElementById("stat-removed-sections");
    if (statRem) statRem.textContent = count;
  } catch (e) {
    console.error("Failed to load removed sections:", e);
  }
}

async function loadCourses(showSpinner = true) {
  const loadingEl = document.getElementById("courses-loading");
  const containerEl = document.getElementById("courses-container");

  if (showSpinner && loadingEl && containerEl) {
    loadingEl.classList.remove("is-hidden");
    containerEl.classList.add("is-hidden");
  }

  try {
    const res = await fetch(`/api/courses?term=${encodeURIComponent(state.activeTerm)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.courses = data.courses || [];
    renderCourses();
    renderTopRadarFeed();
    state.radarInitialized = true;
  } catch (e) {
    console.error("Failed to load courses:", e);
    updateLiveLinkStatus(false, "Failed to fetch courses");
    showToast("Failed to fetch course data from server.", "warning");
  } finally {
    if (loadingEl) loadingEl.classList.add("is-hidden");
    if (containerEl) containerEl.classList.remove("is-hidden");
  }
}

async function loadAllData() {
  await Promise.all([
    loadCourses(true),
    loadStats(),
    loadDepartments(),
    loadAlerts(),
    loadRemovedSections(),
    loadStatus(),
    loadInstructorChanges(),
  ]);
  resetCountdown();
}

async function refreshFromEmpower() {
  const syncBtn = document.getElementById("sync-now-btn");
  if (!syncBtn) return;
  const origHtml = syncBtn.innerHTML;
  syncBtn.innerHTML = `<span aria-hidden="true">↻</span><span>Syncing...</span>`;
  syncBtn.disabled = true;

  try {
    const res = await fetch(`/api/refresh?term=${encodeURIComponent(state.activeTerm)}`, { method: "POST" });
    const data = await res.json();
    if (data.success) {
      updateLiveLinkStatus(true);
      const timeEl = document.getElementById("last-sync-time");
      if (timeEl && data.last_sync) {
        timeEl.textContent = new Date(data.last_sync).toLocaleTimeString();
      }
      showToast(`Synced with Empower (${data.courses_count} sections).`, "success");
      await Promise.all([
        loadCourses(false), loadStats(), loadDepartments(), loadRemovedSections(), loadInstructorChanges(),
      ]);
      resetCountdown();
    } else if (data.status === "already_refreshing") {
      showToast("Sync already in progress.", "info");
    } else {
      updateLiveLinkStatus(false, data.error || data.message || "Sync failed");
      showToast(`Sync failed: ${data.message || data.error}`, "warning");
    }
  } catch (e) {
    updateLiveLinkStatus(false, "Sync request failed");
    showToast("Sync request failed. Empower may be slow or unreachable.", "warning");
  } finally {
    syncBtn.innerHTML = origHtml;
    syncBtn.disabled = false;
  }
}

// ==========================================
// Actions: Watchlist, Copy, Simulate
// ==========================================

async function toggleWatchlist(uniqueness) {
  try {
    const res = await fetch("/api/watchlist/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uniqueness, term: state.activeTerm }),
    });
    const data = await res.json();

    const c = state.courses.find((item) => item.uniqueness === uniqueness);
    if (c) {
      c.is_watched = data.is_watched;
      renderCourses();
    }
    loadStats();
    showToast(data.is_watched ? "Added to watchlist." : "Removed from watchlist.", "info");
  } catch (e) {
    showToast("Failed to update watchlist.", "warning");
  }
}

async function triggerTestAlert(type = "seat_opened") {
  const isSection = type === "new_section";
  showToast(isSection ? "Simulating new section detection..." : "Simulating seat opening alert...", "info");
  try {
    const res = await fetch("/api/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term: state.activeTerm, type }),
    });
    const data = await res.json();
    if (data.success && data.alert) {
      handleIncomingSeatAlert(data.alert);
    }
  } catch (e) {
    showToast("Failed to trigger test alert.", "warning");
  }
}

async function triggerTestSeatDrop(seats = 1) {
  showToast(`Simulating ${seats} seat drop on Empower...`, "info");
  try {
    const res = await fetch("/api/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term: state.activeTerm, type: "seat_opened", seats }),
    });
    const data = await res.json();
    if (data.success && data.alert) {
      handleIncomingSeatAlert(data.alert);
    }
  } catch (e) {
    showToast("Failed to simulate seat drop.", "warning");
  }
}

async function triggerTestSeatFill(uniqueness) {
  showToast("Marking simulated seat as filled...", "info");
  try {
    const res = await fetch("/api/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term: state.activeTerm, type: "seat_filled", uniqueness }),
    });
    const data = await res.json();
    if (data.success && data.alert) {
      handleIncomingSeatAlert(data.alert);
    }
  } catch (e) {
    showToast("Failed to mark seat as filled.", "warning");
  }
}

// Turn Empower's raw schedule ("start:02/02/2027 T R 12:30 - 13:45 | start:02/04/2027 R 11:00 - 12:50")
// into readable meetings: [{ days: "Tue Thu", time: "12:30–13:45" }, { days: "Thu", time: "11:00–12:50" }]
const SCHEDULE_DAY_NAMES = { M: "Mon", T: "Tue", W: "Wed", R: "Thu", F: "Fri", S: "Sat", U: "Sun" };

function parseSchedule(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const seen = new Set();
  const meetings = [];
  for (const part of text.split("|")) {
    const cleaned = part.replace(/start:\s*\S+/gi, "").replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    const m = cleaned.match(/^((?:[MTWRFSU]\s*)+)(?:\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2}))?\s*$/);
    const meeting = m
      ? {
          days: m[1].replace(/\s+/g, "").split("").map((d) => SCHEDULE_DAY_NAMES[d] || d).join(" "),
          time: m[2] ? `${m[2]}–${m[3]}` : "Time TBA",
        }
      : { days: "", time: cleaned };
    const key = `${meeting.days}|${meeting.time}`;
    if (!seen.has(key)) {
      seen.add(key);
      meetings.push(meeting);
    }
  }
  return meetings;
}

function scheduleText(raw, fallback = "TBA") {
  const meetings = parseSchedule(raw);
  if (!meetings.length) return fallback;
  return meetings.map((mt) => (mt.days ? `${mt.days} ${mt.time}` : mt.time)).join(", ");
}

function scheduleHtml(raw, fallback = "TBA") {
  const meetings = parseSchedule(raw);
  if (!meetings.length) return `<span class="sched-line">${escapeHtml(fallback)}</span>`;
  return meetings
    .map(
      (mt) => `<span class="sched-line">${
        mt.days ? `<span class="sched-days">${escapeHtml(mt.days)}</span> ` : ""
      }<span class="sched-time mono-num">${escapeHtml(mt.time)}</span></span>`
    )
    .join("");
}

function formatCopyCourseDetails(c) {
  const code = (c.course_code || "").trim();
  const sec = (c.section || "").trim();
  const schedule = (c.schedule_raw || c.time_range || "TBA").trim();
  const instructor = (c.instructor || "TBA").trim();
  return `${code} Sec ${sec} | ${schedule} | ${instructor}`;
}

function copyCourseCode(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard
      .writeText(text)
      .then(() => showToast(`Copied "${text}" for Empower SIS.`, "success"))
      .catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    showToast(`Copied "${text}" for Empower SIS.`, "success");
  } catch (e) {
    showToast(`Course code: ${text}`, "info");
  }
  document.body.removeChild(ta);
}

// ==========================================
// Radar Rendering (NEW SECTIONS DETECTED & SEATS BREACHED)
// ==========================================

function renderTopRadarFeed() {
  const newSecList = document.getElementById("top-new-sections-list");
  const newBadge = document.getElementById("top-new-sections-badge");
  const appearedList = document.getElementById("top-seats-appeared-list");
  const appearedBadge = document.getElementById("top-seats-appeared-badge");

  if (!newSecList || !appearedList) return;

  const now = Date.now();
  const newSections = state.courses
    .filter((c) => {
      if (!c.is_new) return false;
      if (c.first_seen_at) {
        const age = now - new Date(c.first_seen_at).getTime();
        if (age > THREE_DAYS_MS) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const timeA = new Date(a.first_seen_at || a.last_updated_at || 0).getTime();
      const timeB = new Date(b.first_seen_at || b.last_updated_at || 0).getTime();
      return timeB - timeA;
    });

  if (newBadge) newBadge.textContent = newSections.length;

  const currentNewIds = new Set(newSections.map((c) => c.uniqueness));
  if (newSections.length === 0) {
    newSecList.innerHTML = `
      <div class="radar-empty-state">
        <div class="radar-empty-title">No New Sections Detected</div>
        <div class="radar-empty-desc">
          When departments open new sections during registration or Add/Drop, they appear here for up to 3 days.
        </div>
      </div>
    `;
  } else {
    const displayNew = newSections.slice(0, 8);
    newSecList.innerHTML = displayNew
      .map((c) => {
        const isFreshArrival = state.radarInitialized && !state.knownNewIds.has(c.uniqueness);
        let timeBadge = "";
        if (c.first_seen_at || c.last_updated_at) {
          const diffMs = Math.max(0, now - new Date(c.first_seen_at || c.last_updated_at).getTime());
          const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
          const timeLabel = diffHours < 1 ? "Just now" : diffHours < 24 ? `${diffHours}h ago` : `${Math.floor(diffHours / 24)}d ago`;
          timeBadge = `<span class="badge-time-pill">${escapeHtml(timeLabel)}</span>`;
        }

        return `
          <article class="radar-item-card radar-item-new ${isFreshArrival ? "radar-item-enter" : ""}">
            <div class="radar-item-header">
              <div class="radar-item-code-group">
                <strong class="radar-course-code">${escapeHtml(c.course_code)}</strong>
                <span class="section-badge">Sec ${escapeHtml(c.section)}</span>
                <span class="badge-new-pill">NEW</span>
                ${timeBadge}
              </div>
              <span class="avail-chip-open">${c.available}/${c.capacity} Available</span>
            </div>
            <div class="radar-item-title">${escapeHtml(c.title)}</div>
            <div class="radar-item-meta">
              <span class="instr-cell">Instructor: ${instructorHtml(c)}</span>
              <span>Room: ${escapeHtml(c.classroom || "TBA")}</span>
              <span class="radar-sched">${scheduleHtml(c.schedule_raw || c.time_range)}</span>
            </div>
            <div class="radar-item-actions">
              <button
                type="button"
                class="btn btn-iron btn-xs"
                data-action="copy-code"
                data-copy="${escapeHtml(formatCopyCourseDetails(c))}"
                title="Copy course code, section, timings, and instructor"
              >
                📋 Copy Code
              </button>
              <div class="radar-btn-row">
                <button
                  type="button"
                  class="btn-notify-sm"
                  data-action="open-subscribe"
                  data-uniqueness="${escapeHtml(c.uniqueness)}"
                  data-code="${escapeHtml(c.course_code)}"
                  data-section="${escapeHtml(c.section)}"
                  data-title="${escapeHtml(c.title)}"
                >
                  🔔 Subscribe
                </button>
                <button
                  type="button"
                  class="btn btn-iron btn-xs"
                  data-action="filter-course"
                  data-code="${escapeHtml(c.course_code)}"
                >
                  View &rarr;
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");

    if (newSections.length > 8) {
      newSecList.innerHTML += `
        <div class="radar-more-wrap">
          <button type="button" class="btn btn-iron btn-xs" data-action="filter-status" data-status="new">
            View all ${newSections.length} new sections &rarr;
          </button>
        </div>
      `;
    }
  }
  state.knownNewIds = currentNewIds;

  // RIGHT PANEL: SEATS BREACHED (1-2 Seats Available)
  const appearedCourses = state.courses
    .filter((c) => c.available > 0 && c.available <= 2)
    .sort((a, b) => a.available - b.available || a.course_code.localeCompare(b.course_code));

  if (appearedBadge) appearedBadge.textContent = appearedCourses.length;

  const currentBreachedIds = new Set(appearedCourses.map((c) => c.uniqueness));
  if (appearedCourses.length === 0) {
    appearedList.innerHTML = `
      <div class="radar-empty-state">
        <div class="radar-empty-title">Radar Scanning Active</div>
        <div class="radar-empty-desc">
          Monitoring Empower every ${state.pollIntervalSeconds}s. Sections with 1–2 seats open appear here automatically until filled.
        </div>
      </div>
    `;
  } else {
    appearedList.innerHTML = appearedCourses
      .map((c) => {
        const isFreshArrival = state.radarInitialized && !state.knownBreachedIds.has(c.uniqueness);
        const urgencyBadge =
          c.available === 1
            ? `<span class="badge-urgent-one">1 SEAT LEFT</span>`
            : `<span class="badge-urgent-two">2 SEATS LEFT</span>`;

        return `
          <article class="radar-item-card radar-item-appeared ${isFreshArrival ? "radar-item-enter" : ""}">
            <div class="radar-item-header">
              <div class="radar-item-code-group">
                <strong class="radar-course-code">${escapeHtml(c.course_code)}</strong>
                <span class="section-badge">Sec ${escapeHtml(c.section)}</span>
                ${urgencyBadge}
              </div>
              <span class="avail-chip-low">${c.available} / ${c.capacity} Available</span>
            </div>
            <div class="radar-item-title">${escapeHtml(c.title)}</div>
            <div class="radar-item-meta">
              <span class="instr-cell">Instructor: ${instructorHtml(c)}</span>
              <span>Room: ${escapeHtml(c.classroom || "TBA")}</span>
              <span class="radar-sched">${scheduleHtml(c.schedule_raw || c.time_range)}</span>
            </div>
            <div class="radar-item-actions">
              <div class="radar-btn-row">
                <button
                  type="button"
                  class="btn btn-iron btn-xs"
                  data-action="copy-code"
                  data-copy="${escapeHtml(formatCopyCourseDetails(c))}"
                  title="Copy course code, section, timings, and instructor"
                >
                  📋 Copy Code
                </button>
                <button
                  type="button"
                  class="btn btn-iron btn-xs"
                  data-action="mark-filled"
                  data-uniqueness="${escapeHtml(c.uniqueness)}"
                  title="Simulate seat filled (Admin test)"
                >
                  ✕ Mark Filled
                </button>
              </div>
              <div class="radar-btn-row">
                <button
                  type="button"
                  class="btn-notify-sm"
                  data-action="open-subscribe"
                  data-uniqueness="${escapeHtml(c.uniqueness)}"
                  data-code="${escapeHtml(c.course_code)}"
                  data-section="${escapeHtml(c.section)}"
                  data-title="${escapeHtml(c.title)}"
                >
                  🔔 Subscribe
                </button>
                <button
                  type="button"
                  class="btn btn-iron btn-xs"
                  data-action="filter-course"
                  data-code="${escapeHtml(c.course_code)}"
                >
                  View &rarr;
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  }
  state.knownBreachedIds = currentBreachedIds;
}

// ==========================================
// Selectors, Stats, Targeting & Catalog Views
// ==========================================

function renderTermSelector() {
  const select = document.getElementById("term-select");
  if (!select) return;

  select.innerHTML = state.terms
    .map(
      (t) =>
        `<option value="${escapeHtml(t.id)}" ${t.id === state.activeTerm ? "selected" : ""}>${escapeHtml(t.name)}</option>`
    )
    .join("");

  select.onchange = (e) => {
    state.activeTerm = e.target.value;
    state.selectedDept = "ALL";
    state.searchQuery = "";
    state.currentPage = 1;
    state.radarInitialized = false;
    state.knownNewIds.clear();
    state.knownBreachedIds.clear();
    savePrefs();
    syncControlsWithState();
    loadAllData();
  };
}

function renderDepartmentFilter() {
  const select = document.getElementById("dept-select");
  if (!select) return;

  const totalSections = state.departments.reduce((sum, d) => sum + d.count, 0);
  const validDepts = new Set(state.departments.map((d) => d.dept));
  if (state.selectedDept !== "ALL" && validDepts.size > 0 && !validDepts.has(state.selectedDept)) {
    state.selectedDept = "ALL";
    savePrefs();
  }

  let html = `<option value="ALL">All Departments (${totalSections})</option>`;
  html += state.departments
    .map(
      (d) =>
        `<option value="${escapeHtml(d.dept)}" ${d.dept === state.selectedDept ? "selected" : ""}>${escapeHtml(d.dept)} &mdash; ${d.count} sections</option>`
    )
    .join("");

  select.innerHTML = html;
  select.onchange = (e) => {
    state.selectedDept = e.target.value;
    state.currentPage = 1;
    savePrefs();
    renderCourses();
  };
}

function renderStats() {
  if (!state.stats) return;
  const s = state.stats;

  document.getElementById("stat-total-courses").textContent = s.total_courses || 0;
  document.getElementById("stat-total-sections").textContent = `${s.total_sections || 0} sections`;
  document.getElementById("stat-avail-seats").textContent = s.total_available || 0;
  document.getElementById("stat-enrolled").textContent = `${s.total_enrolled || 0} enrolled`;
  document.getElementById("stat-full-count").textContent = s.full_sections || 0;
  document.getElementById("stat-low-count").textContent = `${s.low_sections || 0} low seats`;

  const newSecEl = document.getElementById("stat-new-sections");
  if (newSecEl) newSecEl.textContent = s.new_sections || 0;

  const remCount = s.removed_sections_count || 0;
  const remSecEl = document.getElementById("stat-removed-sections");
  if (remSecEl) remSecEl.textContent = remCount;

  const chipRemEl = document.getElementById("chip-removed-count");
  if (chipRemEl) chipRemEl.textContent = remCount;

  document.getElementById("stat-watched-count").textContent = s.watched_count || 0;
}

function updateAlertBadge() {
  const badge = document.getElementById("alerts-badge");
  if (!badge) return;
  badge.textContent = state.alerts.length;
  badge.classList.toggle("is-hidden", state.alerts.length === 0);
}

function getActiveFilterCount() {
  let count = 0;
  if (state.selectedStatus !== "all") count++;
  if (state.selectedLevel !== "ALL") count++;
  if (state.selectedDay !== "ALL") count++;
  if (state.selectedDept !== "ALL") count++;
  if (state.searchQuery.trim() !== "") count++;
  return count;
}

function updateTargetingStatusUI() {
  const count = getActiveFilterCount();
  const badge = document.getElementById("active-filter-count");
  const clearBtn = document.getElementById("clear-filters-btn");
  const csvBtn = document.getElementById("export-csv-btn");

  if (badge) {
    badge.textContent = `${count} active`;
    badge.classList.toggle("is-hidden", count === 0);
  }
  if (clearBtn) {
    clearBtn.disabled = count === 0;
  }
  if (csvBtn) {
    // Removed view keeps its own single CSV button inside the Removed view banner
    csvBtn.classList.toggle("is-hidden", state.selectedStatus === "removed");
  }
}

function renderPaginationBar(totalItems, totalPages, startIdx, endIdx) {
  if (totalPages <= 1) return "";

  const pages = [];
  const curr = state.currentPage;

  for (let p = 1; p <= totalPages; p++) {
    if (p === 1 || p === totalPages || (p >= curr - 1 && p <= curr + 1)) {
      pages.push(p);
    } else if (pages[pages.length - 1] !== "...") {
      pages.push("...");
    }
  }

  return `
    <nav class="pagination-bar forged-plate" aria-label="Course catalog pagination">
      <div class="pagination-info mono-num">
        Showing ${startIdx + 1}&ndash;${endIdx} of ${totalItems}
      </div>
      <div class="pagination-controls">
        <button
          type="button"
          class="btn btn-iron btn-sm"
          data-action="page"
          data-page="${curr - 1}"
          ${curr <= 1 ? "disabled" : ""}
        >
          &larr; Prev
        </button>
        ${pages
          .map((p) => {
            if (p === "...") {
              return `<span class="page-ellipsis" aria-hidden="true">...</span>`;
            }
            return `
              <button
                type="button"
                class="chip mono-num ${p === curr ? "active" : ""}"
                data-action="page"
                data-page="${p}"
                aria-label="Page ${p}"
                ${p === curr ? 'aria-current="page"' : ""}
              >
                ${p}
              </button>
            `;
          })
          .join("")}
        <button
          type="button"
          class="btn btn-iron btn-sm"
          data-action="page"
          data-page="${curr + 1}"
          ${curr >= totalPages ? "disabled" : ""}
        >
          Next &rarr;
        </button>
      </div>
    </nav>
  `;
}

function renderCourses() {
  const container = document.getElementById("courses-container");
  if (!container) return;

  updateTargetingStatusUI();

  // Removed / Cancelled Sections View
  if (state.selectedStatus === "removed") {
    const filteredRemoved = state.removedSections.filter((c) => {
      if (state.selectedDept !== "ALL" && c.dept !== state.selectedDept) return false;
      if (state.searchQuery.trim()) {
        const q = state.searchQuery.toLowerCase().trim();
        const match =
          (c.course_code || "").toLowerCase().includes(q) ||
          (c.title || "").toLowerCase().includes(q) ||
          (c.instructor && c.instructor.toLowerCase().includes(q)) ||
          (c.classroom && c.classroom.toLowerCase().includes(q));
        if (!match) return false;
      }
      return true;
    });

    document.getElementById("filtered-count").textContent = `${filteredRemoved.length} cancelled section${filteredRemoved.length === 1 ? "" : "s"} shown`;

    const removedHeaderHtml = `
      <div class="removed-banner-box forged-plate">
        <div class="removed-banner-info">
          <span class="removed-banner-icon" aria-hidden="true">🗑️</span>
          <div>
            <strong class="removed-banner-title">Removed Sections (${filteredRemoved.length})</strong>
            <div class="removed-banner-desc">
              Sections previously listed on Empower SIS for Spring 2027 that have been cancelled or dropped.
            </div>
          </div>
        </div>
        <div class="removed-banner-actions">
          <button type="button" class="btn btn-danger-iron btn-sm" data-action="export-removed-csv">
            📥 Download Removed CSV
          </button>
          <button type="button" class="btn btn-iron btn-sm" data-action="reset-filters">
            &larr; Back to Active Courses
          </button>
        </div>
      </div>
    `;

    if (filteredRemoved.length === 0) {
      container.innerHTML = `
        ${removedHeaderHtml}
        <div class="empty-state forged-plate">
          <div class="empty-icon" aria-hidden="true">✅</div>
          <h3>No removed sections found</h3>
          <p>No cancelled course sections match your current search or department filter.</p>
          <button type="button" class="btn btn-iron" data-action="reset-filters">Clear filters</button>
        </div>
      `;
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filteredRemoved.length / PAGE_SIZE));
    if (state.currentPage > totalPages) state.currentPage = totalPages;
    const startIdx = (state.currentPage - 1) * PAGE_SIZE;
    const endIdx = Math.min(filteredRemoved.length, startIdx + PAGE_SIZE);
    const pagedRemoved = filteredRemoved.slice(startIdx, endIdx);
    const paginationHtml = renderPaginationBar(filteredRemoved.length, totalPages, startIdx, endIdx);

    const listHtml =
      state.viewMode === "grid"
        ? `<div class="courses-grid">${pagedRemoved.map(renderRemovedCourseCard).join("")}</div>`
        : renderRemovedCourseTable(pagedRemoved);

    container.innerHTML = `${removedHeaderHtml}${listHtml}${paginationHtml}`;
    return;
  }

  // Active Undergraduate Catalog Filtering
  const filtered = state.courses.filter((c) => {
    if (state.selectedDept !== "ALL" && c.dept !== state.selectedDept) return false;

    const codeClean = (c.code || "").trim().toUpperCase();
    if (!codeClean.includes("095") && codeClean !== "95") {
      const matchNum = codeClean.match(/\d+/);
      if (matchNum) {
        const num = parseInt(matchNum[0], 10);
        if (num < 100 || num >= 500) return false;
      }
    }

    if (state.selectedLevel !== "ALL") {
      if (state.selectedLevel === "095") {
        if (!codeClean.includes("095") && codeClean !== "95") return false;
      } else {
        const prefix = state.selectedLevel[0];
        if (!codeClean.startsWith(prefix) || codeClean.length < 3) return false;
      }
    }

    if (state.selectedStatus === "open" && c.available <= 3) return false;
    if (state.selectedStatus === "low" && (c.available <= 0 || c.available > 3)) return false;
    if (state.selectedStatus === "full" && c.available > 0) return false;
    if (state.selectedStatus === "watched" && !c.is_watched) return false;
    if (state.selectedStatus === "new" && !c.is_new) return false;
    if (state.selectedStatus === "teacher" && !hasRecentInstructorChange(c)) return false;

    if (state.selectedDay !== "ALL") {
      if (!c.days || !c.days.includes(state.selectedDay)) return false;
    }

    if (state.searchQuery.trim()) {
      const q = state.searchQuery.toLowerCase().trim();
      const match =
        (c.course_code || "").toLowerCase().includes(q) ||
        (c.title || "").toLowerCase().includes(q) ||
        (c.instructor && c.instructor.toLowerCase().includes(q)) ||
        (c.classroom && c.classroom.toLowerCase().includes(q));
      if (!match) return false;
    }

    return true;
  });

  filtered.sort((a, b) => {
    if (state.sortBy === "available_asc") return a.available - b.available;
    if (state.sortBy === "available_desc") return b.available - a.available;
    if (state.sortBy === "title") return (a.title || "").localeCompare(b.title || "");
    if (state.sortBy === "dept") return (a.dept || "").localeCompare(b.dept || "");
    return (a.course_code || "").localeCompare(b.course_code || "") || (a.section || "").localeCompare(b.section || "");
  });

  document.getElementById("filtered-count").textContent = `${filtered.length} section${filtered.length === 1 ? "" : "s"} shown`;

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state forged-plate">
        <div class="empty-icon" aria-hidden="true">⌕</div>
        <h3>No matching courses found</h3>
        <p>Try clearing your targeting filters or searching a different course code or instructor.</p>
        <button type="button" class="btn btn-iron" data-action="reset-filters">Clear filters</button>
      </div>
    `;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.currentPage > totalPages) state.currentPage = totalPages;
  const startIdx = (state.currentPage - 1) * PAGE_SIZE;
  const endIdx = Math.min(filtered.length, startIdx + PAGE_SIZE);
  const pageItems = filtered.slice(startIdx, endIdx);

  const mainViewHtml =
    state.viewMode === "grid"
      ? `<div class="courses-grid">${pageItems.map(renderCourseCard).join("")}</div>`
      : renderCourseTable(pageItems);

  const paginationHtml = renderPaginationBar(filtered.length, totalPages, startIdx, endIdx);
  container.innerHTML = `${mainViewHtml}${paginationHtml}`;
}

function renderCourseCard(c) {
  const cap = c.capacity || 0;
  const enrolled = Math.max(0, c.enrolled || 0);
  const percentFilled = cap > 0 ? Math.min(100, Math.round((enrolled / cap) * 100)) : 0;

  let pillClass = "pill-open";
  let pillText = `${c.available} Open`;
  let progressClass = "fill-open";

  if (c.available <= 0) {
    pillClass = "pill-full";
    pillText = "Full";
    progressClass = "fill-full";
  } else if (c.available <= 3) {
    pillClass = "pill-low";
    pillText = `${c.available} Left`;
    progressClass = "fill-low";
  }

  const allDays = ["M", "T", "W", "R", "F", "S"];
  const daysHtml = allDays
    .map((d) => `<span class="day-chip ${c.days && c.days.includes(d) ? "active-day" : ""}">${d}</span>`)
    .join("");

  const watchLabel = c.is_watched
    ? `Remove ${c.course_code} Sec ${c.section} from watchlist`
    : `Add ${c.course_code} Sec ${c.section} to watchlist`;

  return `
    <article class="course-card forged-plate ${c.is_watched ? "is-watched" : ""}" id="card-${escapeHtml(c.uniqueness)}">
      <div>
        <div class="course-header">
          <div class="course-code-wrap">
            <span class="course-code-badge">${escapeHtml(c.course_code)}</span>
            <span class="section-badge">Sec ${escapeHtml(c.section)}</span>
            ${c.is_new ? `<span class="badge-new-pill">NEW</span>` : ""}
            <span class="dept-badge">${escapeHtml(c.dept)}</span>
          </div>
          <button
            type="button"
            class="btn-star ${c.is_watched ? "starred" : ""}"
            aria-label="${escapeHtml(watchLabel)}"
            aria-pressed="${c.is_watched ? "true" : "false"}"
            title="${escapeHtml(watchLabel)}"
            data-action="toggle-watch"
            data-uniqueness="${escapeHtml(c.uniqueness)}"
          >
            ${c.is_watched ? "★" : "☆"}
          </button>
        </div>

        <h3 class="course-title">${escapeHtml(c.title)}</h3>
      </div>

      <div class="seat-meter-wrap">
        <div class="seat-meter-header">
          <span class="mono-num">${c.available} / ${cap} Available seats</span>
          <span class="status-pill ${pillClass}">${pillText}</span>
        </div>
        <progress class="seat-progress ${progressClass}" value="${Math.min(enrolled, Math.max(1, cap))}" max="${Math.max(1, cap)}"></progress>
        <div class="seat-meter-footer mono-num">
          <span>${enrolled} Enrolled (${percentFilled}%)</span>
          <span>${escapeHtml(c.credit || "3.00")} Credits</span>
        </div>
      </div>

      <div class="course-meta">
        <div class="meta-row">
          <span class="meta-label">Instructor:</span>
          <strong class="meta-strong instr-cell">${instructorHtml(c)}</strong>
        </div>
        <div class="meta-row">
          <span class="meta-label">Room:</span>
          <span>${escapeHtml(c.classroom || "TBA")}</span>
        </div>
        <div class="meta-row meta-row-schedule">
          <div class="meta-days-group">
            <span class="meta-label">Days:</span>
            <div class="days-chips">${daysHtml}</div>
          </div>
          <span class="meta-time">${scheduleHtml(c.schedule_raw || c.time_range, "Schedule TBA")}</span>
        </div>
      </div>

      <div class="card-action-bar">
        <button
          type="button"
          class="btn-notify-card"
          data-action="open-subscribe"
          data-uniqueness="${escapeHtml(c.uniqueness)}"
          data-code="${escapeHtml(c.course_code)}"
          data-section="${escapeHtml(c.section)}"
          data-title="${escapeHtml(c.title)}"
        >
          <span aria-hidden="true">🔔</span>
          <span>Subscribe</span>
        </button>
      </div>
    </article>
  `;
}

function renderCourseTable(courses) {
  return `
    <div class="table-shell forged-plate">
      <div class="table-wrap">
        <table class="courses-table courses-table-live">
          <thead>
            <tr>
              <th>Watch</th>
              <th>Code</th>
              <th>Sec</th>
              <th>Title</th>
              <th>Instructor</th>
              <th>Schedule</th>
              <th>Room</th>
              <th>Seats</th>
              <th>Status</th>
              <th>Alert</th>
            </tr>
          </thead>
          <tbody>
            ${courses
              .map((c) => {
                const pillClass = c.available <= 0 ? "pill-full" : c.available <= 3 ? "pill-low" : "pill-open";
                const pillText = c.available <= 0 ? "Full" : c.available <= 3 ? `${c.available} Left` : `${c.available} Open`;
                const watchLabel = c.is_watched
                  ? `Remove ${c.course_code} Sec ${c.section} from watchlist`
                  : `Add ${c.course_code} Sec ${c.section} to watchlist`;

                return `
                  <tr class="${c.is_watched ? "is-watched" : ""}">
                    <td class="td-watch">
                      <button
                        type="button"
                        class="btn-star ${c.is_watched ? "starred" : ""}"
                        aria-label="${escapeHtml(watchLabel)}"
                        aria-pressed="${c.is_watched ? "true" : "false"}"
                        data-action="toggle-watch"
                        data-uniqueness="${escapeHtml(c.uniqueness)}"
                      >
                        ${c.is_watched ? "★" : "☆"}
                      </button>
                    </td>
                    <td class="table-code td-code">${escapeHtml(c.course_code)}</td>
                    <td class="td-sec">
                      <span class="section-badge">${escapeHtml(c.section)}</span>
                      ${c.is_new ? `<span class="badge-new-pill">NEW</span>` : ""}
                    </td>
                    <td class="td-title">${escapeHtml(c.title)}</td>
                    <td class="td-instr" data-label="Instructor"><span class="instr-cell">${instructorHtml(c)}</span></td>
                    <td class="table-schedule td-sched" data-label="Schedule">${scheduleHtml(c.schedule_raw || c.time_range)}</td>
                    <td class="td-room" data-label="Room">${escapeHtml(c.classroom || "TBA")}</td>
                    <td class="table-seats mono-num td-seats"><strong>${c.available}</strong> / ${c.capacity}<span class="td-seats-word"> seats</span></td>
                    <td class="td-status"><span class="status-pill ${pillClass}">${pillText}</span></td>
                    <td class="td-alert">
                      <button
                        type="button"
                        class="btn-notify-sm"
                        data-action="open-subscribe"
                        data-uniqueness="${escapeHtml(c.uniqueness)}"
                        data-code="${escapeHtml(c.course_code)}"
                        data-section="${escapeHtml(c.section)}"
                        data-title="${escapeHtml(c.title)}"
                      >
                        🔔 Subscribe
                      </button>
                    </td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderRemovedCourseCard(c) {
  const removedDate = c.removed_at
    ? new Date(c.removed_at).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "Recently";

  return `
    <article class="course-card forged-plate is-removed" id="card-${escapeHtml(c.uniqueness)}">
      <div>
        <div class="course-header">
          <div class="course-code-wrap">
            <span class="course-code-badge course-code-removed">${escapeHtml(c.course_code)}</span>
            <span class="section-badge section-badge-removed">Sec ${escapeHtml(c.section)}</span>
            <span class="badge-cancelled-pill">CANCELLED</span>
            <span class="dept-badge">${escapeHtml(c.dept || "")}</span>
          </div>
        </div>
        <h3 class="course-title table-title-removed">${escapeHtml(c.title)}</h3>
      </div>

      <div class="removed-date-bar">
        <span>Dropped from Empower</span>
        <span class="mono-num">${escapeHtml(removedDate)}</span>
      </div>

      <div class="course-meta">
        <div class="meta-row">
          <span class="meta-label">Former Instructor:</span>
          <strong class="meta-strong">${escapeHtml(c.instructor || "TBA")}</strong>
        </div>
        <div class="meta-row">
          <span class="meta-label">Room:</span>
          <span>${escapeHtml(c.classroom || "TBA")}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Previous Schedule:</span>
          <span>${scheduleHtml(c.schedule_raw, "Schedule TBA")}</span>
        </div>
      </div>
    </article>
  `;
}

function renderRemovedCourseTable(courses) {
  return `
    <div class="table-shell forged-plate">
      <div class="table-wrap">
        <table class="courses-table courses-table-removed">
          <thead>
            <tr>
              <th>Status</th>
              <th>Code</th>
              <th>Sec</th>
              <th>Title</th>
              <th>Former Instructor</th>
              <th>Previous Schedule</th>
              <th>Room</th>
              <th>Removed At</th>
            </tr>
          </thead>
          <tbody>
            ${courses
              .map((c) => {
                const removedDate = c.removed_at
                  ? new Date(c.removed_at).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
                  : "Recently";
                return `
                  <tr class="is-removed-row">
                    <td class="td-status"><span class="badge-cancelled-pill">CANCELLED</span></td>
                    <td class="table-code-removed td-code">${escapeHtml(c.course_code)}</td>
                    <td class="td-sec"><span class="section-badge section-badge-removed">Sec ${escapeHtml(c.section)}</span></td>
                    <td class="table-title-removed td-title">${escapeHtml(c.title)}</td>
                    <td class="td-instr" data-label="Former instructor">${escapeHtml(c.instructor || "TBA")}</td>
                    <td class="table-schedule td-sched" data-label="Previous schedule">${scheduleHtml(c.schedule_raw)}</td>
                    <td class="td-room" data-label="Room">${escapeHtml(c.classroom || "TBA")}</td>
                    <td class="table-schedule mono-num td-removed" data-label="Removed">${escapeHtml(removedDate)}</td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ==========================================
// Filters, Pagination & Exports
// ==========================================

function filterToCourse(code) {
  state.searchQuery = code || "";
  state.selectedStatus = "all";
  state.currentPage = 1;
  savePrefs();
  syncControlsWithState();
  renderCourses();
  dismissBanner();

  const el = document.getElementById("courses-container");
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

function filterToStatus(status) {
  state.selectedStatus = status;
  state.currentPage = 1;
  savePrefs();
  syncControlsWithState();
  renderCourses();

  const el = document.getElementById("courses-container");
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

function resetFilters() {
  state.searchQuery = "";
  state.selectedDept = "ALL";
  state.selectedStatus = "all";
  state.selectedLevel = "ALL";
  state.selectedDay = "ALL";
  state.currentPage = 1;
  savePrefs();
  syncControlsWithState();
  renderCourses();
}

function exportToCSV() {
  if (state.selectedStatus === "removed") {
    exportRemovedToCSV();
    return;
  }

  if (!state.courses.length) {
    showToast("No courses to export.", "warning");
    return;
  }

  const headers = [
    "Term",
    "Course Code",
    "Section",
    "Title",
    "Credit",
    "Instructor",
    "Classroom",
    "Schedule",
    "Available Seats",
    "Total Capacity",
    "Enrolled",
    "Status",
  ];
  const rows = state.courses.map((c) => [
    c.term,
    `"${(c.course_code || "").replace(/"/g, '""')}"`,
    `"${(c.section || "").replace(/"/g, '""')}"`,
    `"${(c.title || "").replace(/"/g, '""')}"`,
    c.credit,
    `"${(c.instructor || "").replace(/"/g, '""')}"`,
    `"${(c.classroom || "").replace(/"/g, '""')}"`,
    `"${(c.schedule_raw || "").replace(/"/g, '""')}"`,
    c.available,
    c.capacity,
    c.enrolled,
    c.seat_status,
  ]);

  const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows.map((e) => e.join(","))].join("\n");
  const encodedUri = encodeURI(csvContent);
  const link = document.createElement("a");
  link.setAttribute("href", encodedUri);
  link.setAttribute("download", `FCCU_${state.activeTerm}_Courses.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  showToast("Exported course catalog to CSV.", "success");
}

function exportRemovedToCSV() {
  const term = state.activeTerm || "2027SP";
  let url = `/api/removed-sections/csv?term=${encodeURIComponent(term)}`;

  if (state.selectedStatus === "removed") {
    if (state.searchQuery && state.searchQuery.trim()) {
      url += `&search=${encodeURIComponent(state.searchQuery.trim())}`;
    }
    if (state.selectedDept && state.selectedDept !== "ALL") {
      url += `&dept=${encodeURIComponent(state.selectedDept)}`;
    }
  }

  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", `FCCU_Removed_Sections_${term}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  showToast("Downloading Removed Sections CSV...", "success");
}

// ==========================================
// Background Polling Timer
// ==========================================

function startCountdownTimer() {
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  state.syncCountdown = state.pollIntervalSeconds || 30;

  state.countdownTimer = setInterval(() => {
    if (!state.autoSyncEnabled) return;
    state.syncCountdown--;
    const el = document.getElementById("sync-countdown");
    if (el) el.textContent = `${state.syncCountdown}s`;

    if (state.syncCountdown <= 0) {
      state.syncCountdown = state.pollIntervalSeconds || 30;
      refreshFromEmpower();
    }
  }, 1000);
}

function resetCountdown() {
  state.syncCountdown = state.pollIntervalSeconds || 30;
  const el = document.getElementById("sync-countdown");
  if (el) el.textContent = `${state.syncCountdown}s`;
}

// ==========================================
// Command Gear Menu & Modals (Esc Support)
// ==========================================

function closeCommandMenu() {
  const dropdown = document.getElementById("command-menu-dropdown");
  const btn = document.getElementById("command-menu-btn");
  if (dropdown) dropdown.classList.remove("is-open");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function toggleCommandMenu() {
  const dropdown = document.getElementById("command-menu-dropdown");
  const btn = document.getElementById("command-menu-btn");
  if (!dropdown || !btn) return;
  const isOpen = dropdown.classList.toggle("is-open");
  btn.setAttribute("aria-expanded", String(isOpen));
}

function openModal(modalId) {
  closeCommandMenu();
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.classList.add("is-open");
}

function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.classList.remove("is-open");
  if (modalId === "subscribe-modal") {
    currentSubTarget = null;
  }
}

function closeTopmostModal() {
  const openModals = Array.from(document.querySelectorAll(".modal-overlay.is-open"));
  if (openModals.length > 0) {
    closeModal(openModals[openModals.length - 1].id);
    return true;
  }
  const dropdown = document.getElementById("command-menu-dropdown");
  if (dropdown && dropdown.classList.contains("is-open")) {
    closeCommandMenu();
    return true;
  }
  return false;
}

function openAlertsModal() {
  const list = document.getElementById("alerts-modal-list");
  if (!list) return;

  if (state.alerts.length === 0) {
    list.innerHTML = `
      <div class="empty-state">
        <p>No seat change alerts recorded yet. When a seat opens or a section is added, it will appear here.</p>
      </div>
    `;
  } else {
    list.innerHTML = state.alerts
      .map(
        (a) => `
          <div class="alert-item">
            <div class="alert-item-msg">${escapeHtml(a.message)}</div>
            <div class="alert-time">${escapeHtml(new Date(a.created_at || Date.now()).toLocaleString())}</div>
          </div>
        `
      )
      .join("");
  }

  openModal("alerts-modal");
}

function openSubscribeModal(uniqueness, courseCode, section, title) {
  currentSubTarget = { uniqueness, courseCode, section, title };
  document.getElementById("sub-modal-code").textContent = courseCode || "";
  document.getElementById("sub-modal-sec").textContent = `Sec ${section || ""}`;
  document.getElementById("sub-modal-title").textContent = title || "";

  const savedEmail = localStorage.getItem("fccu_user_email") || "";
  const emailInput = document.getElementById("sub-email-input");
  if (emailInput) emailInput.value = savedEmail;

  document.getElementById("sub-opt-seat").checked = true;
  document.getElementById("sub-opt-newsec").checked = true;

  const statusMsg = document.getElementById("sub-status-msg");
  statusMsg.className = "status-banner is-hidden";
  statusMsg.textContent = "";

  openModal("subscribe-modal");
  if (emailInput) emailInput.focus();
}

async function submitSubscription(e) {
  e.preventDefault();
  if (!currentSubTarget) return;

  const emailInput = document.getElementById("sub-email-input");
  const email = emailInput.value.trim();
  const notifySeatOpen = document.getElementById("sub-opt-seat").checked;
  const notifyNewSection = document.getElementById("sub-opt-newsec").checked;
  const submitBtn = document.getElementById("sub-submit-btn");
  const statusMsg = document.getElementById("sub-status-msg");

  if (!email) return;
  if (!notifySeatOpen && !notifyNewSection) {
    statusMsg.className = "status-banner status-error";
    statusMsg.textContent = "Please select at least one notification option.";
    return;
  }

  localStorage.setItem("fccu_user_email", email);

  const origBtn = submitBtn.innerHTML;
  submitBtn.disabled = true;
  submitBtn.innerHTML = `<span aria-hidden="true">⏳</span><span>Subscribing...</span>`;

  try {
    const res = await fetch("/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        course_code: currentSubTarget.courseCode,
        section: currentSubTarget.section,
        uniqueness: currentSubTarget.uniqueness,
        title: currentSubTarget.title,
        term: state.activeTerm,
        notify_seat_open: notifySeatOpen,
        notify_new_section: notifyNewSection,
      }),
    });
    const data = await res.json();

    if (res.ok && data.success) {
      statusMsg.className = "status-banner status-success";
      statusMsg.innerHTML = `<strong>Alert Active.</strong> We will email <em>${escapeHtml(email)}</em> immediately when a seat opens or new section is added.`;
      showToast(`Subscribed to ${currentSubTarget.courseCode} Sec ${currentSubTarget.section}.`, "success");
      setTimeout(() => closeModal("subscribe-modal"), 1700);
    } else {
      statusMsg.className = "status-banner status-error";
      statusMsg.textContent = data.detail || "Failed to save subscription.";
    }
  } catch (err) {
    statusMsg.className = "status-banner status-error";
    statusMsg.textContent = "Network error. Please try again.";
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerHTML = origBtn;
  }
}

async function updateEmailProviderBadge() {
  const badge = document.getElementById("test-email-provider-badge");
  if (!badge) return;

  badge.className = "provider-badge mono-num";
  try {
    const res = await fetch("/api/email/status");
    const data = await res.json();
    renderSenderWarning(data);
    if (data.provider === "resend_api" && data.uses_test_sender) {
      badge.textContent = "Resend test sender (students blocked)";
      badge.classList.add("is-blocked");
      badge.title = data.hint || "";
    } else if (data.provider === "resend_api") {
      badge.textContent = "Resend API (Ready)";
      badge.classList.add("is-ready");
      badge.title = "Emails send over HTTPS via Resend API.";
    } else if (data.provider === "brevo_api") {
      badge.textContent = "Brevo API (Ready)";
      badge.classList.add("is-ready");
      badge.title = "Emails send over HTTPS via Brevo API.";
    } else if (data.is_smtp_blocked) {
      badge.textContent = "Gmail (Blocked by Render)";
      badge.classList.add("is-blocked");
      badge.title = "Render Free Tier blocks SMTP ports 465/587. Use RESEND_API_KEY.";
    } else if (data.provider === "gmail_smtp") {
      badge.textContent = "Gmail SMTP";
      badge.classList.add("is-warn");
    } else {
      badge.textContent = "Simulation Only";
    }
  } catch (e) {
    badge.textContent = "Provider: Unknown";
  }
}

async function sendTestDigest() {
  showToast("Sending a test summary of the last hour's changes...", "info");
  try {
    const res = await adminFetch("/api/admin/digest/test?minutes=60", { method: "POST" }, sendTestDigest);
    if (!res) return;
    const data = await res.json();
    if (!res.ok) {
      showToast(data.detail || "Could not send the test summary.", "warning");
      return;
    }
    if (data.success) {
      const c = data.counts || {};
      const total = (c.freed || 0) + (c.new || 0) + (c.removed || 0) + (c.instructors || 0) + (c.full || 0);
      showToast(`Test summary sent to ${data.sent_to} (${total} change${total === 1 ? "" : "s"} in the last hour).`, "success");
    } else {
      showToast(`Summary email failed: ${data.detail}`, "warning");
    }
  } catch (e) {
    showToast("Could not send the test summary.", "warning");
  }
}

// ==========================================
// Admin: password unlock, All Alerts & Emails
// ==========================================

const ADMIN_KEY_STORAGE = "fccu_admin_key";
let pendingAdminAction = null;

function getAdminKey() {
  try {
    return localStorage.getItem(ADMIN_KEY_STORAGE) || "";
  } catch (e) {
    return state.adminKeyFallback || "";
  }
}

function setAdminKey(value) {
  state.adminKeyFallback = value || "";
  try {
    if (value) localStorage.setItem(ADMIN_KEY_STORAGE, value);
    else localStorage.removeItem(ADMIN_KEY_STORAGE);
  } catch (e) {
    /* storage unavailable: keep it in memory for this visit */
  }
}

// fetch() for admin-only endpoints. Returns null (after asking for the password) when locked.
async function adminFetch(url, options = {}, retryAction = null) {
  const key = getAdminKey();
  if (!key) {
    requireAdmin(retryAction);
    return null;
  }
  const headers = Object.assign({}, options.headers || {}, { "X-Admin-Key": key });
  const res = await fetch(url, Object.assign({}, options, { headers }));
  if (res.status === 401) {
    setAdminKey("");
    showToast("Admin password needed (or it changed).", "warning");
    requireAdmin(retryAction);
    return null;
  }
  if (res.status === 503 || res.status === 429) {
    const data = await res.json().catch(() => ({}));
    showToast(data.detail || "Admin tools unavailable.", "warning");
    return null;
  }
  return res;
}

function requireAdmin(onUnlock) {
  pendingAdminAction = typeof onUnlock === "function" ? onUnlock : null;
  const statusEl = document.getElementById("admin-login-status");
  if (statusEl) statusEl.className = "test-email-status is-hidden";
  openModal("admin-login-modal");
  const input = document.getElementById("admin-password-input");
  if (input) {
    input.value = "";
    setTimeout(() => input.focus(), 50);
  }
}

async function submitAdminLogin(e) {
  e.preventDefault();
  const input = document.getElementById("admin-password-input");
  const statusEl = document.getElementById("admin-login-status");
  const key = (input ? input.value : "").trim();
  if (!key) return;
  const show = (cls, text) => {
    if (!statusEl) return;
    statusEl.className = `test-email-status ${cls}`;
    statusEl.textContent = text;
  };
  show("is-info", "Checking...");
  try {
    const res = await fetch("/api/admin/check", { headers: { "X-Admin-Key": key } });
    if (res.ok) {
      setAdminKey(key);
      closeModal("admin-login-modal");
      showToast("Admin tools unlocked on this browser.", "success");
      const action = pendingAdminAction;
      pendingAdminAction = null;
      if (action) action();
      return;
    }
    const data = await res.json().catch(() => ({}));
    show("is-error", data.detail || "Wrong password.");
  } catch (err) {
    show("is-error", "Could not reach the server.");
  }
}

function formatAdminTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return escapeHtml(iso);
  return escapeHtml(d.toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }));
}

state.admin = { subs: [], emails: [], totals: null, tab: "alerts", loadedAt: null };

function openAdminAlerts() {
  if (!getAdminKey()) {
    requireAdmin(openAdminAlerts);
    return;
  }
  openModal("admin-alerts-modal");
  switchAdminTab(state.admin.tab);
  loadAdminAlerts();
  loadAdminEmails();
}

function switchAdminTab(tab) {
  state.admin.tab = tab;
  document.querySelectorAll("[data-admin-tab]").forEach((b) => {
    const on = b.dataset.adminTab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.getElementById("admin-tab-alerts").classList.toggle("is-hidden", tab !== "alerts");
  document.getElementById("admin-tab-emails").classList.toggle("is-hidden", tab !== "emails");
}

async function loadAdminAlerts() {
  const table = document.getElementById("admin-alerts-table");
  if (table) table.innerHTML = `<tbody><tr><td class="admin-empty">Loading...</td></tr></tbody>`;
  const includeCancelled = document.getElementById("admin-show-cancelled").checked;
  try {
    const res = await adminFetch(`/api/admin/subscriptions?include_inactive=${includeCancelled}`, {}, openAdminAlerts);
    if (!res) return;
    const data = await res.json();
    state.admin.subs = data.subscriptions || [];
    const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setText("admin-alerts-count", data.active_count || 0);
    const summary = document.getElementById("admin-alerts-summary");
    if (summary) {
      summary.innerHTML = `
        <span><strong class="mono-num">${data.active_count || 0}</strong> active alerts</span>
        <span><strong class="mono-num">${data.student_count || 0}</strong> students</span>
        <span><strong class="mono-num">${data.course_count || 0}</strong> courses</span>`;
    }
    renderAdminAlerts();
  } catch (e) {
    if (table) table.innerHTML = `<tbody><tr><td class="admin-empty">Could not load alerts.</td></tr></tbody>`;
  }
}

function adminAlertFor(s) {
  const parts = [];
  if (s.notify_seat_open) parts.push("Seat opens");
  if (s.notify_new_section) parts.push("New section");
  return parts.join(" + ") || "—";
}

function adminLastEmailCell(s) {
  if (s.last_email_ok === null || s.last_email_ok === undefined) {
    return `<span class="admin-muted">No email yet</span>`;
  }
  const kind = s.last_email_kind === "welcome" ? "Welcome" : "Alert";
  const badge = s.last_email_ok
    ? `<span class="admin-badge is-ok">Sent</span>`
    : `<span class="admin-badge is-failed" title="${escapeHtml(s.last_email_detail || "")}">Failed</span>`;
  return `${badge} <span class="admin-muted">${kind} · ${formatAdminTime(s.last_email_at)}</span>`;
}

function renderAdminAlerts() {
  const table = document.getElementById("admin-alerts-table");
  if (!table) return;
  const q = (document.getElementById("admin-alerts-search").value || "").trim().toLowerCase();
  const rows = state.admin.subs.filter((s) =>
    !q || `${s.email} ${s.course_code} ${s.section} ${s.title || ""}`.toLowerCase().includes(q)
  );
  if (!rows.length) {
    table.innerHTML = `<tbody><tr><td class="admin-empty">${state.admin.subs.length ? "No alerts match your search." : "No alerts yet. Add one with the Subscribe button on any section."}</td></tr></tbody>`;
    return;
  }
  table.innerHTML = `
    <thead><tr>
      <th>Student</th><th>Course</th><th>Alert for</th><th>Seats now</th>
      <th>Added</th><th>Alerts sent</th><th>Last email</th><th></th>
    </tr></thead>
    <tbody>${rows.map((s) => {
      const sec = s.section && s.section !== "ALL" ? `Sec ${escapeHtml(s.section)}` : "All sections";
      const seats = s.capacity != null
        ? `<span class="mono-num">${s.available} / ${s.capacity}</span>`
        : `<span class="admin-muted">${s.section === "ALL" ? "—" : "Not listed"}</span>`;
      const sent = `<span class="mono-num">${s.alerts_sent || 0}</span>${s.alerts_failed ? ` <span class="admin-badge is-failed">${s.alerts_failed} failed</span>` : ""}`;
      const action = s.is_active
        ? `<button type="button" class="btn btn-iron btn-xs" data-admin-remove="${s.id}">Remove</button>`
        : `<span class="admin-badge">Cancelled</span>`;
      return `
        <tr class="${s.is_active ? "" : "is-cancelled"}">
          <td class="admin-email" data-label="Student"><div class="admin-cell">${escapeHtml(s.email)}</div></td>
          <td data-label="Course"><div class="admin-cell"><strong>${escapeHtml(s.course_code)}</strong> ${sec}<div class="admin-muted">${escapeHtml(s.title || "")}</div></div></td>
          <td data-label="Alert for"><div class="admin-cell">${adminAlertFor(s)}</div></td>
          <td data-label="Seats now"><div class="admin-cell">${seats}</div></td>
          <td data-label="Added"><div class="admin-cell">${formatAdminTime(s.created_at && !s.created_at.includes("T") ? s.created_at.replace(" ", "T") + "Z" : s.created_at)}</div></td>
          <td data-label="Alerts sent"><div class="admin-cell">${sent}</div></td>
          <td data-label="Last email"><div class="admin-cell">${adminLastEmailCell(s)}</div></td>
          <td class="admin-actions">${action}</td>
        </tr>`;
    }).join("")}</tbody>`;
}

async function adminRemoveAlert(id) {
  const sub = state.admin.subs.find((s) => String(s.id) === String(id));
  const label = sub ? `${sub.email} – ${sub.course_code}${sub.section !== "ALL" ? " Sec " + sub.section : ""}` : "this alert";
  if (!window.confirm(`Remove ${label}? They will stop getting emails for it.`)) return;
  const res = await adminFetch(`/api/admin/subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res) return;
  if (res.ok) {
    showToast("Alert removed.", "info");
    loadAdminAlerts();
  } else {
    const data = await res.json().catch(() => ({}));
    showToast(data.detail || "Could not remove the alert.", "warning");
  }
}

async function loadAdminEmails() {
  const table = document.getElementById("admin-emails-table");
  if (table) table.innerHTML = `<tbody><tr><td class="admin-empty">Loading...</td></tr></tbody>`;
  const kind = document.getElementById("admin-emails-kind").value;
  const status = document.getElementById("admin-emails-status").value;
  const params = new URLSearchParams({ limit: "500" });
  if (kind) params.set("kind", kind);
  if (status) params.set("status", status);
  try {
    const res = await adminFetch(`/api/email/log?${params}`, {}, openAdminAlerts);
    if (!res) return;
    const data = await res.json();
    state.admin.emails = data.log || [];
    const t = data.totals || { total: 0, sent: 0, failed: 0 };
    const countEl = document.getElementById("admin-emails-count");
    if (countEl) countEl.textContent = t.total;
    const summary = document.getElementById("admin-emails-summary");
    if (summary) {
      summary.innerHTML = `
        <span><strong class="mono-num">${t.total}</strong> emails in total</span>
        <span class="is-ok"><strong class="mono-num">${t.sent}</strong> sent</span>
        <span class="${t.failed ? "is-failed" : ""}"><strong class="mono-num">${t.failed}</strong> failed</span>`;
    }
    renderAdminEmails();
  } catch (e) {
    if (table) table.innerHTML = `<tbody><tr><td class="admin-empty">Could not load emails.</td></tr></tbody>`;
  }
}

function renderAdminEmails() {
  const table = document.getElementById("admin-emails-table");
  if (!table) return;
  const q = (document.getElementById("admin-emails-search").value || "").trim().toLowerCase();
  const rows = state.admin.emails.filter((r) =>
    !q || `${r.to_email} ${r.course_code || ""} ${r.section || ""}`.toLowerCase().includes(q)
  );
  if (!rows.length) {
    table.innerHTML = `<tbody><tr><td class="admin-empty">No emails match.</td></tr></tbody>`;
    return;
  }
  const kindLabel = { alert: "Alert", welcome: "Welcome", test: "Test", digest: "Summary" };
  const typeLabel = { SEAT_OPENED: "Seat opened", NEW_SECTION: "New section" };
  table.innerHTML = `
    <thead><tr><th>Time</th><th>Type</th><th>To</th><th>Course</th><th>Status</th></tr></thead>
    <tbody>${rows.map((r) => {
      const course = r.course_code
        ? `${escapeHtml(r.course_code)}${r.section && r.section !== "ALL" ? " Sec " + escapeHtml(r.section) : ""}`
        : `<span class="admin-muted">—</span>`;
      const type = `${escapeHtml(kindLabel[r.kind] || r.kind)}${r.alert_type ? `<div class="admin-muted">${escapeHtml(typeLabel[r.alert_type] || r.alert_type)}</div>` : ""}`;
      const status = r.success
        ? `<span class="admin-badge is-ok">Sent</span>`
        : `<span class="admin-badge is-failed">Failed</span><div class="admin-error">${escapeHtml(r.detail || "")}</div>`;
      return `
        <tr>
          <td data-label="Time" class="mono-num"><div class="admin-cell">${formatAdminTime(r.created_at)}</div></td>
          <td data-label="Type"><div class="admin-cell">${type}</div></td>
          <td data-label="To" class="admin-email"><div class="admin-cell">${escapeHtml(r.to_email)}</div></td>
          <td data-label="Course"><div class="admin-cell">${course}</div></td>
          <td data-label="Status"><div class="admin-cell">${status}</div></td>
        </tr>`;
    }).join("")}</tbody>`;
}

function exportAdminAlertsCSV() {
  const rows = state.admin.subs;
  if (!rows.length) {
    showToast("No alerts to export.", "warning");
    return;
  }
  const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const header = ["Email", "Course", "Section", "Title", "Alert for", "Seats now", "Added", "Alerts sent", "Last email", "Last email status", "Active"];
  const lines = [header.map(esc).join(",")].concat(rows.map((s) => [
    s.email, s.course_code, s.section, s.title || "", adminAlertFor(s),
    s.capacity != null ? `${s.available}/${s.capacity}` : "", s.created_at || "", s.alerts_sent || 0,
    s.last_email_at || "", s.last_email_ok == null ? "" : (s.last_email_ok ? "Sent" : "Failed"), s.is_active ? "Yes" : "No",
  ].map(esc).join(",")));
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `fccu-alerts-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

function setupAdminTools() {
  const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
  on("menu-all-alerts-btn", "click", () => { closeCommandMenu(); openAdminAlerts(); });
  on("admin-login-form", "submit", submitAdminLogin);
  on("admin-lock-btn", "click", () => {
    setAdminKey("");
    closeModal("admin-alerts-modal");
    loadEmailLog();
    showToast("Admin tools locked on this browser.", "info");
  });
  on("admin-alerts-search", "input", renderAdminAlerts);
  on("admin-show-cancelled", "change", loadAdminAlerts);
  on("admin-alerts-refresh-btn", "click", loadAdminAlerts);
  on("admin-alerts-csv-btn", "click", exportAdminAlertsCSV);
  on("admin-emails-search", "input", renderAdminEmails);
  on("admin-emails-kind", "change", loadAdminEmails);
  on("admin-emails-status", "change", loadAdminEmails);
  on("admin-emails-refresh-btn", "click", loadAdminEmails);
  document.querySelectorAll("[data-admin-tab]").forEach((b) =>
    b.addEventListener("click", () => switchAdminTab(b.dataset.adminTab))
  );
  document.addEventListener("click", (e) => {
    const rm = e.target.closest("[data-admin-remove]");
    if (rm) adminRemoveAlert(rm.dataset.adminRemove);
    const unlock = e.target.closest("[data-admin-unlock]");
    if (unlock) requireAdmin(loadEmailLog);
  });
}

function renderSenderWarning(data) {
  const el = document.getElementById("email-sender-warning");
  if (!el) return;
  if (data && data.configured && data.can_reach_students === false && data.hint) {
    el.textContent = `⚠️ ${data.hint}`;
    el.classList.remove("is-hidden");
  } else {
    el.textContent = "";
    el.classList.add("is-hidden");
  }
}

function formatEmailLogTime(iso) {
  try {
    return new Date(iso).toLocaleString([], {
      day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
    });
  } catch (e) {
    return iso || "";
  }
}

async function loadEmailLog() {
  const listEl = document.getElementById("email-log-list");
  if (!listEl) return;
  if (!getAdminKey()) {
    listEl.innerHTML = `<li class="email-log-empty"><button type="button" class="btn btn-iron btn-sm" data-admin-unlock="email-log">🔒 Unlock to see sent emails</button></li>`;
    return;
  }
  listEl.innerHTML = `<li class="email-log-empty">Loading...</li>`;
  try {
    const res = await adminFetch("/api/email/log?limit=30", {}, loadEmailLog);
    if (!res) {
      listEl.innerHTML = `<li class="email-log-empty">Locked. Enter the admin password to see sent emails.</li>`;
      return;
    }
    const data = await res.json();
    const rows = data.log || [];
    if (!rows.length) {
      listEl.innerHTML = `<li class="email-log-empty">No emails sent yet.</li>`;
      return;
    }
    const kindLabel = { alert: "Alert", welcome: "Welcome", test: "Test" };
    listEl.innerHTML = rows.map((r) => {
      const what = r.course_code
        ? `${escapeHtml(r.course_code)}${r.section && r.section !== "ALL" ? " Sec " + escapeHtml(r.section) : ""}`
        : "";
      const statusText = r.success ? "Sent" : "Failed";
      const detail = r.success ? "" : `<div class="email-log-detail">${escapeHtml(r.detail || "")}</div>`;
      return `
        <li class="email-log-item ${r.success ? "is-ok" : "is-failed"}">
          <div class="email-log-row">
            <span class="email-log-status">${statusText}</span>
            <span class="email-log-kind">${escapeHtml(kindLabel[r.kind] || r.kind)}</span>
            <span class="email-log-to">${escapeHtml(r.to_email)}</span>
            <span class="email-log-what">${what}</span>
            <span class="email-log-time mono-num">${escapeHtml(formatEmailLogTime(r.created_at))}</span>
          </div>
          ${detail}
        </li>`;
    }).join("");
  } catch (e) {
    listEl.innerHTML = `<li class="email-log-empty">Could not load the email log.</li>`;
  }
}

function openManageSubscriptionsModal(focusTestEmail = false) {
  const emailInput = document.getElementById("manage-subs-email-input");
  const testInput = document.getElementById("test-email-input");
  const savedEmail = localStorage.getItem("fccu_user_email") || "";
  if (emailInput && savedEmail) {
    emailInput.value = savedEmail;
    lookupSubscriptions();
  }
  if (testInput && savedEmail && !testInput.value) {
    testInput.value = savedEmail;
  }
  updateEmailProviderBadge();
  loadEmailLog();
  openModal("manage-subs-modal");

  if (focusTestEmail && testInput) {
    setTimeout(() => {
      testInput.scrollIntoView({ behavior: "smooth", block: "center" });
      testInput.focus();
    }, 80);
  }
}

async function lookupSubscriptions() {
  const emailInput = document.getElementById("manage-subs-email-input");
  const listEl = document.getElementById("manage-subs-list");
  if (!emailInput || !listEl) return;

  const email = emailInput.value.trim();
  if (!email) {
    listEl.innerHTML = `<div class="subs-empty">Please enter your email address.</div>`;
    return;
  }

  localStorage.setItem("fccu_user_email", email);
  listEl.innerHTML = `<div class="subs-empty">Searching for active alerts...</div>`;

  try {
    const res = await fetch(`/api/subscriptions?email=${encodeURIComponent(email)}`);
    const data = await res.json();
    const subs = data.subscriptions || [];

    if (subs.length === 0) {
      listEl.innerHTML = `
        <div class="subs-empty">
          No active alerts found for <strong>${escapeHtml(email)}</strong>.<br />
          Click <strong>🔔 Subscribe</strong> on any course to set one up.
        </div>
      `;
      return;
    }

    listEl.innerHTML = subs
      .map((s) => {
        const secText = s.section && s.section !== "ALL" ? `Sec ${s.section}` : "All Sections";
        return `
          <div class="sub-item-card">
            <div>
              <div class="sub-item-head">
                <strong class="sub-item-code">${escapeHtml(s.course_code)}</strong>
                <span class="section-badge">${escapeHtml(secText)}</span>
                ${s.capacity ? `<span class="sub-item-seats mono-num">(${s.available}/${s.capacity} seats)</span>` : ""}
              </div>
              <div class="sub-item-title">${escapeHtml(s.title || "")}</div>
              <div class="sub-item-flags">
                ${s.notify_seat_open ? "Seat Openings" : ""} ${s.notify_new_section ? "&bull; New Sections" : ""}
              </div>
            </div>
            <button
              type="button"
              class="btn btn-danger-iron btn-sm"
              data-action="cancel-sub"
              data-sub-id="${escapeHtml(s.id)}"
            >
              Unsubscribe
            </button>
          </div>
        `;
      })
      .join("");
  } catch (err) {
    listEl.innerHTML = `<div class="subs-error">Failed to fetch subscriptions.</div>`;
  }
}

async function cancelSubscription(subId) {
  const email = (document.getElementById("manage-subs-email-input").value || "").trim();
  try {
    const res = await fetch(`/api/subscriptions/${encodeURIComponent(subId)}?email=${encodeURIComponent(email)}`, {
      method: "DELETE",
    });
    const data = await res.json();
    if (res.ok) {
      showToast("Unsubscribed from course alerts.", "info");
      lookupSubscriptions();
    } else {
      showToast(data.detail || "Failed to unsubscribe", "warning");
    }
  } catch (e) {
    showToast("Network error trying to unsubscribe.", "warning");
  }
}

async function sendDirectTestEmail() {
  const emailInput = document.getElementById("test-email-input");
  const statusEl = document.getElementById("test-email-status");
  const email = (emailInput ? emailInput.value : "").trim();

  if (!email || !email.includes("@") || !email.includes(".")) {
    showToast("Please enter a valid email address.", "warning");
    if (emailInput) emailInput.focus();
    return;
  }

  showToast(`Sending test alert to ${email}...`, "info");
  if (statusEl) {
    statusEl.className = "test-email-status is-info";
    statusEl.textContent = "Sending test alert email...";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch("/api/email/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, course_code: "MCOM 101", section: "A" }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await res.json();
    updateEmailProviderBadge();
    loadEmailLog();

    if (statusEl) {
      statusEl.className = `test-email-status ${
        data.configured ? (data.success ? "is-success" : "is-error") : "is-warn"
      }`;
      statusEl.textContent = data.message;
    }

    if (data.configured && data.success) {
      showToast("Test email sent! Check your inbox.", "success");
    } else if (!data.configured) {
      showToast("Email simulated (no provider configured).", "info");
    } else {
      showToast("Email dispatch returned an error.", "warning");
    }
  } catch (e) {
    clearTimeout(timer);
    const isTimeout = e.name === "AbortError";
    if (statusEl) {
      statusEl.className = "test-email-status is-error";
      statusEl.textContent = isTimeout
        ? "Request timed out. Outbound SMTP is blocked on Render Free Tier. Use Resend API."
        : "Failed to send test email. Server error.";
    }
    showToast(isTimeout ? "Test email request timed out" : "Failed to send test email", "warning");
  }
}

// ==========================================
// Initialization & Event Wiring
// ==========================================

document.addEventListener("DOMContentLoaded", async () => {
  loadPrefs();
  syncControlsWithState();
  updateSoundBtnUI();
  updateNotificationBtnUI();
  updateWelcomeEmailBtnUI();
  setupAdminTools();

  // Header & Menu Controls
  const syncNowBtn = document.getElementById("sync-now-btn");
  if (syncNowBtn) syncNowBtn.addEventListener("click", refreshFromEmpower);

  const alertsOpenBtn = document.getElementById("alerts-open-btn");
  if (alertsOpenBtn) alertsOpenBtn.addEventListener("click", openAlertsModal);

  const commandMenuBtn = document.getElementById("command-menu-btn");
  if (commandMenuBtn) {
    commandMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleCommandMenu();
    });
  }

  const menuMyAlertsBtn = document.getElementById("menu-my-alerts-btn");
  if (menuMyAlertsBtn) {
    menuMyAlertsBtn.addEventListener("click", () => openManageSubscriptionsModal(false));
  }

  const soundToggleBtn = document.getElementById("sound-toggle-btn");
  if (soundToggleBtn) {
    soundToggleBtn.addEventListener("click", () => {
      toggleSound();
      closeCommandMenu();
    });
  }

  const notifyToggleBtn = document.getElementById("notify-toggle-btn");
  if (notifyToggleBtn) {
    notifyToggleBtn.addEventListener("click", () => {
      requestDesktopNotification();
      closeCommandMenu();
    });
  }

  const welcomeEmailToggleBtn = document.getElementById("welcome-email-toggle-btn");
  if (welcomeEmailToggleBtn) {
    welcomeEmailToggleBtn.addEventListener("click", () => {
      toggleWelcomeEmailSetting();
      closeCommandMenu();
    });
  }

  const testSeatBtn = document.getElementById("test-seat-btn");
  if (testSeatBtn) {
    testSeatBtn.addEventListener("click", () => {
      closeCommandMenu();
      triggerTestAlert("seat_opened");
    });
  }

  const testSectionBtn = document.getElementById("test-section-btn");
  if (testSectionBtn) {
    testSectionBtn.addEventListener("click", () => {
      closeCommandMenu();
      triggerTestAlert("new_section");
    });
  }

  const testDropBtn = document.getElementById("test-drop-btn");
  if (testDropBtn) {
    testDropBtn.addEventListener("click", () => {
      closeCommandMenu();
      triggerTestSeatDrop(1);
    });
  }

  const testEmailMenuBtn = document.getElementById("test-email-menu-btn");
  if (testEmailMenuBtn) {
    testEmailMenuBtn.addEventListener("click", () => openManageSubscriptionsModal(true));
  }

  const digestTestMenuBtn = document.getElementById("digest-test-menu-btn");
  if (digestTestMenuBtn) {
    digestTestMenuBtn.addEventListener("click", () => {
      closeCommandMenu();
      sendTestDigest();
    });
  }

  const removedCsvMenuBtn = document.getElementById("removed-csv-menu-btn");
  if (removedCsvMenuBtn) {
    removedCsvMenuBtn.addEventListener("click", () => {
      closeCommandMenu();
      exportRemovedToCSV();
    });
  }

  // Radar View All button
  const radarViewNewBtn = document.getElementById("radar-view-new-btn");
  if (radarViewNewBtn) {
    radarViewNewBtn.addEventListener("click", () => filterToStatus("new"));
  }

  const radarViewTeacherBtn = document.getElementById("radar-view-teacher-btn");
  if (radarViewTeacherBtn) {
    radarViewTeacherBtn.addEventListener("click", () => filterToStatus("teacher"));
  }

  document.querySelectorAll(".chip[data-instr-kind]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.instructorKindFilter = chip.dataset.instrKind;
      renderInstructorChanges();
    });
  });

  // Search Input
  const searchInput = document.getElementById("search-input");
  let searchTimeout;
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        state.searchQuery = e.target.value;
        state.currentPage = 1;
        savePrefs();
        renderCourses();
      }, 140);
    });
  }

  // Sort Select
  const sortSelect = document.getElementById("sort-select");
  if (sortSelect) {
    sortSelect.addEventListener("change", (e) => {
      state.sortBy = e.target.value;
      state.currentPage = 1;
      savePrefs();
      renderCourses();
    });
  }

  // View Toggle & Catalog CSV
  const viewTableBtn = document.getElementById("view-table-btn");
  const viewGridBtn = document.getElementById("view-grid-btn");
  if (viewTableBtn && viewGridBtn) {
    viewTableBtn.addEventListener("click", () => {
      state.viewMode = "table";
      savePrefs();
      syncControlsWithState();
      renderCourses();
    });
    viewGridBtn.addEventListener("click", () => {
      state.viewMode = "grid";
      savePrefs();
      syncControlsWithState();
      renderCourses();
    });
  }

  const exportCsvBtn = document.getElementById("export-csv-btn");
  if (exportCsvBtn) exportCsvBtn.addEventListener("click", exportToCSV);

  const clearFiltersBtn = document.getElementById("clear-filters-btn");
  if (clearFiltersBtn) clearFiltersBtn.addEventListener("click", resetFilters);

  // Filter Chips
  document.querySelectorAll(".chip[data-status]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.selectedStatus = chip.dataset.status;
      state.currentPage = 1;
      savePrefs();
      syncControlsWithState();
      renderCourses();
    });
  });

  document.querySelectorAll(".chip[data-level]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.selectedLevel = chip.dataset.level;
      state.currentPage = 1;
      savePrefs();
      syncControlsWithState();
      renderCourses();
    });
  });

  document.querySelectorAll(".chip[data-day]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.selectedDay = chip.dataset.day;
      state.currentPage = 1;
      savePrefs();
      syncControlsWithState();
      renderCourses();
    });
  });

  // Modal Forms & Internal Buttons
  const subscribeForm = document.getElementById("subscribe-form");
  if (subscribeForm) subscribeForm.addEventListener("submit", submitSubscription);

  const alertsToSubsBtn = document.getElementById("alerts-to-subs-btn");
  if (alertsToSubsBtn) {
    alertsToSubsBtn.addEventListener("click", () => {
      closeModal("alerts-modal");
      openManageSubscriptionsModal(false);
    });
  }

  const lookupSubsBtn = document.getElementById("lookup-subs-btn");
  if (lookupSubsBtn) lookupSubsBtn.addEventListener("click", lookupSubscriptions);

  const sendTestEmailBtn = document.getElementById("send-test-email-btn");
  if (sendTestEmailBtn) sendTestEmailBtn.addEventListener("click", sendDirectTestEmail);

  const refreshEmailLogBtn = document.getElementById("refresh-email-log-btn");
  if (refreshEmailLogBtn) refreshEmailLogBtn.addEventListener("click", loadEmailLog);

  // Close Modals on Overlay Click
  document.querySelectorAll(".modal-overlay").forEach((overlay) => {
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) {
        closeModal(overlay.id);
      }
    });
  });

  // Close Menu on Outside Click
  document.addEventListener("click", (e) => {
    const wrap = document.querySelector(".command-menu-wrap");
    if (wrap && !wrap.contains(e.target)) {
      closeCommandMenu();
    }

    const actionEl = e.target.closest("[data-action]");
    if (actionEl) {
      const action = actionEl.dataset.action;
      if (action === "toggle-watch") {
        toggleWatchlist(actionEl.dataset.uniqueness);
      } else if (action === "open-subscribe") {
        openSubscribeModal(
          actionEl.dataset.uniqueness,
          actionEl.dataset.code,
          actionEl.dataset.section,
          actionEl.dataset.title
        );
      } else if (action === "copy-code") {
        copyCourseCode(actionEl.dataset.copy);
      } else if (action === "filter-course") {
        filterToCourse(actionEl.dataset.code);
      } else if (action === "filter-status") {
        filterToStatus(actionEl.dataset.status);
      } else if (action === "mark-filled") {
        triggerTestSeatFill(actionEl.dataset.uniqueness);
      } else if (action === "cancel-sub") {
        cancelSubscription(actionEl.dataset.subId);
      } else if (action === "dismiss-banner") {
        dismissBanner();
      } else if (action === "reset-filters") {
        resetFilters();
      } else if (action === "export-removed-csv") {
        exportRemovedToCSV();
      } else if (action === "page") {
        const nextPage = parseInt(actionEl.dataset.page, 10);
        if (Number.isFinite(nextPage) && nextPage >= 1 && nextPage !== state.currentPage) {
          state.currentPage = nextPage;
          renderCourses();
          const container = document.getElementById("courses-container");
          if (container) container.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    }

    const closeTarget = e.target.closest("[data-close-modal]");
    if (closeTarget) {
      closeModal(closeTarget.dataset.closeModal);
    }
  });

  // Escape Key Closes Modals & Command Dropdown
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeTopmostModal();
    }
  });

  await Promise.all([loadConfig(), loadTerms()]);
  await loadAllData();
  startCountdownTimer();
  setTimeout(setupEventStream, 300);
});
