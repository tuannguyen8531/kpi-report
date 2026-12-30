import {today, parseDay, addDays, validateConfig, projectName, timeAllocation, workProjectKey} from './core.js';
import {generateExcelWorkbook} from './excel.js';
import {getLanguage, setLanguage, t} from './i18n.js';
import {ENTRY_SIZE, ODOO_TIMES, validateOdooConfig, formatHoursMinutes} from './odoo.js';
import {taskStatus, selectPersonalTasks, dailyReport} from './tasks.js';

// DOM selector helper
const $ = (id) => document.getElementById(id);

let currentLang = 'vi';

// Number and date formatters
const formatHours = (value) => value === null ? '—' : `${new Intl.NumberFormat('en-GB', {maximumFractionDigits: 2}).format(value)}h`;
const shortDay = (value) => `${value.slice(8, 10)}/${value.slice(5, 7)}`;
const fullDayLabel = (dateStr) => {
  try {
    const d = parseDay(dateStr);
    const dayNamesVi = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const dayNamesEn = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const names = currentLang === 'en' ? dayNamesEn : dayNamesVi;
    return `${names[d.getUTCDay()]}, ${shortDay(dateStr)}/${dateStr.slice(0, 4)}`;
  } catch {
    return dateStr;
  }
};

const formatDisplayDate = (val) => (val && typeof val === 'string' && val.length >= 10) ? `${val.slice(8, 10)}/${val.slice(5, 7)}/${val.slice(0, 4)}` : '—';

function updateDateDisplays() {
  try {
    const anchorVal = $('anchor')?.value;
    const anchorText = document.querySelector?.('#anchor-display .date-picker-text');
    if (anchorText) anchorText.textContent = formatDisplayDate(anchorVal);

    const leaveVal = $('leave-day')?.value;
    const leaveText = document.querySelector?.('#leave-day-display .form-date-text');
    if (leaveText) leaveText.textContent = formatDisplayDate(leaveVal);

    const manualVal = $('manual-day')?.value;
    const manualText = document.querySelector?.('#manual-day-display .form-date-text');
    if (manualText) manualText.textContent = formatDisplayDate(manualVal);
  } catch (_) {}
}

function applyI18n(lang = currentLang) {
  currentLang = setLanguage(lang);
  document.documentElement.lang = currentLang;

  // Static translations via data-i18n attributes
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    const text = t(key);
    if (text) el.textContent = text;
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder;
    const text = t(key);
    if (text) el.placeholder = text;
  });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.dataset.i18nTitle;
    const text = t(key);
    if (text) el.title = text;
  });

  // Weekdays row
  const weekdaysVi = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
  const weekdaysEn = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const weekdays = currentLang === 'en' ? weekdaysEn : weekdaysVi;
  const row = $('weekdays-row');
  if (row) {
    row.replaceChildren(...weekdays.map((txt) => {
      const s = document.createElement('span');
      s.textContent = txt;
      return s;
    }));
  }

  // Header and onboarding switcher pills active states
  document.querySelectorAll('.btn-lang-vi, #btn-lang-vi').forEach((btn) => {
    btn.classList.toggle('active', currentLang === 'vi');
  });
  document.querySelectorAll('.btn-lang-en, #btn-lang-en').forEach((btn) => {
    btn.classList.toggle('active', currentLang === 'en');
  });
  if ($('settings-language')) {
    $('settings-language').value = currentLang;
  }

  // Update dynamic rendering if snapshot is loaded
  if (snapshot) {
    render(snapshot);
  }
  renderOdoo();
  renderTasks();
}

async function setAppLanguage(lang) {
  applyI18n(lang);
  try {
    await chrome.storage.local.set({ language: currentLang });
    if (currentConfig) {
      currentConfig.language = currentLang;
      const stored = await chrome.storage.local.get(['config']);
      if (stored.config) {
        stored.config.language = currentLang;
        await chrome.storage.local.set({ config: stored.config });
      }
    }
  } catch (e) {
    console.error('Failed to persist language preference', e);
  }
}

/**
 * Calculate total tracking time combining work hours and leave hours
 */
function getTracked(item) {
  const work = item?.hours ?? null;
  const leave = item?.leaveHours ?? 0;
  if (work === null && leave === 0) return { total: null, work: null, leave: 0 };
  const total = (work || 0) + leave;
  return { total, work: work || 0, leave };
}

// Application State
let snapshot = null;
let currentConfig = null;
let monthlyReport = null;
let monthlyReportKey = null;
let editingLeaveId = null;
let editingManualId = null;
let manualProfile = null;
let busy = false;
let isActionPopup = true;
let activeTab = 'calendar';
let allocationSelection = null;
const noteDrafts = new Map();
let noteDay = null;
let dailyReportKey = null;
let dailyReportSave = Promise.resolve();
let currentBreakdownScope = null;
let currentBreakdownDate = null;
let odooSnapshot = {config: null, data: null};
const odooControls = ['odoo-save', 'odoo-disconnect', 'odoo-lock', 'odoo-url', 'odoo-reminders', 'odoo-auto-attendance', ...ODOO_TIMES.map((_, i) => `odoo-time-${i}`)];
let tasksSnapshot = null;
let tasksLoading = false;
let tasksFilter = {search: '', project: '', status: ''};

// Initialize default date
const requestedNote = new URLSearchParams(location.search).get('note');
const initialToday = requestedNote && /^\d{4}-\d{2}-\d{2}$/.test(requestedNote) ? requestedNote : today();
$('anchor').value = initialToday;
$('leave-day').value = initialToday;
$('manual-day').value = initialToday;
updateDateDisplays();

/**
 * Toast Notification system
 */
function showToast(message, type = 'info', duration = 3500) {
  const container = $('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;

  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-10px)';
    toast.style.transition = 'all 0.25s ease';
    setTimeout(() => toast.remove(), 260);
  }, duration);
}

/**
 * Modern custom confirmation dialog returning Promise<boolean>
 */
function confirmDialog(message, {
  title = t('confirm.title') || 'Xác nhận',
  okText = t('confirm.ok') || 'Đồng ý',
  cancelText = t('confirm.cancel') || 'Hủy',
  danger = true,
} = {}) {
  const modal = $('modal-confirm');
  if (!modal) {
    return Promise.resolve(typeof confirm === 'function' ? confirm(message) : true);
  }

  return new Promise((resolve) => {
    const titleEl = $('confirm-dialog-title');
    const msgEl = $('confirm-dialog-message');
    const okBtn = $('confirm-btn-ok');
    const cancelBtn = $('confirm-btn-cancel');
    const iconWrap = $('confirm-icon-wrap');

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (cancelBtn) cancelBtn.textContent = cancelText;

    if (okBtn) {
      okBtn.textContent = okText;
      okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
    }

    if (iconWrap) {
      iconWrap.className = danger ? 'modal-confirm-icon-wrap' : 'modal-confirm-icon-wrap is-primary';
    }

    modal.hidden = false;
    okBtn?.focus();

    const cleanup = () => {
      modal.hidden = true;
      okBtn?.removeEventListener('click', onOk);
      cancelBtn?.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKeyDown);
    };

    const onOk = () => {
      cleanup();
      resolve(true);
    };

    const onCancel = () => {
      cleanup();
      resolve(false);
    };

    const onBackdrop = (e) => {
      if (e.target === modal) {
        onCancel();
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };

    okBtn?.addEventListener('click', onOk);
    cancelBtn?.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKeyDown);
  });
}
globalThis.confirmDialog = confirmDialog;

/**
 * Send message to Chrome extension runtime background
 */
async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    throw new Error(response?.error || 'The extension did not respond. Please try again.');
  }
  return response.data;
}

/**
 * Wrap async UI actions with busy state and loading indicator
 */
async function act(action) {
  if (busy) return;
  busy = true;

  const syncBtn = $('btn-sync');
  if (syncBtn) syncBtn.classList.add('is-syncing');

  const interactiveElements = [
    'anchor', 'btn-today', 'btn-prev-day', 'btn-next-day',
    'btn-sync', 'btn-export-excel', 'btn-quick-export-excel', 'export', 'connect',
    'leave-save', 'btn-onboarding-submit', 'day-note-save', 'day-note', 'day-note-clear',
    'btn-save-general', 'btn-test-notification', 'manual-save', 'manual-delete',
    'btn-tasks-refresh', ...odooControls
  ];
  for (const id of interactiveElements) {
    const el = $(id);
    if (el) el.disabled = true;
  }

  try {
    await action();
  } catch (error) {
    showToast(error.message, 'error', 4500);
  } finally {
    busy = false;
    if (syncBtn) syncBtn.classList.remove('is-syncing');

    const restoreElements = ['anchor', 'btn-today', 'btn-prev-day', 'btn-next-day', 'connect', 'btn-onboarding-submit', 'btn-save-general', 'btn-test-notification', 'manual-save', 'manual-delete', ...odooControls];
    for (const id of restoreElements) {
      const el = $(id);
      if (el) el.disabled = false;
    }

    const isConfigured = Boolean(snapshot?.configured);
    for (const id of ['btn-sync', 'btn-export-excel', 'btn-quick-export-excel', 'export', 'leave-save', 'day-note-save', 'day-note', 'day-note-clear', 'btn-tasks-refresh']) {
      const el = $(id);
      if (el) el.disabled = !isConfigured;
    }
  }
}

/**
 * Switch active tab in popup mode
 */
function switchTab(tabId) {
  activeTab = tabId;
  document.querySelectorAll('.tab-button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });
  document.querySelectorAll('.panel-tab-content').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${tabId}`);
  });
  if (tabId === 'leave' && !editingLeaveId) {
    setLeaveModalView('list');
  }
  if (tabId === 'tasks') {
    void loadTasks(false);
  }
}

/**
 * Select a calendar day
 */
function selectDay(dayStr) {
  if (busy) return;
  $('anchor').value = dayStr;
  if (!editingLeaveId) {
    $('leave-day').value = dayStr;
  }
  if (!editingManualId && $('manual-day')) {
    $('manual-day').value = dayStr;
  }
  updateDateDisplays();
  void act(() => reload(false, {background: true}));
}

/**
 * Reset leave form back to create mode
 */
function resetLeaveForm() {
  editingLeaveId = null;
  $('leave-day').value = $('anchor').value;
  updateDateDisplays();
  $('leave-hours').value = 8;
  $('leave-form-title').textContent = t('leave.form_title');
  $('leave-save').querySelector('.btn-text').textContent = t('leave.save_btn');
  $('leave-cancel').textContent = t('leave.cancel_btn');
  $('leave-cancel').hidden = true;
  updatePresetChipsActive();
  if (snapshot) renderLeaves(snapshot);
  setLeaveModalView('list');
}

/**
 * Trigger file download helper
 */
function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], {type: mimeType});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Render the main Dashboard
 */
async function restoreMonthlyReportCache(expectedKey) {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage?.session) return;
    const res = await chrome.storage.session.get('monthlyReportCache');
    const currentKey = `${snapshot?.profile}|${snapshot?.date?.slice(0, 7)}|${snapshot?.syncedAt}|${snapshot?.manualRevision || ''}`;
    if (expectedKey === currentKey && res.monthlyReportCache?.key === expectedKey && res.monthlyReportCache.data) {
      monthlyReport = res.monthlyReportCache.data;
      monthlyReportKey = expectedKey;
      renderMonthlyReport();
    }
  } catch {
    // Session storage unavailable
  }
}

function render(data) {
  const profileChanged = snapshot?.profile !== data.profile;
  if (profileChanged) {
    resetManualForm();
    allocationSelection = null;
    tasksSnapshot = null;
    tasksFilter = {search: '', project: '', status: ''};
    if ($('tasks-search')) $('tasks-search').value = '';
    if ($('tasks-project-filter')) $('tasks-project-filter').value = '';
    setTaskStatusFilter('');
  }
  snapshot = data;
  void renderDailyReport(data);
  if (profileChanged && data.configured) {
    void loadTasks();
  }
  const expectedKey = `${data.profile}|${data.date?.slice(0, 7)}|${data.syncedAt}|${data.manualRevision || ''}`;
  if (monthlyReportKey !== expectedKey) {
    monthlyReport = null;
    monthlyReportKey = null;
    void restoreMonthlyReportCache(expectedKey);
  }
  renderMonthlyReport();

  // View state: Unconfigured vs Configured
  if (!data.configured) {
    tasksSnapshot = null;
    tasksFilter = {search: '', project: '', status: ''};
    if ($('tasks-search')) $('tasks-search').value = '';
    if ($('tasks-project-filter')) $('tasks-project-filter').value = '';
    setTaskStatusFilter('');
    renderTasks();
    $('view-dashboard').hidden = true;
    $('view-onboarding').hidden = false;
    return;
  }

  $('view-onboarding').hidden = true;
  $('view-dashboard').hidden = false;

  // User & Status header
  $('user-name').textContent = data.name || data.username || 'GitLab';
  const statusDot = $('status-dot');
  const statusText = $('status-text');

  if (data.syncing) {
    statusDot.className = 'status-dot syncing';
    statusText.textContent = t('header.syncing');
    statusText.title = t('header.syncing');
  } else if (data.error) {
    statusDot.className = 'status-dot error';
    statusText.textContent = data.error;
    statusText.title = data.error;
  } else {
    statusDot.className = 'status-dot live';
    const updatedTime = data.syncedAt ? new Date(data.syncedAt).toLocaleTimeString('en-GB', {
      hour: '2-digit', minute: '2-digit'
    }) : t('header.connected');
    statusText.textContent = t('header.synced_at', {time: updatedTime});
    statusText.title = t('header.synced_at', {time: updatedTime});
  }

  // Selected Day info
  updateDateDisplays();
  $('selected-day-text').textContent = fullDayLabel(data.date);
  if ($('selected-day-note-badge')) {
    const hasNote = Boolean(data.notes?.[data.date]);
    $('selected-day-note-badge').hidden = !hasNote;
    if (hasNote) {
      $('selected-day-note-badge').title = `${t('calendar.legend_note')}: ${data.notes[data.date]}`;
    }
  }
  if (currentBreakdownScope && !$('modal-breakdown').hidden) {
    openBreakdownModal(currentBreakdownScope, currentBreakdownDate);
  }

  // Top Work Hours Metrics (Combined Tracking Time: Work + Leave)
  // 1. Day Card
  const isToday = data.date === data.today;
  $('day-label').textContent = isToday ? t('card.today') : `${t('card.day')} ${shortDay(data.date)}`;
  const dayStats = getTracked(data.day);
  $('day-hours').textContent = formatHours(dayStats.total);
  $('day-split-work').textContent = t('card.work', {hours: formatHours(dayStats.work)});
  $('day-split-leave').textContent = t('card.leave', {hours: formatHours(dayStats.leave)});
  const dayTotal = dayStats.total || 0;
  const dayWork = dayStats.work || 0;
  const dayLeave = dayStats.leave || 0;
  const dayWorkPct = Math.min(100, Math.round((dayWork / 8) * 100));
  const dayLeavePct = Math.min(100 - dayWorkPct, Math.round((dayLeave / 8) * 100));
  $('day-progress-work').style.width = `${dayWorkPct}%`;
  $('day-progress-leave').style.width = `${dayLeavePct}%`;
  const dayPercent = Math.min(100, Math.round((dayTotal / 8) * 100));
  $('day-progress-text').textContent = t('card.day_target', {
    percent: dayPercent,
    work: formatHours(dayStats.work),
    leave: formatHours(dayStats.leave)
  });
  $('day-leave').textContent = dayStats.leave > 0
    ? t('card.includes_leave', {leave: formatHours(dayStats.leave)})
    : t('card.work_100');

  // Selected Day info in calendar bar
  $('selected-day-text').textContent = `${fullDayLabel(data.date)} · ${formatHours(dayStats.total)} (${t('card.work', {hours: formatHours(dayStats.work)})} · ${t('card.leave', {hours: formatHours(dayStats.leave)})})`;

  // 2. Week Card (Calculated strictly within current month)
  const weekStartStr = data.week?.start || data.range.weekStart;
  const weekEndStr = data.week?.end || data.range.weekEnd;
  $('week-range').textContent = `${shortDay(weekStartStr)} – ${shortDay(addDays(weekEndStr, -1))}`;
  const weekStats = getTracked(data.week);
  $('week-hours').textContent = formatHours(weekStats.total);
  $('week-split-work').textContent = t('card.work', {hours: formatHours(weekStats.work)});
  $('week-split-leave').textContent = t('card.leave', {hours: formatHours(weekStats.leave)});
  const weekTotal = weekStats.total || 0;
  const weekWork = weekStats.work || 0;
  const weekLeave = weekStats.leave || 0;
  const weekWorkPct = Math.min(100, Math.round((weekWork / 40) * 100));
  const weekLeavePct = Math.min(100 - weekWorkPct, Math.round((weekLeave / 40) * 100));
  $('week-progress-work').style.width = `${weekWorkPct}%`;
  $('week-progress-leave').style.width = `${weekLeavePct}%`;
  const weekPercent = Math.min(100, Math.round((weekTotal / 40) * 100));
  $('week-progress-text').textContent = t('card.week_target', {
    percent: weekPercent,
    work: formatHours(weekStats.work),
    leave: formatHours(weekStats.leave)
  });
  $('week-leave').textContent = weekStats.leave > 0
    ? t('card.includes_leave', {leave: formatHours(weekStats.leave)})
    : t('card.work_100');

  // 3. Month Card (Target: 192h standard)
  $('month-label').textContent = t('card.month_label', {month: data.date.slice(5, 7), year: data.date.slice(0, 4)});
  const monthStats = getTracked(data.month);
  $('month-hours').textContent = formatHours(monthStats.total);
  $('month-split-work').textContent = t('card.work', {hours: formatHours(monthStats.work)});
  $('month-split-leave').textContent = t('card.leave', {hours: formatHours(monthStats.leave)});
  const monthTotal = monthStats.total || 0;
  const monthWork = monthStats.work || 0;
  const monthLeave = monthStats.leave || 0;
  const monthWorkPct = Math.min(100, Math.round((monthWork / 192) * 100));
  const monthLeavePct = Math.min(100 - monthWorkPct, Math.round((monthLeave / 192) * 100));
  $('month-progress-work').style.width = `${monthWorkPct}%`;
  $('month-progress-leave').style.width = `${monthLeavePct}%`;
  const monthPercent = Math.min(100, Math.round((monthTotal / 192) * 100));
  $('month-progress-text').textContent = t('card.month_target', {
    percent: monthPercent,
    work: formatHours(monthStats.work),
    leave: formatHours(monthStats.leave)
  });
  $('month-leave').textContent = monthStats.leave > 0
    ? t('card.total_leave', {leave: formatHours(monthStats.leave)})
    : t('card.no_leave');

  // Report Overview Card in Report Panel
  if ($('report-month-title')) $('report-month-title').textContent = t('card.month_label', {month: data.date.slice(5, 7), year: data.date.slice(0, 4)});
  if ($('report-work-hours')) $('report-work-hours').textContent = formatHours(data.month.hours);
  if ($('report-leave-hours')) $('report-leave-hours').textContent = formatHours(data.month.leaveHours);
  if ($('report-log-count')) $('report-log-count').textContent = t('report.items_count', {count: (data.logs || []).length});
  if ($('report-command-example')) $('report-command-example').textContent = `uv run report -m ${parseInt(data.date.slice(5, 7), 10)} -y ${data.date.slice(0, 4)}`;

  // Render Calendar Grid
  renderCalendar(data);

  updateProjectFilterOptions();
  if (allocationSelection && !(data.logs || []).some(log => workProjectKey(log) === allocationSelection)) {
    allocationSelection = null;
  }

  // Render Timelogs
  renderLogs();

  // Render Leave List
  renderLeaves(data);

  renderTimeAllocation();
}

function renderTimeAllocation() {
  const ALLOCATION_PALETTE = [
    { bar: '#3b82f6', soft: '#eff6ff', text: '#1d4ed8', border: '#bfdbfe' }, // Blue
    { bar: '#10b981', soft: '#ecfdf5', text: '#047857', border: '#a7f3d0' }, // Emerald
    { bar: '#f59e0b', soft: '#fffbeb', text: '#b45309', border: '#fde68a' }, // Amber
    { bar: '#8b5cf6', soft: '#f5f3ff', text: '#6d28d9', border: '#ddd6fe' }, // Violet
    { bar: '#ec4899', soft: '#fdf2f8', text: '#be185d', border: '#fbcfe8' }, // Rose
    { bar: '#06b6d4', soft: '#ecfeff', text: '#0e7490', border: '#a5f3fc' }, // Cyan
    { bar: '#f97316', soft: '#fff7ed', text: '#c2410c', border: '#fed7aa' }, // Orange
    { bar: '#6366f1', soft: '#eef2ff', text: '#4338ca', border: '#c7d2fe' }, // Indigo
    { bar: '#14b8a6', soft: '#f0fdfa', text: '#0f766e', border: '#99f6e4' }, // Teal
    { bar: '#84cc16', soft: '#f7fee7', text: '#4d7c0f', border: '#d9f99d' }, // Lime
  ];

  const {rows, total, hasNegative} = timeAllocation(snapshot);
  const list = $('allocation-list');
  list.replaceChildren();
  $('allocation-total').textContent = snapshot?.month?.hours === null || !snapshot?.configured ? '—' : formatHours(total);
  const countBadge = $('allocation-count');
  if (countBadge) {
    countBadge.textContent = String(rows.length);
    countBadge.hidden = !rows.length;
  }
  const messages = [];
  if (snapshot?.error) messages.push(t('allocation.stale'));
  else if (!snapshot?.syncedAt) messages.push(t('allocation.pending'));
  if (!rows.length) messages.push(t('allocation.empty'));
  if (hasNegative) messages.push(t('allocation.negative'));
  $('allocation-status').textContent = messages.join(' ');
  $('allocation-status').hidden = !messages.length;
  const labels = rows.map(row => row.manual ? t('manual.project') : projectName(row.project));
  for (const [index, row] of rows.entries()) {
    const color = ALLOCATION_PALETTE[index % ALLOCATION_PALETTE.length];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'allocation-row';
    button.title = t('allocation.open');
    button.style?.setProperty?.('--bar-color', color.bar);
    button.style?.setProperty?.('--bar-soft', color.soft);
    button.style?.setProperty?.('--bar-text', color.text);
    button.style?.setProperty?.('--bar-border', color.border);

    const heading = document.createElement('span');
    heading.className = 'allocation-row-heading';

    const label = document.createElement('span');
    label.className = 'allocation-name';
    label.textContent = labels[index];
    if (labels.filter(name => name === labels[index]).length > 1 && row.projectPath) {
      label.textContent += ` (${row.projectPath})`;
    }

    const value = document.createElement('span');
    value.className = 'allocation-value';
    const hours = document.createElement('span');
    hours.className = 'allocation-hours';
    hours.textContent = formatHours(row.hours);
    value.appendChild(hours);
    if (row.share !== null) {
      const badge = document.createElement('span');
      badge.className = 'allocation-badge';
      badge.style.backgroundColor = color.soft;
      badge.style.color = color.text;
      badge.style.borderColor = color.border;
      badge.textContent = new Intl.NumberFormat(currentLang, {style: 'percent', maximumFractionDigits: 1}).format(row.share);
      value.appendChild(badge);
    }
    heading.append(label, value);
    button.appendChild(heading);

    if (row.share !== null) {
      const track = document.createElement('span');
      track.className = 'allocation-track';
      track.setAttribute('aria-hidden', 'true');
      const bar = document.createElement('span');
      bar.className = 'allocation-bar';
      bar.style.width = `${row.share * 100}%`;
      bar.style.backgroundColor = color.bar;
      track.appendChild(bar);
      button.appendChild(track);
    }
    button.addEventListener('click', () => {
      if (busy) return;
      $('day-only').checked = false;
      $('logs-search').value = '';
      $('logs-project-filter').value = row.project;
      allocationSelection = row.key;
      switchTab('logs');
      renderLogs();
      $('logs-project-filter').focus();
    });
    list.appendChild(button);
  }
}

function renderDayNote(data, day) {
  const key = `${data.profile}|${day}`;
  const saved = data.notes?.[day] || '';
  $('day-note-date').textContent = `${shortDay(day)}/${day.slice(0, 4)}`;
  const value = noteDrafts.get(key) ?? saved;
  if ($('day-note').value !== value) $('day-note').value = value;
  updateNoteStatus(saved);
}

function updateNoteStatus(saved = null) {
  if (saved === null && snapshot && noteDay) {
    saved = snapshot.notes?.[noteDay] || '';
  }
  const current = $('day-note')?.value ?? '';
  const statusEl = $('day-note-status');
  if ($('day-note-clear')) {
    $('day-note-clear').hidden = !current.trim();
  }
  if (!statusEl) return;
  if (current !== saved) {
    statusEl.className = 'note-status-badge status-unsaved';
    statusEl.innerHTML = `<span class="status-dot"></span> ${t('note.status_unsaved')}`;
    statusEl.title = t('note.status_unsaved');
  } else if (saved) {
    statusEl.className = 'note-status-badge status-saved';
    statusEl.innerHTML = `<span class="status-dot"></span> ${t('note.status_saved')}`;
    statusEl.title = t('note.status_saved');
  } else {
    statusEl.className = 'note-status-badge status-empty';
    statusEl.innerHTML = `<span class="status-dot"></span> ${t('note.status_empty')}`;
    statusEl.title = t('note.status_empty');
  }
}

/**
 * Render Calendar Grid
 */
function renderCalendar(data) {
  const container = $('calendar');
  container.replaceChildren();

  // Offset empty cells for Monday start week (UTC Monday = 1)
  const firstDay = parseDay(data.range.monthStart);
  const offset = (firstDay.getUTCDay() + 6) % 7;
  for (let i = 0; i < offset; i++) {
    const blank = document.createElement('span');
    blank.className = 'cal-blank';
    container.appendChild(blank);
  }

  // Days in month
  for (const day of data.days) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'cal-cell';

    const isSelected = day.date === data.date;
    const isCurrentToday = day.date === data.today;
    const isFuture = day.date > data.today;

    if (isSelected) cell.classList.add('is-selected');
    if (isCurrentToday) cell.classList.add('is-today');
    if (isFuture) cell.classList.add('is-future');

    const dayNum = parseInt(day.date.slice(8), 10);
    const numEl = document.createElement('span');
    numEl.className = 'cal-num';
    numEl.textContent = dayNum;
    cell.appendChild(numEl);

    const dayTracked = getTracked(day);
    if (dayTracked.total > 0) {
      if (day.hours > 0 && day.leaveHours > 0) {
        const totalChip = document.createElement('span');
        totalChip.className = 'cal-work-chip';
        totalChip.textContent = formatHours(day.hours);
        cell.appendChild(totalChip);

        const leaveSub = document.createElement('span');
        leaveSub.className = 'cal-leave-chip';
        leaveSub.textContent = formatHours(day.leaveHours);
        cell.appendChild(leaveSub);
      } else if (day.hours > 0) {
        const workChip = document.createElement('span');
        workChip.className = 'cal-work-chip';
        workChip.textContent = formatHours(day.hours);
        cell.appendChild(workChip);
      } else if (day.leaveHours > 0) {
        const leaveChip = document.createElement('span');
        leaveChip.className = 'cal-leave-chip';
        leaveChip.textContent = formatHours(day.leaveHours);
        cell.appendChild(leaveChip);
      }
    }

    if (data.notes?.[day.date]) {
      const marker = document.createElement('span');
      marker.className = 'cal-note-indicator';
      marker.setAttribute('aria-label', t('calendar.legend_note'));
      marker.title = `${t('calendar.legend_note')}: ${data.notes[day.date]}`;
      marker.innerHTML = `
        <svg class="cal-note-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <line x1="16" y1="13" x2="8" y2="13"></line>
          <line x1="16" y1="17" x2="8" y2="17"></line>
        </svg>
      `;
      cell.appendChild(marker);
    }

    cell.title = t('calendar.cell_title', {
      date: day.date,
      total: formatHours(dayTracked.total),
      work: formatHours(day.hours),
      leave: formatHours(day.leaveHours)
    });
    if (data.notes?.[day.date]) cell.title += ` · ${t('calendar.legend_note')}: ${data.notes[day.date]}`;
    cell.addEventListener('click', () => selectDay(day.date));
    cell.addEventListener('dblclick', (e) => {
      e.preventDefault();
      selectDay(day.date);
      openBreakdownModal('day', day.date);
    });
    cell.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && cell.classList.contains('is-selected')) {
        e.preventDefault();
        openBreakdownModal('day', day.date);
      }
    });

    container.appendChild(cell);
  }
}

/**
 * Render Timelog list (includes both GitLab work logs and OFF leave records)
 */
function resetManualForm() {
  editingManualId = null;
  manualProfile = null;
  $('manual-form')?.reset();
  if ($('manual-day')) $('manual-day').value = $('anchor')?.value || today();
  updateDateDisplays();
  const summaryTitle = $('manual-summary-title');
  if (summaryTitle) summaryTitle.textContent = t('manual.add');
  const saveText = $('manual-save-text');
  if (saveText) saveText.textContent = t('manual.save');
  const deleteBtn = $('manual-delete');
  if (deleteBtn) deleteBtn.hidden = true;
  const editor = $('manual-editor');
  if (editor) editor.open = false;
  document.querySelectorAll('.preset-chip-sm').forEach(btn => btn.classList.remove('active'));
  document.querySelectorAll('.log-card-manual.is-editing').forEach(c => c.classList.remove('is-editing'));
}

$('manual-editor')?.addEventListener('toggle', () => {
  if ($('manual-editor').open && !editingManualId) {
    manualProfile = snapshot?.profile;
    $('manual-day').value = $('anchor').value;
    updateDateDisplays();
  }
});

$('manual-cancel')?.addEventListener('click', resetManualForm);

$('manual-delete')?.addEventListener('click', () => {
  if (!editingManualId || busy) return;
  void act(async () => {
    const ok = await confirmDialog(t('manual.confirm_delete'), {
      title: t('confirm.title'),
      okText: t('confirm.delete'),
      danger: true,
    });
    if (!ok) return;
    const idToDelete = editingManualId;
    const profile = manualProfile || snapshot?.profile;
    await send({type: 'manual.delete', id: idToDelete, profile});
    resetManualForm();
    await reload();
    showToast(t('manual.delete_success'), 'success');
  });
});

document.querySelectorAll('.preset-chip-sm').forEach(btn => {
  btn.addEventListener('click', () => {
    const hoursInput = $('manual-hours');
    if (hoursInput) {
      hoursInput.value = btn.dataset.hours;
      hoursInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    document.querySelectorAll('.preset-chip-sm').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

$('manual-hours')?.addEventListener('input', () => {
  const val = $('manual-hours').value;
  document.querySelectorAll('.preset-chip-sm').forEach(b => {
    b.classList.toggle('active', b.dataset.hours === val);
  });
});

$('manual-form')?.addEventListener('submit', event => {
  event.preventDefault();
  void act(async () => {
    const entry = {day: $('manual-day').value, title: $('manual-title').value, hours: $('manual-hours').value};
    await send({type: 'manual.save', id: editingManualId, profile: manualProfile, entry});
    resetManualForm();
    await reload();
    showToast(t('manual.saved'), 'success');
  });
});

function renderLogs() {
  const listEl = $('logs-list');
  const emptyEl = $('logs-empty');
  listEl.replaceChildren();

  const isDayOnly = $('day-only').checked;
  const selectedProject = $('logs-project-filter').value;
  const searchKeyword = $('logs-search').value.trim().toLowerCase();
  const targetDate = $('anchor').value;

  const rawLogs = snapshot?.logs || [];
  const rawLeaves = (snapshot?.leaves || []).map((entry) => ({
    id: `leave-${entry.id}`,
    leaveId: entry.id,
    date: entry.day,
    project: 'OFF',
    task: 'OFF',
    type: 'OFF',
    hours: entry.hours,
    title: entry.reason,
    url: null,
    summary: null,
    isLeave: true
  }));

  const allItems = [...rawLogs, ...rawLeaves].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));

  const filtered = allItems.filter((item) => {
    if (allocationSelection && workProjectKey(item) !== allocationSelection) return false;
    if (isDayOnly && item.date !== targetDate) return false;
    if (selectedProject && item.project !== selectedProject) return false;
    if (searchKeyword) {
      const matchTitle = item.title?.toLowerCase().includes(searchKeyword);
      const matchProject = item.project?.toLowerCase().includes(searchKeyword);
      const matchTask = String(item.task)?.toLowerCase().includes(searchKeyword);
      const matchSummary = item.summary?.toLowerCase().includes(searchKeyword);
      if (!matchTitle && !matchProject && !matchTask && !matchSummary) return false;
    }
    return true;
  });

  // Update tab count badge
  const countBadge = $('badge-logs-count');
  countBadge.textContent = filtered.length;
  countBadge.hidden = filtered.length === 0;

  if (filtered.length === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  for (const log of filtered) {
    const isEditingThis = editingManualId === log.manualId;
    const card = document.createElement('div');
    const sourceClass = log.isLeave ? 'log-card-leave' : (log.type === 'MANUAL' ? 'log-card-manual' : 'log-card-gitlab');
    card.className = `log-card ${sourceClass} ${isEditingThis ? 'is-editing' : ''}`;

    const main = document.createElement('div');
    main.className = 'log-main';

    const tagsRow = document.createElement('div');
    tagsRow.className = 'log-tags';

    const projectTag = document.createElement('span');
    projectTag.className = `tag-project ${log.isLeave ? 'tag-project-off' : ''} ${log.type === 'MANUAL' ? 'tag-project-manual' : ''}`;
    projectTag.textContent = log.type === 'MANUAL' ? t('manual.project') : projectName(log.project);

    const typeTag = document.createElement('span');
    let typeClass = 'tag-task';
    let typeText = `#${log.task}`;
    if (log.type === 'MANUAL') {
      typeClass = 'tag-manual';
      typeText = t('manual.badge');
    } else if (log.type === 'MR') {
      typeClass = 'tag-mr';
      typeText = `MR !${log.task}`;
    } else if (log.type === 'OFF') {
      typeClass = 'tag-off';
      typeText = 'OFF';
    } else {
      typeText = `TASK #${log.task}`;
    }
    typeTag.className = `tag-type ${typeClass}`;
    typeTag.textContent = typeText;

    const dateTag = document.createElement('span');
    dateTag.className = 'tag-date';
    dateTag.textContent = shortDay(log.date);

    tagsRow.append(projectTag, typeTag, dateTag);

    if (isEditingThis) {
      const editTag = document.createElement('span');
      editTag.className = 'manual-editing-tag';
      editTag.textContent = `✎ ${t('manual.editing_title')}`;
      tagsRow.appendChild(editTag);
    }

    const titleRow = document.createElement('div');
    titleRow.className = 'log-title-row';

    if (!log.isLeave && log.type !== 'MANUAL') {
      const stateTag = document.createElement('span');
      const state = ['opened', 'closed', 'merged', 'locked'].includes(log.state) ? log.state : 'unknown';
      stateTag.className = `tag-type tag-state-${state}`;
      stateTag.textContent = t(`logs.state_${state}`);
      stateTag.title = t('logs.state');
      titleRow.appendChild(stateTag);
    }

    const titleEl = document.createElement(log.url ? 'a' : 'div');
    titleEl.className = `log-title-link ${log.isLeave ? 'log-title-leave' : ''}`;
    titleEl.textContent = log.title || 'Untitled';
    if (log.url) {
      titleEl.href = log.url;
      titleEl.target = '_blank';
      titleEl.rel = 'noopener noreferrer';
    }

    titleRow.prepend(titleEl);

    if (log.type === 'MANUAL') {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'manual-edit-btn';
      editBtn.title = t('manual.edit');
      editBtn.setAttribute('aria-label', t('manual.edit'));
      editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="btn-mini-icon"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>`;
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (busy) return;
        editingManualId = log.manualId;
        manualProfile = snapshot?.profile;
        if ($('manual-day')) $('manual-day').value = log.date;
        if ($('manual-title')) $('manual-title').value = log.title;
        if ($('manual-hours')) $('manual-hours').value = log.hours;
        updateDateDisplays();
        const val = String(log.hours);
        document.querySelectorAll('.preset-chip-sm').forEach(b => {
          b.classList.toggle('active', b.dataset.hours === val);
        });
        const summaryTitle = $('manual-summary-title');
        if (summaryTitle) summaryTitle.textContent = `${t('manual.editing_title')}: ${log.title}`;
        const saveText = $('manual-save-text');
        if (saveText) saveText.textContent = t('manual.update');
        const deleteBtn = $('manual-delete');
        if (deleteBtn) deleteBtn.hidden = false;
        const editor = $('manual-editor');
        if (editor) {
          editor.open = true;
          editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        $('manual-title')?.focus();
        document.querySelectorAll('.log-card-manual').forEach(c => c.classList.remove('is-editing'));
        card.classList.add('is-editing');
      });
      titleRow.appendChild(editBtn);
    }

    main.append(tagsRow, titleRow);

    if (log.summary && !log.isLeave) {
      const summaryEl = document.createElement('div');
      summaryEl.className = 'log-summary';
      summaryEl.textContent = `💬 ${log.summary}`;
      main.appendChild(summaryEl);
    }

    const hoursEl = document.createElement('div');
    let hoursClass = 'log-hours-pill';
    if (log.isLeave) {
      hoursClass += ' log-hours-off';
    } else if (log.type === 'MANUAL') {
      hoursClass += ' log-hours-manual';
    } else if (log.hours < 0) {
      hoursClass += ' log-hours-negative';
    }
    hoursEl.className = hoursClass;
    hoursEl.textContent = (log.hours > 0 && !log.isLeave ? '+' : '') + formatHours(log.hours);

    card.append(main, hoursEl);
    listEl.appendChild(card);
  }
}

/**
 * Render Leaves list in month
 */
function renderLeaves(data) {
  const listEl = $('leave-list');
  const emptyEl = $('leave-empty');
  listEl.replaceChildren();

  const leaves = data.leaves || [];
  const totalLeaveHours = leaves.reduce((sum, l) => sum + (Number(l.hours) || 0), 0);

  // Update tab badge & summary badge
  $('badge-leave-count').textContent = leaves.length;
  $('badge-leave-count').hidden = leaves.length === 0;
  if ($('calendar-leave-badge')) {
    $('calendar-leave-badge').textContent = leaves.length;
    $('calendar-leave-badge').hidden = leaves.length === 0;
  }
  $('leave-summary-badge').textContent = t('leave.days_count', {count: leaves.length});
  if ($('leave-toggle-badge')) {
    $('leave-toggle-badge').textContent = leaves.length;
  }
  if ($('leave-stat-days')) $('leave-stat-days').textContent = leaves.length;
  if ($('leave-stat-hours')) $('leave-stat-hours').textContent = formatHours(totalLeaveHours);
  if ($('leave-stat-credited')) $('leave-stat-credited').textContent = `+${formatHours(totalLeaveHours)}`;

  if (leaves.length === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  for (const entry of leaves) {
    const isEditingThis = editingLeaveId === entry.id;
    const item = document.createElement('li');
    item.className = `leave-card-item ${isEditingThis ? 'is-editing' : ''}`;

    const main = document.createElement('div');
    main.className = 'leave-card-main';

    const header = document.createElement('div');
    header.className = 'leave-card-header';

    const dateBadge = document.createElement('span');
    dateBadge.className = 'leave-date-badge';
    dateBadge.textContent = fullDayLabel(entry.day);

    const hoursBadge = document.createElement('span');
    hoursBadge.className = 'leave-hours-badge';
    hoursBadge.textContent = `${entry.hours}h OFF`;

    header.append(dateBadge, hoursBadge);

    const reasonEl = document.createElement('div');
    reasonEl.className = 'leave-reason-text';
    reasonEl.textContent = entry.reason;

    main.append(header, reasonEl);

    if (isEditingThis) {
      const editTag = document.createElement('span');
      editTag.className = 'leave-editing-tag';
      editTag.textContent = `✏️ ${currentLang === 'en' ? 'Editing in form' : 'Đang sửa trên form'}`;
      main.appendChild(editTag);
    }

    const actions = document.createElement('div');
    actions.className = 'leave-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-secondary btn-sm btn-icon-text';
    editBtn.title = t('leave.edit_title');
    editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="btn-mini-icon"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg><span>${currentLang === 'en' ? 'Edit' : 'Sửa'}</span>`;
    editBtn.addEventListener('click', () => {
      editingLeaveId = entry.id;
      $('leave-day').value = entry.day;
      updateDateDisplays();
      $('leave-hours').value = entry.hours;
      $('leave-reason').value = entry.reason;
      $('leave-form-title').textContent = `${currentLang === 'en' ? 'Edit leave for' : 'Sửa ngày nghỉ'} ${shortDay(entry.day)}`;
      $('leave-save').querySelector('.btn-text').textContent = t('settings.save');
      $('leave-cancel').hidden = false;
      updatePresetChipsActive();
      setLeaveModalView('form');
      $('leave-day').focus();
      renderLeaves(snapshot);
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-danger-outline btn-sm btn-icon-text';
    removeBtn.title = t('leave.delete_title');
    removeBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="btn-mini-icon"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg><span>${currentLang === 'en' ? 'Delete' : 'Xóa'}</span>`;
    removeBtn.addEventListener('click', () => act(async () => {
      const ok = await confirmDialog(t('confirm.delete_leave', {date: shortDay(entry.day)}), {
        title: t('confirm.title'),
        okText: t('confirm.delete'),
        danger: true,
      });
      if (!ok) return;
      await send({type: 'leave.delete', id: entry.id});
      if (editingLeaveId === entry.id) resetLeaveForm();
      await reload();
      showToast(t('toast.leave_deleted'), 'success');
    }));

    actions.append(editBtn, removeBtn);
    item.append(main, actions);
    listEl.appendChild(item);
  }
}

/**
 * Update project filter dropdown choices
 */
function updateProjectFilterOptions() {
  const select = $('logs-project-filter');
  const currentVal = select.value;
  const projects = new Set((snapshot?.logs || []).map((l) => l.project).filter(Boolean));
  const manualProjects = new Set((snapshot?.logs || []).filter(log => log.type === 'MANUAL').map(log => log.project));

  select.replaceChildren();
  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent = t('logs.all_projects');
  select.appendChild(defaultOpt);

  for (const p of [...projects].filter(p => p !== 'OFF').sort((a, b) =>
    Number(manualProjects.has(a)) - Number(manualProjects.has(b)) || a.localeCompare(b))) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = (snapshot?.logs || []).some(log => log.project === p && log.type === 'MANUAL') ? t('manual.project') : projectName(p);
    select.appendChild(opt);
  }

  if ((snapshot?.leaves || []).length > 0) {
    const offOpt = document.createElement('option');
    offOpt.value = 'OFF';
    offOpt.textContent = `OFF (${t('card.leave', {hours: ''}).replace(':', '').trim()})`;
    select.appendChild(offOpt);
  }

  if (projects.has(currentVal) || currentVal === 'OFF') {
    select.value = currentVal;
  }
}

/**
 * Reload snapshot from background worker
 */
async function reload(force = false, {background = false} = {}) {
  const targetDay = $('anchor').value;
  if (!force) {
    const cached = await send({type: 'snapshot.cached', day: targetDay});
    if ($('anchor').value !== targetDay) return;
    render(cached);
    if (!cached.syncing) return;
  }
  if (background) refreshInBackground(targetDay);
  else await fetchSnapshot(targetDay, force);
}

function refreshInBackground(day) {
  void fetchSnapshot(day).catch(error => {
    if ($('anchor').value === day) showToast(error.message, 'error', 4500);
  });
}

// Cached data is already on screen; replace it once GitLab responds.
async function fetchSnapshot(day, force = false) {
  try {
    const data = await send({type: 'snapshot', day, force});
    if ($('anchor').value === day) render(data);
  } catch (error) {
    if (snapshot?.syncing && $('anchor').value === day) render({...snapshot, syncing: false, error: error.message});
    throw error;
  }
}

function renderOdooAutomation(updateChecked = false) {
  $('odoo-auto-attendance-setting').hidden = !odooSnapshot.automationUnlocked;
  if (updateChecked) $('odoo-auto-attendance').checked = odooSnapshot.config?.autoAttendance === true;
}

async function acceptNoteUnlock(result, day, profile, text) {
  noteDrafts.delete(`${profile}|${day}`);
  if (snapshot?.profile === profile && noteDay === day && $('day-note').value === text) {
    $('day-note').value = result.text;
    updateNoteStatus();
  }
  odooSnapshot = await send({type: 'odoo.settings'});
  renderOdooAutomation(true);
  showToast(t('odoo.automation_unlocked'), 'success');
}

/* ============================================================
   PERSONAL GITLAB TASKS
   ============================================================ */

function formatTaskEstimate(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return t('tasks.no_estimate');
  const hours = seconds / 3600;
  return `${new Intl.NumberFormat(currentLang === 'en' ? 'en-GB' : 'vi-VN', {maximumFractionDigits: 1}).format(hours)}h`;
}

function setTaskStatusFilter(status) {
  tasksFilter.status = status || '';
  document.querySelectorAll('.task-pill').forEach((pill) => {
    const isActive = (pill.dataset.status || '') === tasksFilter.status;
    pill.classList.toggle('active', isActive);
    pill.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  renderTasks();
}

function taskProjectDisplayName(projectPath, project, allItems) {
  const base = projectName(project || projectPath);
  const pathsWithSameName = new Set(
    allItems
      .filter((t) => projectName(t.project || t.projectPath) === base)
      .map((t) => t.projectPath)
  );
  if (pathsWithSameName.size > 1 && projectPath) {
    return `${base} (${projectPath})`;
  }
  return base;
}

function updateTasksProjectOptions(items) {
  const select = $('tasks-project-filter');
  if (!select) return;
  const currentVal = tasksFilter.project;
  const projects = new Map();
  for (const item of items) {
    if (item.projectPath && !projects.has(item.projectPath)) {
      projects.set(item.projectPath, item.project || item.projectPath);
    }
  }

  select.replaceChildren();
  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent = t('tasks.all_projects');
  select.appendChild(defaultOpt);

  const sortedPaths = [...projects.keys()].sort((a, b) => {
    const nameA = taskProjectDisplayName(a, projects.get(a), items);
    const nameB = taskProjectDisplayName(b, projects.get(b), items);
    return nameA.localeCompare(nameB);
  });

  for (const path of sortedPaths) {
    const opt = document.createElement('option');
    opt.value = path;
    opt.textContent = taskProjectDisplayName(path, projects.get(path), items);
    select.appendChild(opt);
  }

  if (projects.has(currentVal)) {
    select.value = currentVal;
  } else {
    tasksFilter.project = '';
    select.value = '';
  }
}

function renderTasks() {
  const panel = $('panel-tasks');
  if (!panel) return;

  const isConfigured = Boolean(tasksSnapshot?.configured ?? snapshot?.configured);
  const unconfiguredEl = $('tasks-unconfigured');
  const emptyAllEl = $('tasks-empty-all');
  const emptyFilteredEl = $('tasks-empty-filtered');
  const listEl = $('tasks-list');
  const staleBanner = $('tasks-stale-banner');
  const staleText = $('tasks-stale-text');
  const errorBanner = $('tasks-error-banner');
  const errorText = $('tasks-error-text');
  const syncedAtEl = $('tasks-synced-at');
  const countBadge = $('badge-tasks-count');

  if (!isConfigured) {
    if (unconfiguredEl) unconfiguredEl.hidden = false;
    if (emptyAllEl) emptyAllEl.hidden = true;
    if (emptyFilteredEl) emptyFilteredEl.hidden = true;
    if (listEl) listEl.replaceChildren();
    if (staleBanner) staleBanner.hidden = true;
    if (errorBanner) errorBanner.hidden = true;
    if (syncedAtEl) syncedAtEl.hidden = true;
    if (countBadge) countBadge.hidden = true;
    return;
  }
  if (unconfiguredEl) unconfiguredEl.hidden = true;

  const items = tasksSnapshot?.items || [];
  const refDay = today();

  // Status pills counts
  let countOverdue = 0;
  let countReady = 0;
  let countUpcoming = 0;
  let countMissing = 0;

  for (const task of items) {
    const st = taskStatus(task, refDay);
    if (st === 'overdue') countOverdue++;
    else if (st === 'ready') countReady++;
    else if (st === 'upcoming') countUpcoming++;
    if (!task.startDate) countMissing++;
  }

  if ($('pill-count-all')) $('pill-count-all').textContent = items.length;
  if ($('pill-count-overdue')) $('pill-count-overdue').textContent = countOverdue;
  if ($('pill-count-ready')) $('pill-count-ready').textContent = countReady;
  if ($('pill-count-upcoming')) $('pill-count-upcoming').textContent = countUpcoming;
  if ($('pill-count-missing')) $('pill-count-missing').textContent = countMissing;

  if (countBadge) {
    countBadge.textContent = items.length;
    countBadge.hidden = items.length === 0;
  }

  // Update project dropdown options
  updateTasksProjectOptions(items);

  // Synced at
  if (syncedAtEl) {
    if (tasksSnapshot?.syncedAt) {
      const timeStr = new Date(tasksSnapshot.syncedAt).toLocaleTimeString(currentLang === 'en' ? 'en-GB' : 'vi-VN', {hour: '2-digit', minute: '2-digit'});
      syncedAtEl.textContent = t('tasks.synced_at', {time: timeStr});
      syncedAtEl.hidden = false;
    } else {
      syncedAtEl.hidden = true;
    }
  }

  // Stale and Error banners
  if (tasksSnapshot?.error) {
    if (items.length > 0) {
      if (staleText) staleText.textContent = t('tasks.stale_warning', {error: tasksSnapshot.error});
      if (staleBanner) staleBanner.hidden = false;
      if (errorBanner) errorBanner.hidden = true;
    } else {
      if (errorText) errorText.textContent = t('tasks.error_loading', {error: tasksSnapshot.error});
      if (errorBanner) errorBanner.hidden = false;
      if (staleBanner) staleBanner.hidden = true;
    }
  } else {
    if (staleBanner) staleBanner.hidden = true;
    if (errorBanner) errorBanner.hidden = true;
  }

  // Filter items using selectPersonalTasks
  const filtered = selectPersonalTasks(items, refDay, {
    search: tasksFilter.search,
    project: tasksFilter.project,
    status: tasksFilter.status
  });

  if (listEl) listEl.replaceChildren();

  if (items.length === 0) {
    if (emptyAllEl) emptyAllEl.hidden = Boolean(tasksSnapshot?.error || !tasksSnapshot?.syncedAt);
    if (emptyFilteredEl) emptyFilteredEl.hidden = true;
    return;
  }
  if (emptyAllEl) emptyAllEl.hidden = true;

  if (filtered.length === 0) {
    if (emptyFilteredEl) emptyFilteredEl.hidden = false;
    return;
  }
  if (emptyFilteredEl) emptyFilteredEl.hidden = true;

  for (const task of filtered) {
    const status = taskStatus(task, refDay);
    const card = document.createElement('article');
    card.className = `task-card status-border-${status}`;

    // Header: Tags
    const header = document.createElement('div');
    header.className = 'task-card-header';

    const tags = document.createElement('div');
    tags.className = 'task-card-tags';

    const projectTag = document.createElement('span');
    projectTag.className = 'tag-project';
    projectTag.textContent = taskProjectDisplayName(task.projectPath, task.project, items);
    projectTag.title = task.projectPath;

    const iidTag = document.createElement('span');
    iidTag.className = 'tag-type tag-task';
    iidTag.textContent = `TASK #${task.iid}`;

    const statusTag = document.createElement('span');
    statusTag.className = `tag-task-status tag-task-status-${status}`;
    statusTag.textContent = t(`tasks.status_${status}`);

    tags.append(projectTag, iidTag, statusTag);
    header.appendChild(tags);

    // Title Row
    const titleRow = document.createElement('div');
    titleRow.className = 'task-card-title-row';

    if (task.url) {
      const link = document.createElement('a');
      link.href = task.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'task-card-title';

      const titleSpan = document.createElement('span');
      titleSpan.textContent = task.title || `#${task.iid}`;

      link.appendChild(titleSpan);
      link.insertAdjacentHTML('beforeend', `<svg class="task-link-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`);

      link.addEventListener('click', (e) => {
        e.preventDefault();
        chrome.tabs.create({url: task.url});
      });
      titleRow.appendChild(link);
    } else {
      const titleSpan = document.createElement('span');
      titleSpan.className = 'task-card-title';
      titleSpan.textContent = task.title || `#${task.iid}`;
      titleRow.appendChild(titleSpan);
    }

    // Metrics Grid
    const metricsGrid = document.createElement('div');
    metricsGrid.className = 'task-metrics-grid';

    // 1. Due date
    const dueItem = document.createElement('div');
    dueItem.className = 'task-metric-item';
    const dueLabel = document.createElement('span');
    dueLabel.className = 'task-metric-label';
    dueLabel.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="task-metric-icon"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg><span>${t('tasks.due_label')}</span>`;

    const dueVal = document.createElement('span');
    if (task.dueDate) {
      let extra = '';
      if (task.dueDate < refDay) {
        const diff = Math.round((parseDay(refDay) - parseDay(task.dueDate)) / 86400000);
        extra = ` (${t('tasks.days_overdue', {days: diff})})`;
        dueVal.className = 'task-metric-val val-overdue';
      } else if (task.dueDate === refDay) {
        extra = ` (${t('tasks.due_today')})`;
        dueVal.className = 'task-metric-val val-ready';
      } else {
        const diff = Math.round((parseDay(task.dueDate) - parseDay(refDay)) / 86400000);
        extra = ` (${t('tasks.days_left', {days: diff})})`;
        dueVal.className = 'task-metric-val';
      }
      dueVal.textContent = `${shortDay(task.dueDate)}/${task.dueDate.slice(0, 4)}${extra}`;
      dueVal.title = task.dueDate;
    } else {
      dueVal.className = 'task-metric-val val-muted';
      dueVal.textContent = t('tasks.no_due_date');
    }
    dueItem.append(dueLabel, dueVal);

    // 2. Estimate
    const estItem = document.createElement('div');
    estItem.className = 'task-metric-item';
    const estLabel = document.createElement('span');
    estLabel.className = 'task-metric-label';
    estLabel.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="task-metric-icon"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 14 14"></polyline></svg><span>${t('tasks.estimate_label')}</span>`;

    const estVal = document.createElement('span');
    if (task.estimateSeconds) {
      estVal.className = 'task-metric-val val-highlight';
      estVal.textContent = formatTaskEstimate(task.estimateSeconds);
    } else {
      estVal.className = 'task-metric-val val-muted';
      estVal.textContent = t('tasks.no_estimate');
    }
    estItem.append(estLabel, estVal);

    // 3. Suggested start
    const startItem = document.createElement('div');
    startItem.className = 'task-metric-item';
    const startLabel = document.createElement('span');
    startLabel.className = 'task-metric-label';
    startLabel.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="task-metric-icon"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>${t('tasks.start_label')}</span>`;

    const startVal = document.createElement('span');
    if (task.startDate) {
      let extra = '';
      if (task.startDate <= refDay) {
        startVal.className = 'task-metric-val val-ready';
        if (task.startDate === refDay) extra = ` (${t('tasks.due_today')})`;
      } else {
        startVal.className = 'task-metric-val';
      }
      startVal.textContent = `${shortDay(task.startDate)}/${task.startDate.slice(0, 4)}${extra}`;
    } else {
      startVal.className = 'task-metric-val val-muted';
      startVal.textContent = t('tasks.no_start_date');
    }
    startItem.append(startLabel, startVal);

    metricsGrid.append(dueItem, estItem, startItem);

    card.append(header, titleRow, metricsGrid);
    if (listEl) listEl.appendChild(card);
  }
}

async function loadTasks(force = false) {
  const expectedProfile = snapshot?.profile || null;
  if (!expectedProfile) {
    tasksSnapshot = null;
    tasksFilter = {search: '', project: '', status: ''};
    if ($('tasks-search')) $('tasks-search').value = '';
    if ($('tasks-project-filter')) $('tasks-project-filter').value = '';
    setTaskStatusFilter('');
    renderTasks();
    return;
  }

  if (tasksLoading) return;
  tasksLoading = true;

  const refreshBtn = $('btn-tasks-refresh');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.classList.add('is-refreshing');
  }

  if (!tasksSnapshot?.items?.length) {
    if ($('tasks-loading')) $('tasks-loading').hidden = false;
    if ($('tasks-unconfigured')) $('tasks-unconfigured').hidden = true;
    if ($('tasks-empty-all')) $('tasks-empty-all').hidden = true;
    if ($('tasks-empty-filtered')) $('tasks-empty-filtered').hidden = true;
  }

  try {
    const data = await send({type: 'tasks.snapshot', force: Boolean(force)});
    if (snapshot?.profile !== expectedProfile) {
      // Obsolete request after account change or disconnect: reject results
      return;
    }
    tasksSnapshot = data;
    renderTasks();
    if (force && !data.error) {
      showToast(t('toast.tasks_refreshed'), 'success');
    }
  } catch (error) {
    if (snapshot?.profile !== expectedProfile) {
      // Obsolete request after account change or disconnect: reject results
      return;
    }
    if (tasksSnapshot) {
      tasksSnapshot = {...tasksSnapshot, error: error.message};
    } else {
      tasksSnapshot = {
        configured: Boolean(snapshot?.configured),
        profile: expectedProfile,
        items: [],
        error: error.message,
        syncedAt: null
      };
    }
    renderTasks();
    showToast(error.message, 'error', 4500);
  } finally {
    tasksLoading = false;
    if (refreshBtn) {
      refreshBtn.disabled = !snapshot?.configured && !tasksSnapshot?.configured;
      refreshBtn.classList.remove('is-refreshing');
    }
    if ($('tasks-loading')) $('tasks-loading').hidden = true;

    // Retry for current profile after obsolete request finishes
    if (snapshot?.profile && snapshot.profile !== expectedProfile) {
      void loadTasks(false);
    }
  }
}

$('day-note').addEventListener('input', () => {
  if (!snapshot?.configured || !noteDay) return;
  const text = $('day-note').value, day = noteDay, profile = snapshot.profile;
  updateNoteStatus();
  if (text.length === ENTRY_SIZE) {
    void send({type: 'note.unlock', day, profile, text}).then(async result => {
      if (result.unlocked) await acceptNoteUnlock(result, day, profile, text);
      else if (snapshot?.profile === profile && noteDay === day && $('day-note').value === text) {
        noteDrafts.set(`${profile}|${day}`, text);
      }
    }).catch(error => showToast(error.message, 'error'));
  } else noteDrafts.set(`${profile}|${day}`, text);
});

$('day-note-clear')?.addEventListener('click', () => {
  $('day-note').value = '';
  $('day-note').dispatchEvent(new Event('input'));
  $('day-note').focus();
});

$('day-note-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void act(async () => {
    if (!snapshot?.configured || !noteDay) return;
    const day = noteDay, profile = snapshot.profile;
    const text = $('day-note').value;
    const result = await send({type: 'note.save', day, profile, text});
    if (result.unlocked) {
      await acceptNoteUnlock(result, day, profile, text);
      return;
    }
    snapshot.notes ||= {};
    if (text.trim()) snapshot.notes[day] = text;
    else delete snapshot.notes[day];
    noteDrafts.delete(`${profile}|${day}`);
    if (noteDay) renderDayNote(snapshot, noteDay);
    renderCalendar(snapshot);
    if ($('selected-day-note-badge')) {
      const hasNote = Boolean(snapshot.notes?.[snapshot.date]);
      $('selected-day-note-badge').hidden = !hasNote;
      if (hasNote) $('selected-day-note-badge').title = `${t('calendar.legend_note')}: ${snapshot.notes[snapshot.date]}`;
    }
    showToast(text.trim() ? t('toast.note_saved') : t('toast.note_deleted'), 'success');
  });
});

/* ============================================================
   EVENT HANDLERS & LISTENERS
   ============================================================ */

// 1. Date toolbar navigation
for (const id of ['anchor', 'leave-day', 'manual-day']) {
  const el = $(id);
  if (!el) continue;
  el.addEventListener('input', updateDateDisplays);
  el.addEventListener('change', () => {
    updateDateDisplays();
    el.blur();
  });
  el.addEventListener('click', () => {
    try {
      if (typeof el.showPicker === 'function') el.showPicker();
    } catch (_) {}
  });
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target?.closest?.('.date-picker-wrap')) {
    $('anchor')?.blur();
  }
});
$('anchor').addEventListener('change', () => selectDay($('anchor').value));
$('btn-today').addEventListener('click', () => selectDay(today()));
$('btn-prev-day').addEventListener('click', () => {
  const current = $('anchor').value;
  selectDay(addDays(current, -1));
});
$('btn-next-day').addEventListener('click', () => {
  const current = $('anchor').value;
  selectDay(addDays(current, 1));
});

// 2. Refresh / Sync
$('btn-sync').addEventListener('click', () => act(async () => {
  const syncTasks = [reload(true)];
  if (odooSnapshot?.config?.enabled) {
    syncTasks.push(
      send({type: 'odoo.refresh'})
        .then((data) => {
          odooSnapshot = data;
          renderOdoo();
        })
        .catch((err) => {
          console.error('Odoo sync error:', err);
        })
    );
  }
  await Promise.all(syncTasks);
  if (!snapshot?.error) {
    showToast(t('toast.synced'), 'success');
  }
}));

// 3. Expand into tab & Open Immersive V2
$('btn-open-immersive')?.addEventListener('click', () => {
  chrome.tabs.create({url: chrome.runtime.getURL('src/immersive.html')});
});
$('btn-expand').addEventListener('click', () => {
  chrome.tabs.create({url: chrome.runtime.getURL('src/popup.html')});
});

// 4. Popup Tabs switching (Leave tab now directly activates leave panel)
document.querySelectorAll('.tab-button').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.dataset.tab);
  });
});

// 6. Timelog filters
$('day-only').addEventListener('change', renderLogs);
$('logs-search').addEventListener('input', renderLogs);
$('logs-project-filter').addEventListener('change', () => {
  allocationSelection = null;
  renderLogs();
});

// Personal Tasks filters & events
$('tasks-search')?.addEventListener('input', () => {
  tasksFilter.search = $('tasks-search').value;
  renderTasks();
});

$('tasks-project-filter')?.addEventListener('change', () => {
  tasksFilter.project = $('tasks-project-filter').value;
  renderTasks();
});

document.querySelectorAll('.task-pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    setTaskStatusFilter(pill.dataset.status);
  });
});

$('tasks-status-pills')?.addEventListener('keydown', (e) => {
  const pills = Array.from(document.querySelectorAll('.task-pill'));
  const index = pills.indexOf(document.activeElement);
  if (index === -1) return;
  let nextIndex = null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
    nextIndex = (index + 1) % pills.length;
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    nextIndex = (index - 1 + pills.length) % pills.length;
  } else if (e.key === 'Home') {
    nextIndex = 0;
  } else if (e.key === 'End') {
    nextIndex = pills.length - 1;
  }
  if (nextIndex !== null) {
    e.preventDefault();
    pills[nextIndex].focus();
    setTaskStatusFilter(pills[nextIndex].dataset.status);
  }
});

$('btn-tasks-refresh')?.addEventListener('click', () => {
  void loadTasks(true);
});

$('btn-tasks-retry')?.addEventListener('click', () => {
  void loadTasks(true);
});

$('btn-tasks-stale-retry')?.addEventListener('click', () => {
  void loadTasks(true);
});

$('btn-tasks-clear-filters')?.addEventListener('click', () => {
  tasksFilter = {search: '', project: '', status: ''};
  if ($('tasks-search')) $('tasks-search').value = '';
  if ($('tasks-project-filter')) $('tasks-project-filter').value = '';
  setTaskStatusFilter('');
});

$('btn-tasks-open-settings')?.addEventListener('click', () => {
  openSettingsModal('gitlab');
});

// 7. Leave Form & Modal Controls
function updatePresetChipsActive() {
  const currentHours = Number($('leave-hours').value);
  document.querySelectorAll('.preset-chip').forEach((chip) => {
    const chipHours = Number(chip.dataset.hours);
    chip.classList.toggle('active', chipHours === currentHours);
  });
}

function setLeaveModalView(view) {
  const formCol = document.querySelector('.leave-modal-form-col');
  const listCol = document.querySelector('.leave-modal-list-col');
  const btnForm = $('toggle-leave-form');
  const btnList = $('toggle-leave-list');
  if (!btnForm || !btnList || !formCol || !listCol) return;

  if (view === 'list') {
    formCol.classList.add('mobile-hidden');
    listCol.classList.remove('mobile-hidden');
    btnForm.classList.remove('active');
    btnList.classList.add('active');
  } else {
    formCol.classList.remove('mobile-hidden');
    listCol.classList.add('mobile-hidden');
    btnForm.classList.add('active');
    btnList.classList.remove('active');
  }
}

$('leave-cancel').addEventListener('click', resetLeaveForm);

document.querySelectorAll('.preset-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('leave-hours').value = chip.dataset.hours;
    updatePresetChipsActive();
  });
});
$('leave-hours').addEventListener('input', updatePresetChipsActive);

document.querySelectorAll('.reason-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('leave-reason').value = t(chip.dataset.i18n);
    $('leave-reason').focus();
  });
});

$('toggle-leave-form')?.addEventListener('click', () => setLeaveModalView('form'));
$('toggle-leave-list')?.addEventListener('click', () => setLeaveModalView('list'));

$('leave-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void act(async () => {
    const entry = {
      day: $('leave-day').value,
      hours: Number($('leave-hours').value),
      reason: $('leave-reason').value
    };
    await send({type: 'leave.save', id: editingLeaveId, entry});
    $('anchor').value = entry.day;
    resetLeaveForm();
    await reload();
    showToast(t('toast.leave_saved'), 'success');
    setLeaveModalView('list');
  });
});

// 8. Leave Backup & Restore
$('backup').addEventListener('click', () => act(async () => {
  const backupData = await send({type: 'backup'});
  downloadFile(`work-hours-backup-${today()}.json`, JSON.stringify(backupData, null, 2), 'application/json');
  showToast(t('toast.leave_backup'), 'success');
}));
$('restore').addEventListener('change', (e) => act(async () => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const json = JSON.parse(await file.text());
    const result = await send({type: 'restore', backup: json});
    e.target.value = '';
    currentConfig = (await send({type: 'settings'})).config;
    if (json.settings) applyI18n(currentConfig.language);
    odooSnapshot = await send({type: 'odoo.settings'});
    $('odoo-url').value = odooSnapshot.config?.url || '';
    $('odoo-reminders').checked = odooSnapshot.config?.reminders ?? true;
    (odooSnapshot.config?.times || ODOO_TIMES).forEach((time, i) => {$(`odoo-time-${i}`).value = time;});
    renderOdooAutomation(true);
    renderOdoo();
    await reload();
    if (!$('modal-settings').hidden) openSettingsModal('general');
    showToast(t('toast.leave_restored', {count: result.added}), 'success');
  } catch (err) {
    showToast(`Restore failed: ${err.message}`, 'error', 4500);
  }
}));

// 9. Export Excel (.xlsx) & CSV Backup
function renderMonthlyReport() {
  const body = $('report-tasks-body');
  if (body) body.replaceChildren();
  const table = $('report-tasks-table');
  if (table) table.hidden = !monthlyReport?.stats.totalTasks;
  const tableWrap = $('report-tasks-table-wrap');
  if (tableWrap) tableWrap.hidden = !monthlyReport?.stats.totalTasks;

  const statusEl = $('report-tasks-status');
  if (statusEl) {
    statusEl.textContent = !monthlyReport ? t('report.tasks_pending')
      : monthlyReport.stats.totalTasks ? t('report.tasks_count', {count: monthlyReport.stats.totalTasks}) : t('report.tasks_empty');
  }

  const pendingBox = $('report-tasks-pending-box');
  if (pendingBox) pendingBox.hidden = !!monthlyReport;

  const emptyBox = $('report-tasks-empty-box');
  if (emptyBox) emptyBox.hidden = !monthlyReport || !!monthlyReport.stats.totalTasks;

  const statsBanner = $('report-tasks-stats-banner');
  if (statsBanner) statsBanner.hidden = !monthlyReport?.stats.totalTasks;

  const filterBar = $('report-tasks-filter-bar');
  if (filterBar) filterBar.hidden = !monthlyReport?.stats.totalTasks;

  const footer = $('report-tasks-footer');
  if (footer) footer.hidden = !monthlyReport?.stats.totalTasks;

  const badge = $('report-tasks-badge');
  if (badge) {
    badge.hidden = !monthlyReport?.stats.totalTasks;
    badge.textContent = monthlyReport?.stats.totalTasks || '0';
  }

  const loadBtnText = $('report-load-tasks-text');
  if (loadBtnText) {
    loadBtnText.textContent = monthlyReport ? t('report.reload_tasks') : t('report.load_tasks');
  }

  if (monthlyReport?.stats.totalTasks) {
    const statTasks = $('report-stat-tasks');
    if (statTasks) statTasks.textContent = monthlyReport.stats.totalTasks;

    const statSpent = $('report-stat-spent');
    if (statSpent) statSpent.textContent = formatHours(monthlyReport.stats.totalSpent);

    const companyRatio = $('report-stat-company-ratio');
    if (companyRatio) companyRatio.textContent = `${new Intl.NumberFormat(currentLang, {maximumFractionDigits: 1}).format(monthlyReport.stats.totalSpent / 192 * 100)}%`;

    const statEstimate = $('report-stat-estimate');
    if (statEstimate) statEstimate.textContent = monthlyReport.stats.totalEstimate > 0 ? formatHours(monthlyReport.stats.totalEstimate) : '—';

    const statRatio = $('report-stat-ratio');
    if (statRatio) {
      if (monthlyReport.stats.totalEstimate > 0) {
        const totalRatio = monthlyReport.stats.totalSpent / monthlyReport.stats.totalEstimate;
        statRatio.textContent = `${new Intl.NumberFormat(currentLang, {maximumFractionDigits: 1}).format(totalRatio * 100)}%`;
        statRatio.className = `report-task-stat-value ${totalRatio > 1 ? 'report-over-estimate' : 'color-blue'}`;
      } else {
        statRatio.textContent = '—';
        statRatio.className = 'report-task-stat-value';
      }
    }

    const projSelect = $('report-tasks-project-filter');
    if (projSelect) {
      const cur = projSelect.value;
      projSelect.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = t('report.all_projects');
      projSelect.appendChild(allOpt);
      const projects = [...new Set((monthlyReport.projectBlocks || []).map((b) => b.project).filter(Boolean))];
      for (const p of projects) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = projectName(p);
        if (p === cur) opt.selected = true;
        projSelect.appendChild(opt);
      }
    }
  }

  if (!body) return;

  const logStateMap = new Map((typeof snapshot !== 'undefined' && snapshot?.logs
    ? snapshot.logs.map((l) => [`${l.project}:::${l.task}:::${l.type}`, l.state])
    : []));

  for (const block of monthlyReport?.projectBlocks || []) {
    for (const task of block.tasks) {
      const row = document.createElement('tr');
      if (!row.dataset) row.dataset = {};
      row.dataset.project = block.project || '';
      row.dataset.task = String(task.Task || '');
      row.dataset.title = String(task.Title || '').toLowerCase();
      const rawState = task.State || logStateMap.get(`${block.project}:::${task.Task}:::${task.Type}`) || null;
      if (rawState) row.dataset.state = String(rawState).toLowerCase();

      const estimate = Number(task.Estimate);
      const ratio = estimate > 0 ? task.Spent / estimate : null;
      if (ratio > 1) row.dataset.over = 'true';

      const values = [task.Type === 'MANUAL' ? t('manual.project') : projectName(block.project),
        task.Type === 'MANUAL' ? task.Title : `${task.Type === 'MR' ? '!' : '#'}${task.Task} · ${task.Title}`,
        formatHours(task.Spent), estimate > 0 ? formatHours(estimate) : '—',
        ratio === null ? '—' : `${new Intl.NumberFormat(currentLang, {maximumFractionDigits: 1}).format(ratio * 100)}%`];
      values.forEach((value, index) => {
        const cell = document.createElement('td');
        if (index === 1) {
          if (task.Url) {
            const link = document.createElement('a');
            link.href = task.Url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = value;
            link.title = value;
            cell.appendChild(link);
          } else {
            cell.textContent = value;
            cell.title = value;
          }
          if (rawState) {
            const state = ['opened', 'closed', 'merged', 'locked'].includes(String(rawState).toLowerCase())
              ? String(rawState).toLowerCase() : 'unknown';
            const stateTag = document.createElement('span');
            stateTag.className = `tag-type tag-state-${state} report-task-state-tag`;
            stateTag.textContent = t(`logs.state_${state}`) || rawState;
            stateTag.title = t('logs.state');
            cell.appendChild(stateTag);
          }
        } else {
          cell.textContent = value;
          cell.title = value;
        }
        if (index === 4 && ratio > 1) cell.className = 'report-over-estimate';
        row.appendChild(cell);
      });
      body.appendChild(row);
    }
  }

  if (typeof applyMonthlyTasksFilter === 'function') applyMonthlyTasksFilter();
}

function applyMonthlyTasksFilter() {
  const search = ($('report-tasks-search')?.value || '').trim().toLowerCase();
  const proj = $('report-tasks-project-filter')?.value || '';
  const stateFilter = $('report-tasks-state-filter')?.value || '';
  const onlyOver = $('report-tasks-over-filter')?.checked || false;
  const rows = $('report-tasks-body')?.children || [];
  let visible = 0;
  for (const row of rows) {
    const p = (row.dataset?.project || '').toLowerCase();
    const tk = (row.dataset?.task || '').toLowerCase();
    const tt = (row.dataset?.title || '').toLowerCase();
    const st = (row.dataset?.state || '').toLowerCase();
    const isOver = row.dataset?.over === 'true';

    const matchSearch = !search || p.includes(search) || tk.includes(search) || tt.includes(search) || st.includes(search);
    const matchProj = !proj || row.dataset?.project === proj;
    const matchState = !stateFilter || st === stateFilter;
    const matchOver = !onlyOver || isOver;

    const show = matchSearch && matchProj && matchState && matchOver;
    row.hidden = !show;
    if (show) visible++;
  }
  const footerText = $('report-tasks-filter-count');
  if (footerText) {
    const total = monthlyReport?.stats.totalTasks || 0;
    footerText.textContent = (search || proj || stateFilter || onlyOver)
      ? t('report.tasks_filter_count', {visible, total})
      : t('report.tasks_count', {count: total});
  }
}

$('report-tasks-search')?.addEventListener('input', applyMonthlyTasksFilter);
$('report-tasks-project-filter')?.addEventListener('change', applyMonthlyTasksFilter);
$('report-tasks-state-filter')?.addEventListener('change', applyMonthlyTasksFilter);
$('report-tasks-over-filter')?.addEventListener('change', applyMonthlyTasksFilter);
$('report-tasks-pending-btn')?.addEventListener('click', () => $('report-load-tasks')?.click());

$('report-load-tasks').addEventListener('click', () => void act(async () => {
  const button = $('report-load-tasks');
  button.disabled = true;
  button.classList.add('is-syncing');
  const pendingBox = $('report-tasks-pending-box');
  if (pendingBox) pendingBox.hidden = true;
  const loadingBox = $('report-tasks-loading-box');
  if (loadingBox) loadingBox.hidden = false;
  const tableWrap = $('report-tasks-table-wrap');
  if (tableWrap) tableWrap.hidden = true;
  const statsBanner = $('report-tasks-stats-banner');
  if (statsBanner) statsBanner.hidden = true;
  const filterBar = $('report-tasks-filter-bar');
  if (filterBar) filterBar.hidden = true;

  $('report-tasks-status').textContent = t('report.tasks_loading');
  try {
    const day = $('anchor').value;
    const profile = snapshot?.profile;
    const report = await send({type: 'export_excel_data', day, force: Boolean(monthlyReport)});
    await reload();
    if (snapshot?.profile === profile && snapshot.date.slice(0, 7) === day.slice(0, 7)) {
      monthlyReport = report;
      monthlyReportKey = `${profile}|${day.slice(0, 7)}|${snapshot.syncedAt}|${snapshot.manualRevision || ''}`;
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.session) {
          await chrome.storage.session.set({
            monthlyReportCache: {
              key: monthlyReportKey,
              data: report,
            }
          });
        }
      } catch {
        // ignore session storage error
      }
    }
  } finally {
    button.disabled = false;
    button.classList.remove('is-syncing');
    if (loadingBox) loadingBox.hidden = true;
    renderMonthlyReport();
  }
}));

const handleExportExcel = () => act(async () => {
  const btnExcel = $('btn-export-excel');
  const btnQuickExcel = $('btn-quick-export-excel');
  const btnText = $('btn-export-excel-text');
  const oldText = btnText ? btnText.textContent : 'Export Excel (.xlsx)';

  try {
    if (btnExcel) btnExcel.disabled = true;
    if (btnQuickExcel) btnQuickExcel.disabled = true;
    if (btnText) btnText.textContent = 'Fetching GitLab data...';
    showToast(t('toast.excel_generating'), 'info', 3000);

    const anchorDay = $('anchor').value || today();
    const excelData = await send({type: 'export_excel_data', day: anchorDay});

    if (btnText) btnText.textContent = 'Generating Excel report...';

    // Fetch the template work_report.xlsx
    const templateUrl = chrome.runtime.getURL('assets/templates/work_report.xlsx');
    const resp = await fetch(templateUrl);
    if (!resp.ok) throw new Error('Unable to load the bundled Excel template.');
    const templateBuffer = await resp.arrayBuffer();

    await import('./vendor/exceljs.min.js');
    const ExcelJSClass = window.ExcelJS;
    if (!ExcelJSClass) {
      throw new Error('ExcelJS is not available in the extension.');
    }

    const buffer = await generateExcelWorkbook(templateBuffer, excelData, ExcelJSClass);
    downloadFile(
      excelData.filename,
      buffer,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );

    await reload();
    showToast(t('toast.excel_success'), 'success', 4000);
  } finally {
    if (btnExcel) btnExcel.disabled = false;
    if (btnQuickExcel) btnQuickExcel.disabled = false;
    if (btnText) btnText.textContent = oldText;
  }
});

if ($('btn-export-excel')) $('btn-export-excel').addEventListener('click', handleExportExcel);
if ($('btn-quick-export-excel')) $('btn-quick-export-excel').addEventListener('click', handleExportExcel);

const handleExport = () => act(async () => {
  const result = await send({type: 'export', day: $('anchor').value});
  downloadFile(result.filename, result.csv, 'text/csv;charset=utf-8');
  await reload();
  showToast('CSV exported.', 'success');
});
if ($('export')) $('export').addEventListener('click', handleExport);

/* ============================================================
   ONBOARDING / FIRST RUN SETUP
   ============================================================ */
// Toggle password visibility in onboarding
$('btn-toggle-onboarding-token').addEventListener('click', () => {
  const input = $('onboarding-token');
  input.type = input.type === 'password' ? 'text' : 'password';
});

// Toggle raw JSON editor in onboarding
$('btn-toggle-onboarding-json').addEventListener('click', () => {
  const editor = $('onboarding-projects');
  const isHidden = editor.hidden;
  editor.hidden = !isHidden;
  $('btn-toggle-onboarding-json').querySelector('span').textContent = isHidden ? 'Collapse JSON' : 'View / edit JSON';
});

// Dropzone file handling for onboarding
function handleProjectJsonText(text) {
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('The JSON file must contain an array of projects.');
    const validCount = parsed.filter((p) => p && p.project && p.project !== 'OFF').length;
    $('onboarding-projects').value = JSON.stringify(parsed, null, 2);
    const statusBadge = $('onboarding-projects-status');
    statusBadge.hidden = false;
    statusBadge.textContent = validCount
      ? (currentLang === 'en' ? `✓ Loaded ${validCount} projects from file` : `✓ Đã nạp ${validCount} dự án từ file`)
      : (currentLang === 'en' ? 'All projects will be detected automatically' : 'Tự động nhận diện tất cả dự án');
  } catch (err) {
    showToast(t('toast.invalid_json'), 'error');
  }
}

const dropzone = $('onboarding-dropzone');
const fileInput = $('onboarding-file');

$('btn-browse-onboarding').addEventListener('click', (e) => {
  e.stopPropagation();
  fileInput.click();
});
dropzone.addEventListener('click', () => fileInput.click());

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  const file = e.dataTransfer.files[0];
  if (file) handleProjectJsonText(await file.text());
});
fileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (file) handleProjectJsonText(await file.text());
});

// Onboarding submit
$('onboarding-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void act(async () => {
    const errorNotice = $('onboarding-notice');
    errorNotice.hidden = true;

    try {
      const config = validateConfig({
        url: $('onboarding-url').value,
        projects: $('onboarding-projects').value,
        rememberToken: $('onboarding-remember').checked,
        language: currentLang
      });

      const parsedUrl = new URL(config.url);
      const pattern = `${parsedUrl.protocol}//${parsedUrl.hostname}/*`;
      const granted = await chrome.permissions.request({origins: [pattern]});
      if (!granted) throw new Error('Allow access to your GitLab server to continue.');

      const tokenVal = $('onboarding-token').value;
      const data = await send({
        type: 'connect',
        config,
        token: tokenVal,
        day: $('anchor').value
      });

      $('onboarding-token').value = '';
      currentConfig = config;
      render(data);
      showToast(t('toast.connected', {username: data.username}), 'success');
    } catch (err) {
      errorNotice.textContent = err.message;
      errorNotice.hidden = false;
      throw err;
    }
  });
});

/* ============================================================
   SETTINGS MODAL & SCROLL LOCK
   ============================================================ */
function updateModalState() {
  const isAnyModalOpen =
    Boolean($('modal-settings') && !$('modal-settings').hidden) ||
    Boolean($('modal-breakdown') && !$('modal-breakdown').hidden);

  document.body.classList.toggle('modal-open', isAnyModalOpen);
  document.documentElement.classList.toggle('modal-open', isAnyModalOpen);
}

function switchSettingsTab(tabName) {
  const validTabs = ['general', 'gitlab', 'odoo'];
  const targetTab = validTabs.includes(tabName) ? tabName : 'general';
  document.querySelectorAll('.settings-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsTab === targetTab);
  });
  document.querySelectorAll('.settings-panel-tab').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.settingsPanel === targetTab);
  });
}

async function openSetupTab(tabName = null) {
  const url = new URL(chrome.runtime.getURL('src/popup.html'));
  if (tabName) url.searchParams.set('settings', tabName);
  await chrome.tabs.create({url: url.href});
  if (isActionPopup) window.close();
}

function openSettingsModal(tabName = 'general') {
  if (isActionPopup) {
    void act(() => openSetupTab(tabName));
    return;
  }
  if (currentConfig) {
    $('gitlab-url').value = currentConfig.url || '';
    $('remember-token').checked = Boolean(currentConfig.rememberToken);
    $('reminder-enabled').checked = currentConfig.reminderEnabled !== false;
    $('reminder-time').value = currentConfig.reminderTime || '10:00';
    $('reminder-time').disabled = !$('reminder-enabled').checked;
    $('projects').value = currentConfig.projects ? JSON.stringify(currentConfig.projects, null, 2) : '';
    if ($('excel-pattern')) $('excel-pattern').value = currentConfig.excelPattern || 'report_MM_YYYY.xlsx';
  }
  if ($('settings-language')) $('settings-language').value = currentLang;
  $('gitlab-token').value = '';
  switchSettingsTab(typeof tabName === 'string' ? tabName : 'general');
  $('modal-settings').hidden = false;
  updateModalState();
}

function closeSettingsModal() {
  $('modal-settings').hidden = true;
  updateModalState();
}

$('reminder-enabled')?.addEventListener('change', () => {
  $('reminder-time').disabled = !$('reminder-enabled').checked;
});

$('btn-settings').addEventListener('click', () => openSettingsModal('general'));
$('tab-btn-settings-general')?.addEventListener('click', () => switchSettingsTab('general'));
$('tab-btn-settings-gitlab')?.addEventListener('click', () => switchSettingsTab('gitlab'));
$('tab-btn-settings-odoo')?.addEventListener('click', () => switchSettingsTab('odoo'));
$('btn-close-settings').addEventListener('click', closeSettingsModal);
$('btn-cancel-general-settings')?.addEventListener('click', closeSettingsModal);
$('btn-cancel-settings').addEventListener('click', closeSettingsModal);
$('btn-cancel-odoo-settings')?.addEventListener('click', closeSettingsModal);
$('odoo-connect-prompt-btn')?.addEventListener('click', () => openSettingsModal('odoo'));
$('modal-settings').addEventListener('click', (e) => {
  if (e.target.id === 'modal-settings') closeSettingsModal();
});

// Test desktop notification
$('btn-test-notification')?.addEventListener('click', () => void act(async () => {
  if (typeof chrome !== 'undefined' && chrome.notifications) {
    const perm = await chrome.notifications.getPermissionLevel?.();
    if (perm === 'denied') {
      showToast(t('settings.notification_denied'), 'error', 4500);
      return;
    }
    await chrome.notifications.create(`test-notification-${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('assets/icon.png'),
      title: 'Work Hours Tracker',
      message: t('settings.notification_test_message'),
    });
    showToast(t('settings.notification_test_sent'), 'success');
  } else {
    showToast(t('settings.notification_test_sent'), 'info');
  }
}));

// Save general settings
$('general-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  void act(async () => {
    const excelPattern = $('excel-pattern')?.value?.trim() || 'report_MM_YYYY.xlsx';
    const reminderEnabled = $('reminder-enabled')?.checked !== false;
    const reminderTime = $('reminder-time')?.value || '10:00';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(reminderTime)) {
      throw new Error('Choose a valid reminder time.');
    }

    if (currentConfig) {
      const config = {
        ...currentConfig,
        excelPattern,
        reminderEnabled,
        reminderTime,
        language: currentLang
      };
      await send({type: 'settings.update_general', config});
      currentConfig = config;
    }
    closeSettingsModal();
    showToast(t('settings.general_saved'), 'success');
  });
});

// Toggle password in settings
$('btn-toggle-settings-token').addEventListener('click', () => {
  const input = $('gitlab-token');
  input.type = input.type === 'password' ? 'text' : 'password';
});

// File picker in settings
$('projects-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    $('projects').value = JSON.stringify(JSON.parse(text), null, 2);
    showToast(t('toast.projects_loaded'), 'info');
  } catch (err) {
    showToast(t('toast.invalid_json'), 'error');
  }
});

// Save settings
$('settings-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void act(async () => {
    const config = validateConfig({
      url: $('gitlab-url').value,
      projects: $('projects').value,
      rememberToken: $('remember-token').checked,
      excelPattern: $('excel-pattern')?.value?.trim() || 'report_MM_YYYY.xlsx',
      reminderEnabled: $('reminder-enabled').checked,
      reminderTime: $('reminder-time').value,
      language: currentLang
    });

    const parsedUrl = new URL(config.url);
    const pattern = `${parsedUrl.protocol}//${parsedUrl.hostname}/*`;
    const granted = await chrome.permissions.request({origins: [pattern]});
    if (!granted) throw new Error('Allow access to the selected GitLab server.');

    const tokenVal = $('gitlab-token').value;
    const data = await send({
      type: 'connect',
      config,
      token: tokenVal,
      day: $('anchor').value
    });

    $('gitlab-token').value = '';
    currentConfig = config;
    closeSettingsModal();
    render(data);
    showToast(data.error || t('toast.connected', {username: data.username}), data.error ? 'error' : 'success');
  });
});

// Disconnect account
$('btn-disconnect')?.addEventListener('click', () => act(async () => {
  const ok = await confirmDialog(t('confirm.disconnect'), {
    title: t('confirm.title'),
    okText: t('confirm.ok'),
    danger: true,
  });
  if (!ok) return;
  await send({type: 'disconnect'});
  currentConfig = null;
  snapshot = null;
  tasksSnapshot = null;
  tasksFilter = {search: '', project: '', status: ''};
  if ($('tasks-search')) $('tasks-search').value = '';
  if ($('tasks-project-filter')) $('tasks-project-filter').value = '';
  setTaskStatusFilter('');
  renderTasks();
  closeSettingsModal();
  $('onboarding-token').value = '';
  $('view-dashboard').hidden = true;
  $('view-onboarding').hidden = false;
  if (isActionPopup) await openSetupTab();
  showToast(t('toast.disconnected'), 'info');
}));

/* ============================================================
   TIME BREAKDOWN MODAL (Work / leave breakdown)
   ============================================================ */
function openBreakdownModal(scope = 'day', targetDate = null) {
  if (!snapshot) return;

  currentBreakdownScope = scope;
  currentBreakdownDate = targetDate;

  $('breakdown-add-work').hidden = scope !== 'day';
  $('breakdown-add-leave').hidden = scope !== 'day';

  noteDay = scope === 'day' ? targetDate || snapshot.date : null;
  $('day-note-form').hidden = !noteDay;
  if (noteDay) renderDayNote(snapshot, noteDay);

  let periodTitle = '';
  let periodBadge = '';
  let stats = null;
  let workItems = [];
  let leaveItems = [];
  let noteText = '';

  if (scope === 'day') {
    const activeDate = targetDate || snapshot.date;
    const isToday = activeDate === snapshot.today;
    periodBadge = isToday ? t('card.today') : `${t('card.day')} ${shortDay(activeDate)}`;
    periodTitle = t('breakdown.title_day', {date: fullDayLabel(activeDate)});
    const dayItem = snapshot.days?.find((d) => d.date === activeDate);
    stats = dayItem ? getTracked(dayItem) : getTracked(snapshot.day);
    noteText = t('breakdown.note_day', {day: shortDay(activeDate)});

    workItems = (snapshot.logs || []).filter((log) => log.date === activeDate).map((log) => ({
      title: log.type === 'MANUAL' ? log.title : `${log.type === 'MR' ? 'MR !' : '#'}${log.task} · ${log.title}`,
      meta: projectName(log.project),
      hours: log.hours,
      url: log.url || null,
    }));

    leaveItems = (snapshot.leaves || []).filter((l) => l.day === activeDate).map((l) => ({
      title: l.reason,
      meta: fullDayLabel(l.day),
      hours: l.hours,
    }));
  } else if (scope === 'week') {
    const startStr = snapshot.week?.start || snapshot.range.weekStart;
    const endStr = snapshot.week?.end || snapshot.range.weekEnd;
    const endMinus1 = addDays(endStr, -1);
    periodBadge = t('card.week');
    periodTitle = t('breakdown.title_week', {range: `${shortDay(startStr)} – ${shortDay(endMinus1)}`});
    stats = getTracked(snapshot.week);
    noteText = t('breakdown.note_week', {month: snapshot.date.slice(5, 7), year: snapshot.date.slice(0, 4)});

    workItems = (snapshot.logs || []).filter((log) => log.date >= startStr && log.date < endStr).map((log) => ({
      title: log.type === 'MANUAL' ? log.title : `${log.type === 'MR' ? 'MR !' : '#'}${log.task} · ${log.title}`,
      meta: `${shortDay(log.date)} · ${projectName(log.project)}`,
      hours: log.hours,
      url: log.url || null,
    }));

    leaveItems = (snapshot.leaves || []).filter((l) => l.day >= startStr && l.day < endStr).map((l) => ({
      title: l.reason,
      meta: shortDay(l.day),
      hours: l.hours,
    }));
  } else if (scope === 'month') {
    const monthBadgeStr = t('card.month_label', {month: snapshot.date.slice(5, 7), year: snapshot.date.slice(0, 4)});
    periodBadge = monthBadgeStr;
    periodTitle = t('breakdown.title_month', {month: monthBadgeStr});
    stats = getTracked(snapshot.month);
    noteText = t('breakdown.note_month', {month: snapshot.date.slice(5, 7), year: snapshot.date.slice(0, 4)});

    workItems = (snapshot.logs || []).map((log) => ({
      title: log.type === 'MANUAL' ? log.title : `${log.type === 'MR' ? 'MR !' : '#'}${log.task} · ${log.title}`,
      meta: `${shortDay(log.date)} · ${projectName(log.project)}`,
      hours: log.hours,
      url: log.url || null,
    }));

    leaveItems = (snapshot.leaves || []).map((l) => ({
      title: l.reason,
      meta: shortDay(l.day),
      hours: l.hours,
    }));
  }

  $('breakdown-title').textContent = periodTitle;
  $('breakdown-period-badge').textContent = periodBadge;
  $('breakdown-note-text').textContent = noteText;

  const total = stats?.total || 0;
  const work = stats?.work || 0;
  const leave = stats?.leave || 0;

  $('breakdown-total-val').textContent = formatHours(stats?.total);
  $('breakdown-work-val').textContent = formatHours(stats?.work);
  $('breakdown-leave-val').textContent = formatHours(stats?.leave);

  const workPct = total > 0 ? Math.round((work / total) * 100) : 0;
  const leavePct = total > 0 ? (100 - workPct) : 0;

  $('breakdown-bar-work').style.width = `${workPct}%`;
  $('breakdown-bar-leave').style.width = `${leavePct}%`;
  $('breakdown-ratio-work').textContent = `${workPct}% (${formatHours(work)})`;
  $('breakdown-ratio-leave').textContent = `${leavePct}% (${formatHours(leave)})`;

  // Render work items list (clickable links to GitLab when url exists)
  const workListEl = $('breakdown-work-list');
  workListEl.replaceChildren();
  if (workItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'breakdown-item-entry';
    empty.textContent = t('breakdown.no_work');
    workListEl.appendChild(empty);
  } else {
    for (const item of workItems) {
      const isLink = Boolean(item.url);
      const row = document.createElement(isLink ? 'a' : 'div');
      row.className = `breakdown-item-entry ${isLink ? 'breakdown-item-link' : ''}`;
      if (isLink) {
        row.href = item.url;
        row.target = '_blank';
        row.rel = 'noopener noreferrer';
        row.title = `Open in GitLab: ${item.title}`;
      }
      const label = document.createElement('div');
      label.className = 'breakdown-item-text';

      const titleEl = document.createElement('strong');
      titleEl.textContent = item.title;

      const metaEl = document.createElement('div');
      metaEl.className = 'breakdown-item-meta';
      metaEl.textContent = item.meta;

      label.append(titleEl, metaEl);

      const hrs = document.createElement('span');
      hrs.className = 'breakdown-item-hrs';
      hrs.textContent = formatHours(item.hours);

      row.append(label, hrs);
      workListEl.appendChild(row);
    }
  }

  // Render leave items list
  const leaveListEl = $('breakdown-leave-list');
  leaveListEl.replaceChildren();
  if (leaveItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'breakdown-item-entry';
    empty.textContent = t('breakdown.no_leave');
    leaveListEl.appendChild(empty);
  } else {
    for (const item of leaveItems) {
      const row = document.createElement('div');
      row.className = 'breakdown-item-entry breakdown-item-leave';
      const label = document.createElement('div');
      label.className = 'breakdown-item-text';

      const titleEl = document.createElement('strong');
      titleEl.textContent = item.title;

      const metaEl = document.createElement('div');
      metaEl.className = 'breakdown-item-meta';
      metaEl.textContent = item.meta;

      label.append(titleEl, metaEl);

      const hrs = document.createElement('span');
      hrs.className = 'breakdown-item-hrs text-amber';
      hrs.textContent = formatHours(item.hours);

      row.append(label, hrs);
      leaveListEl.appendChild(row);
    }
  }

  $('modal-breakdown').hidden = false;
  updateModalState();
}

for (const kind of ['work', 'leave']) {
  $(`breakdown-add-${kind}`).addEventListener('click', () => void act(async () => {
    if (currentBreakdownScope !== 'day') return;
    const day = currentBreakdownDate || snapshot.date;
    closeBreakdownModal();
    $('anchor').value = day;
    await reload(false, {background: true});
    if (kind === 'work') {
      resetManualForm();
      switchTab('logs');
      manualProfile = snapshot.profile;
      $('manual-editor').open = true;
      $('manual-title').focus({preventScroll: true});
      $('manual-editor').scrollIntoView({block: 'center', behavior: 'instant'});
    } else {
      resetLeaveForm();
      $('leave-reason').value = '';
      switchTab('leave');
      setLeaveModalView('form');
      $('leave-reason').focus();
    }
  }));
}

function closeBreakdownModal() {
  $('modal-breakdown').hidden = true;
  noteDay = null;
  currentBreakdownScope = null;
  currentBreakdownDate = null;
  updateModalState();
}

// Open breakdown on metric card clicks
$('btn-day-details').addEventListener('click', () => openBreakdownModal('day'));
$('card-day').addEventListener('click', () => openBreakdownModal('day'));
$('card-week').addEventListener('click', () => openBreakdownModal('week'));
$('card-month').addEventListener('click', () => openBreakdownModal('month'));

['card-day', 'card-week', 'card-month'].forEach((id) => {
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openBreakdownModal(id.replace('card-', ''));
    }
  });
});

$('btn-close-breakdown').addEventListener('click', closeBreakdownModal);
$('modal-breakdown').addEventListener('click', (e) => {
  if (e.target.id === 'modal-breakdown') closeBreakdownModal();
});

/* ============================================================
   LEAVE MANAGEMENT
   ============================================================ */
function openLeaveModal() {
  switchTab('leave');
}

// Prevent wheel and touch scrolling on backdrop from moving background
document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('wheel', (e) => {
    if (e.target === backdrop) {
      e.preventDefault();
    }
  }, { passive: false });
  backdrop.addEventListener('touchmove', (e) => {
    if (e.target === backdrop) {
      e.preventDefault();
    }
  }, { passive: false });
});

// Close active modal on Escape key
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if ($('modal-settings') && !$('modal-settings').hidden) {
      closeSettingsModal();
    } else if ($('modal-breakdown') && !$('modal-breakdown').hidden) {
      closeBreakdownModal();
    }
  }
});

// Language switcher click & change events
document.querySelectorAll('.btn-lang-vi, #btn-lang-vi').forEach((btn) => {
  btn.addEventListener('click', () => setAppLanguage('vi'));
});
document.querySelectorAll('.btn-lang-en, #btn-lang-en').forEach((btn) => {
  btn.addEventListener('click', () => setAppLanguage('en'));
});
$('settings-language')?.addEventListener('change', (e) => {
  setAppLanguage(e.target.value);
});

/* ============================================================
   STORAGE CHANGE LISTENER & INITIAL LOAD
   ============================================================ */
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.profiles && !busy) {
    void act(() => reload(false, {background: true}));
  }
});

// Initial boot
void act(async () => {
  const storedLang = await chrome.storage.local.get(['language']);
  isActionPopup = !(await chrome.tabs.getCurrent());
  const settings = await send({type: 'settings'});
  if (isActionPopup && !settings.config) {
    await openSetupTab();
    return;
  }
  const initialLang = storedLang.language || settings.config?.language || 'vi';
  applyI18n(initialLang);

  if (settings.config) {
    currentConfig = settings.config;
    $('onboarding-url').value = settings.config.url || '';
    $('onboarding-remember').checked = Boolean(settings.config.rememberToken);
    if (settings.config.projects?.length) {
      $('onboarding-projects').value = JSON.stringify(settings.config.projects, null, 2);
      const validCount = settings.config.projects.length;
      const statusBadge = $('onboarding-projects-status');
      statusBadge.hidden = false;
      statusBadge.textContent = currentLang === 'en'
        ? `✓ ${validCount} saved projects loaded`
        : `✓ Đã nạp ${validCount} dự án đã lưu`;
    }
  }

  // Show stored data first; GitLab and Odoo can take a long time to respond.
  const [odooSettingsRes, snapshotData] = await Promise.all([
    send({type: 'odoo.settings'}),
    send({type: 'snapshot.cached', day: $('anchor').value}),
  ]);

  odooSnapshot = odooSettingsRes;
  renderOdooAutomation(true);
  const odooConfig = odooSnapshot.config;
  $('odoo-url').value = odooConfig?.url || '';
  $('odoo-reminders').checked = odooConfig?.reminders ?? true;
  $('odoo-auto-attendance').checked = odooConfig?.autoAttendance === true;
  (odooConfig?.times || ODOO_TIMES).forEach((time, i) => {$(`odoo-time-${i}`).value = time;});
  renderOdoo();

  if ($('anchor').value === initialToday) {
    render(snapshotData);
  }

  if (snapshotData.syncing) {
    // Not awaited: the dashboard must stay usable while GitLab responds.
    refreshInBackground(initialToday);
  }

  if (settings.config) void loadTasks();
  const requestedSettings = new URLSearchParams(location.search).get('settings');
  if (!isActionPopup && requestedSettings && settings.config) openSettingsModal(requestedSettings);

  // Refresh Odoo in the background without blocking the UI
  if (odooConfig?.enabled) {
    void send({type: 'odoo.refresh'}).then((refreshed) => {
      odooSnapshot = refreshed;
      renderOdoo();
    }).catch(() => {});
  }
  setLeaveModalView('list');
  if (requestedNote && snapshot?.configured) openBreakdownModal('day', initialToday);
  else if (new URLSearchParams(location.search).get('tab') === 'tasks' && snapshot?.configured) {
    switchTab('tasks');
    $('panel-tasks')?.scrollIntoView({behavior: 'smooth', block: 'start'});
  }
});

function renderOdoo() {
  const {config, data} = odooSnapshot;
  const status = !config?.enabled ? 'disconnected' : data?.error || data?.state || 'unknown';
  const statusText = `${t(`odoo.${status}`)}${data?.autoError ? ` · ${t(`odoo.${data.autoError}`)}` : ''}`;
  if ($('odoo-status')) {
    $('odoo-status').textContent = statusText;
    $('odoo-status').className = `odoo-status-pill status-${status}`;
  }
  if ($('odoo-hours')) {
    $('odoo-hours').textContent = formatHoursMinutes(config?.enabled && !data?.error ? data?.hoursToday : null);
  }
  const timeLabel = (value) => new Date(value).toLocaleTimeString(currentLang === 'en' ? 'en-GB' : 'vi-VN', {hour12: false});
  if ($('odoo-updated')) {
    const attendanceLabel = data?.state === 'checked_out'
      ? ` · Check-out: ${data.lastCheckOut ? timeLabel(data.lastCheckOut) : '—'}`
      : data?.lastCheckIn ? ` · Check-in: ${timeLabel(data.lastCheckIn)}` : '';
    $('odoo-updated').textContent = data?.checkedAt
      ? `${t('odoo.updated')}: ${timeLabel(data.checkedAt)}${attendanceLabel}` : '';
  }
  if ($('odoo-open')) {
    $('odoo-open').hidden = !config?.enabled;
    if (config?.enabled) $('odoo-open').href = `${config.url}/web`;
    else $('odoo-open').removeAttribute('href');
  }

  const card = document.querySelector('.odoo-card');
  if (card) {
    card.classList.toggle('is-connected', Boolean(config?.enabled));
    card.classList.toggle('is-disconnected', !config?.enabled);
  }
  if ($('odoo-connect-prompt')) {
    $('odoo-connect-prompt').hidden = Boolean(config?.enabled);
  }
  if ($('odoo-disconnect')) {
    $('odoo-disconnect').hidden = !config?.enabled;
  }
}

$('odoo-form')?.addEventListener('submit', (event) => {
  event.preventDefault();
  void act(async () => {
    const config = validateOdooConfig({url: $('odoo-url').value, reminders: $('odoo-reminders').checked,
      autoAttendance: odooSnapshot.automationUnlocked
        ? $('odoo-auto-attendance').checked : odooSnapshot.config?.autoAttendance === true,
      times: ODOO_TIMES.map((_, i) => $(`odoo-time-${i}`).value)});
    if (!await chrome.permissions.request({origins: [`${config.url}/*`]})) throw new Error(t('odoo.permission_required'));
    odooSnapshot = await send({type: 'odoo.connect', config});
    closeSettingsModal();
    renderOdoo();
    showToast(t('toast.odoo_connected'), 'success');
  });
});
$('odoo-lock').addEventListener('click', () => void act(async () => {
  odooSnapshot = await send({type: 'odoo.lock'});
  renderOdooAutomation(true);
  renderOdoo();
  showToast(t('odoo.automation_locked'), 'success');
}));
$('odoo-disconnect')?.addEventListener('click', () => void act(async () => {
  odooSnapshot = await send({type: 'odoo.disconnect'});
  renderOdoo();
  showToast(t('toast.odoo_disconnected'), 'info');
}));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    if (changes.personalTaskCache) {
      void loadTasks(false);
    }
    if (changes.odooData || changes.odooConfig || changes.odooAutomationUnlocked) {
      void send({type: 'odoo.settings'}).then((data) => {
        odooSnapshot = data;
        renderOdooAutomation(Boolean(changes.odooConfig || changes.odooAutomationUnlocked));
        renderOdoo();
      }).catch(console.error);
    }
    if (changes.dailyReportIncludeMissing) {
      const toggle = $('daily-report-include-missing');
      if (toggle) toggle.checked = changes.dailyReportIncludeMissing.newValue !== false;
    }
  }
});

async function generateDailyReport(data, key, force = false) {
  let tasks;
  try {
    tasks = await send({type: 'tasks.snapshot', force});
    if (tasks.profile !== data.profile) tasks = null;
  } catch {
    tasks = null;
  }
  if (dailyReportKey !== key) return null;
  const warning = tasks?.error ? t('daily.tasks_stale') : !tasks?.syncedAt ? t('daily.tasks_pending') : '';
  $('daily-report-tasks-warning').textContent = warning;
  $('daily-report-tasks-warning').hidden = !warning;
  let includeMissing = true;
  try {
    const stored = await chrome.storage.local.get('dailyReportIncludeMissing');
    if (typeof stored?.dailyReportIncludeMissing === 'boolean') {
      includeMissing = stored.dailyReportIncludeMissing;
    } else {
      const toggle = $('daily-report-include-missing');
      if (typeof toggle?.checked === 'boolean') {
        includeMissing = toggle.checked;
      }
    }
  } catch {}
  return dailyReport(data, tasks?.items || [], { includeMissing });
}

function setDailyReportStatus(key) {
  const status = $('daily-report-status');
  if (key) status.dataset.i18n = key;
  else delete status.dataset.i18n;
  status.textContent = key ? t(key) : '';
}

// A report is generated once per day, so without a saved draft it waits for synced data.
let dailyReportWaiting = false;
let dailyReportRun = null;

async function renderDailyReport(data) {
  const key = data.configured ? `daily-report:${data.profile}:${data.date}` : null;
  const warning = data.error ? t('allocation.stale') : !data.syncedAt ? t('allocation.pending') : '';
  $('daily-report-warning').textContent = warning;
  $('daily-report-warning').hidden = !warning;
  $('daily-report-date').textContent = data.date ? fullDayLabel(data.date) : '';
  try {
    const storedPref = await chrome.storage.local.get('dailyReportIncludeMissing');
    const toggle = $('daily-report-include-missing');
    if (toggle && typeof storedPref?.dailyReportIncludeMissing === 'boolean') {
      toggle.checked = storedPref.dailyReportIncludeMissing;
    }
  } catch {}
  if (key === dailyReportKey && (!dailyReportWaiting || data.syncing)) return;
  const run = dailyReportRun = {};
  dailyReportWaiting = Boolean(data.syncing);
  dailyReportKey = key;
  $('daily-report-tasks-warning').hidden = true;
  $('daily-report-text').value = '';
  setDailyReportStatus('');
  for (const id of ['daily-report-text', 'daily-report-copy', 'daily-report-generate']) $(id).disabled = true;
  if (!key) return;
  try {
    await dailyReportSave.catch(() => {});
    const stored = await chrome.storage.local.get(key);
    if (dailyReportRun !== run || (dailyReportWaiting && typeof stored[key] !== 'string')) return;
    dailyReportWaiting = false;
    const generated = await generateDailyReport(data, key);
    if (dailyReportRun !== run) return;
    $('daily-report-text').value = typeof stored[key] === 'string' ? stored[key] : generated;
    setDailyReportStatus(typeof stored[key] === 'string' ? 'daily.saved' : '');
    for (const id of ['daily-report-text', 'daily-report-copy', 'daily-report-generate']) $(id).disabled = false;
  } catch (error) {
    if (dailyReportRun !== run) return;
    dailyReportKey = null;
    showToast(error.message, 'error');
  }
}

function saveDailyReport() {
  const key = dailyReportKey, text = $('daily-report-text').value;
  if (!key) return;
  setDailyReportStatus('daily.saving');
  dailyReportSave = dailyReportSave.catch(() => {}).then(async () => {
    const stored = await chrome.storage.local.get(null);
    const drafts = Object.keys(stored).filter(name => name.startsWith('daily-report:'));
    const previous = Array.isArray(stored.dailyReportOrder) ? stored.dailyReportOrder : [];
    const order = [...new Set([key, ...previous.filter(name => drafts.includes(name)),
      ...drafts.sort((a, b) => b.slice(-10).localeCompare(a.slice(-10)))])];
    await chrome.storage.local.set({[key]: text, dailyReportOrder: order.slice(0, 30)});
    if (order.length > 30) await chrome.storage.local.remove(order.slice(30));
  });
  const pending = dailyReportSave;
  void pending.then(() => {
    if (dailyReportKey === key && dailyReportSave === pending) setDailyReportStatus('daily.saved');
  }, () => {
    if (dailyReportKey === key && dailyReportSave === pending) setDailyReportStatus('daily.save_failed');
  });
}

$('daily-report-text').addEventListener('input', saveDailyReport);
$('daily-report-include-missing')?.addEventListener('change', async (e) => {
  const isChecked = Boolean(e?.target?.checked ?? $('daily-report-include-missing')?.checked);
  try {
    await chrome.storage.local.set({ dailyReportIncludeMissing: isChecked });
  } catch {}
  if (!snapshot?.configured || !dailyReportKey || dailyReportWaiting) return;
  const key = dailyReportKey;
  const currentVal = $('daily-report-text')?.value;
  if (currentVal) {
    const confirmed = typeof confirmDialog === 'function'
      ? await confirmDialog(t('daily.replace'), {
          title: t('confirm.title'),
          okText: t('confirm.ok'),
          danger: false,
        })
      : (typeof confirm === 'function' ? confirm(t('daily.replace')) : true);
    if (!confirmed) return;
  }
  $('daily-report-generate').disabled = true;
  $('daily-report-text').disabled = true;
  const generated = await generateDailyReport(snapshot, key, false);
  if (dailyReportKey !== key) return;
  $('daily-report-generate').disabled = false;
  $('daily-report-text').disabled = false;
  $('daily-report-text').value = generated;
  saveDailyReport();
});
$('daily-report-generate').addEventListener('click', async () => {
  const confirmed = typeof confirmDialog === 'function'
    ? await confirmDialog(t('daily.replace'), {
        title: t('confirm.title'),
        okText: t('confirm.ok'),
        danger: false,
      })
    : (typeof confirm === 'function' ? confirm(t('daily.replace')) : true);
  if (!snapshot?.configured || !confirmed) return;
  const key = dailyReportKey;
  $('daily-report-generate').disabled = true;
  $('daily-report-text').disabled = true;
  const generated = await generateDailyReport(snapshot, key, true);
  if (dailyReportKey !== key) return;
  $('daily-report-generate').disabled = false;
  $('daily-report-text').disabled = false;
  $('daily-report-text').value = generated;
  saveDailyReport();
});
$('daily-report-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('daily-report-text').value);
    showToast(t('daily.copied'), 'success');
  } catch {
    $('daily-report-text').focus();
    $('daily-report-text').select();
    showToast(t('daily.copy_failed'), 'error');
  }
});
