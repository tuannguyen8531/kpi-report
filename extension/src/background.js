import {PERSONAL_TASKS_QUERY, TASK_PROJECTS_QUERY, normalizePersonalTasks} from './tasks.js';
import {SYNC_MINUTES, TIMELOG_QUERY, today, addDays, parseDay, periods, validateConfig, projectName, normalizeLogs, validateLeave, validateManualEntry, makeSnapshot, exportCsv} from './core.js';
import {processProjectData, processOffData, enrichTasks, buildProjectData, formatExcelFilename} from './excel.js';
import {verifyAttendanceCode, validateOdooConfig, readAttendance, changeAttendance, attendanceDeadlines, attendanceReminder, attendanceWindow, nextAttendanceReminder, formatHoursMinutes} from './odoo.js';
import {setLanguage, t} from './i18n.js';

const ALARM = 'gitlab-sync';
const NOTE_ALARM = 'daily-note';
const HOURS_ALARM = 'daily-hours';
const DAILY_HOURS_TARGET = 8;
const ODOO_ALARM = 'odoo-attendance';
const ODOO_REMINDER_ALARM = 'odoo-reminder';
let pending = Promise.resolve();
// ponytail: serialize one user's storage mutations; use per-profile queues if this becomes a shared app.
function serial(action) {
  const task = pending.then(action);
  pending = task.catch(() => {});
  return task;
}

// Called through the shared queue so simultaneous wakeups cannot notify twice.
export async function remindDailyNote(now = new Date()) {
  const {config, profiles = {}} = await chrome.storage.local.get(['config', 'profiles']);
  if (!config?.profile || config.reminderEnabled === false) {
    await chrome.alarms.clear(NOTE_ALARM);
    return;
  }
  const day = today(now);
  const time = config.reminderTime || '10:00';
  const due = Date.parse(`${day}T${time}:00`);
  const next = now.getTime() < due ? due : Date.parse(`${addDays(day, 1)}T${time}:00`);
  await chrome.alarms.create(NOTE_ALARM, {when: next});
  const profile = profiles[config.profile];
  const note = profile?.notes?.[day];
  if (now.getTime() < due || !note?.trim() || profile.lastNoteReminder === day) return;
  if (await chrome.notifications.getPermissionLevel() !== 'granted') return;
  const id = `daily-note:${encodeURIComponent(config.profile)}:${day}`;
  await chrome.notifications.create(id, {
    type: 'basic', iconUrl: chrome.runtime.getURL('assets/icon.png'),
    title: `Daily note · ${day}`, message: note,
  });
  profile.lastNoteReminder = day;
  await chrome.storage.local.set({profiles});
}

// Shares the daily note reminder schedule; runs through the shared storage queue.
export async function remindDueTasks(now = new Date()) {
  const {config, profiles = {}, language} = await chrome.storage.local.get(['config', 'profiles', 'language']);
  if (!config?.profile || config.reminderEnabled === false) return;
  const day = today(now);
  const due = Date.parse(`${day}T${config.reminderTime || '10:00'}:00`);
  if (now.getTime() < due || profiles[config.profile]?.lastDueTaskReminder === day) return;
  if (await chrome.notifications.getPermissionLevel() !== 'granted') return;
  const tasks = await refreshPersonalTasks(true);
  if (tasks.error || tasks.profile !== config.profile) return;
  const dueTasks = tasks.items.filter((task) => task.dueDate === day);
  if (dueTasks.length) {
    const isEn = (language || config.language) === 'en';
    const lines = dueTasks.slice(0, 3).map((task) => `• ${task.title}`);
    if (dueTasks.length > 3) {
      lines.push(isEn ? `… and ${dueTasks.length - 3} more` : `… và ${dueTasks.length - 3} task khác`);
    }
    await chrome.notifications.create(`due-tasks:${encodeURIComponent(config.profile)}:${day}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('assets/icon.png'),
      title: isEn ? `Tasks due today (${dueTasks.length}) · ${day}` : `Task đến hạn hôm nay (${dueTasks.length}) · ${day}`,
      message: lines.join('\n'),
    });
  }
  const stored = await chrome.storage.local.get('profiles');
  if (stored.profiles?.[config.profile]) {
    stored.profiles[config.profile].lastDueTaskReminder = day;
    await chrome.storage.local.set({profiles: stored.profiles});
  }
}

// Uses the final checkout time; all callers run through the shared storage queue.
export async function remindMissingHours(now = new Date(), snapshot = null) {
  const started = Date.now();
  const {config, odooConfig, profiles = {}, language} = await chrome.storage.local.get(['config', 'odooConfig', 'profiles', 'language']);
  if (!config?.profile || !odooConfig?.enabled) {
    await chrome.alarms.clear(HOURS_ALARM);
    return;
  }
  const day = today(now), checkout = odooConfig.times[3];
  for (let offset = 0; offset < 8; offset++) {
    const date = addDays(day, offset), weekday = parseDay(date).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const when = Date.parse(`${date}T${checkout}:00`);
    if (when > now.getTime()) {
      await chrome.alarms.create(HOURS_ALARM, {when});
      break;
    }
  }
  const weekday = parseDay(day).getUTCDay();
  if (weekday === 0 || weekday === 6 || now.getTime() < Date.parse(`${day}T${checkout}:00`) ||
      profiles[config.profile]?.lastHoursCheck === day) return;
  snapshot ||= await synchronize(day, true);
  if (!snapshot.configured || snapshot.profile !== config.profile || snapshot.date !== day ||
      snapshot.error || !snapshot.syncedAt || !Number.isFinite(snapshot.day.hours) ||
      today(new Date(now.getTime() + Date.now() - started)) !== day) return;
  const total = snapshot.day.hours + snapshot.day.leaveHours;
  // Match the dashboard's minute display, including manual work and leave.
  if (Math.round(total * 60) < DAILY_HOURS_TARGET * 60) {
    if (await chrome.notifications.getPermissionLevel() !== 'granted') return;
    const isEn = (language || config.language) === 'en';
    await chrome.notifications.create(`${HOURS_ALARM}:${encodeURIComponent(config.profile)}:${day}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('assets/icon.png'),
      title: isEn ? `Missing work hours · ${day}` : `Chưa đủ giờ công · ${day}`,
      message: isEn
        ? `Today: ${formatHoursMinutes(total)} / ${DAILY_HOURS_TARGET}h. Missing ${formatHoursMinutes(DAILY_HOURS_TARGET - total)}.`
        : `Hôm nay: ${formatHoursMinutes(total)} / ${DAILY_HOURS_TARGET}h. Còn thiếu ${formatHoursMinutes(DAILY_HOURS_TARGET - total)}.`,
    });
  }
  // synchronize() writes fresh caches; reload before recording completion.
  const stored = await chrome.storage.local.get('profiles');
  stored.profiles[config.profile].lastHoursCheck = day;
  await chrome.storage.local.set({profiles: stored.profiles});
}

export const ODOO_STATUS_COLORS = {
  checked_in: '#16a34a',
  checked_out: '#dc2626',
  not_today: '#2563eb',
  error: '#d97706',
};

let actionIconBitmap;
const actionIconImages = new Map();

export function renderStatusIcon(bitmap, size, color) {
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext('2d');
  const iconSize = color ? size * 0.92 : size;
  context.drawImage(bitmap, 0, 0, iconSize, iconSize);
  if (color) {
    const radius = size * 0.18;
    const inset = Math.max(0.75, size * 0.04);
    const center = size - radius - inset;
    context.beginPath();
    context.arc(center, center, radius + inset, 0, Math.PI * 2);
    context.fillStyle = '#ffffff';
    context.fill();
    context.beginPath();
    context.arc(center, center, radius, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
  }
  return context.getImageData(0, 0, size, size);
}

async function updateActionIcon(color) {
  if (!chrome.action.setIcon || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return;
  try {
    let images = actionIconImages.get(color);
    if (!images) {
      if (!actionIconBitmap) {
        const response = await fetch(chrome.runtime.getURL('assets/icon.png'));
        if (!response.ok) throw new Error('Unable to load the toolbar icon.');
        actionIconBitmap = await createImageBitmap(await response.blob());
      }
      images = Object.fromEntries([16, 32, 48].map(size => [size, renderStatusIcon(actionIconBitmap, size, color)]));
      actionIconImages.set(color, images);
    }
    await chrome.action.setIcon({imageData: images});
  } catch (error) {
    // A cosmetic icon failure must not interrupt attendance sync or scheduling.
    console.warn('Unable to update the attendance icon:', error);
  }
}

export async function updateActionBadge(config, data, language = 'vi') {
  if (typeof chrome === 'undefined' || !chrome.action) return;
  if (chrome.action.setBadgeText) await chrome.action.setBadgeText({text: ''});

  if (!config?.enabled) {
    await updateActionIcon(null);
    if (chrome.action.setTitle) await chrome.action.setTitle({title: 'GitLab Work Hours Tracker'});
    return;
  }

  const status = data?.error ? 'error' : data?.state || 'not_today';
  const color = ODOO_STATUS_COLORS[status] || (data?.error ? ODOO_STATUS_COLORS.error : null);

  await updateActionIcon(color);

  const isEn = language === 'en';
  const statusTitles = {
    checked_in: isEn ? 'GitLab Work Hours Tracker (Checked in)' : 'GitLab Work Hours Tracker (Đang check-in)',
    checked_out: isEn ? 'GitLab Work Hours Tracker (Checked out)' : 'GitLab Work Hours Tracker (Đã check-out)',
    not_today: isEn ? 'GitLab Work Hours Tracker (Not checked in today)' : 'GitLab Work Hours Tracker (Chưa check-in hôm nay)',
    error: isEn ? 'GitLab Work Hours Tracker (Odoo error)' : 'GitLab Work Hours Tracker (Lỗi Odoo)',
  };
  if (chrome.action.setTitle) {
    await chrome.action.setTitle({title: statusTitles[status] || 'GitLab Work Hours Tracker'});
  }
}

async function initialize() {
  await chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
  const alarm = await chrome.alarms.get(ALARM);
  if (!alarm || alarm.periodInMinutes !== SYNC_MINUTES) {
    await chrome.alarms.create(ALARM, {delayInMinutes: SYNC_MINUTES, periodInMinutes: SYNC_MINUTES});
  }
  await remindDailyNote();
  await remindMissingHours();
  const {odooConfig, language, defaultView} = await chrome.storage.local.get(['odooConfig', 'language', 'defaultView']);
  if (defaultView === 'immersive' && chrome.action?.setPopup) {
    await chrome.action.setPopup({popup: ''});
  }
  if (odooConfig?.enabled) {
    const odooAlarm = await chrome.alarms.get(ODOO_ALARM);
    if (!odooAlarm || odooAlarm.periodInMinutes !== SYNC_MINUTES) {
      await chrome.alarms.create(ODOO_ALARM, {periodInMinutes: SYNC_MINUTES});
    }
    await refreshOdoo();
  } else {
    await updateActionBadge(null, null, language);
  }
}

// Failure warnings stay on screen, so keep only the latest one for each milestone.
async function clearOdooFailures(day, slot) {
  for (let tick = 0; tick < 4; tick++) await chrome.notifications.clear(`odoo-failed:${day}:${slot}:${tick}`);
}

// Warnings do not dismiss themselves, so remove them when the settings they came from change.
async function clearOdooNotifications() {
  for (const id of Object.keys(await chrome.notifications.getAll())) {
    if (/^odoo-(?:attendance|failed):/.test(id)) await chrome.notifications.clear(id);
  }
}

function odooFailureText(error, slot, time, language, canMute) {
  setLanguage(language);
  const action = slot % 2 === 0 ? 'check-in' : 'check-out';
  return {
    title: t('odoo.failure_title', {action, time}),
    message: `${t(`odoo.${error}`)}\n${t('odoo.failure_hint', {action})}`,
    ...(canMute ? {buttons: [{title: t('odoo.mute_today')}]} : {}),
  };
}

export async function refreshOdoo(now = new Date(), scheduledCheck = false) {
  const started = Date.now(), requestedAt = now.getTime();
  const {odooConfig, odooData, odooNotified, odooAutoAttempts, language} = await chrome.storage.local.get(['odooConfig', 'odooData', 'odooNotified', 'odooAutoAttempts', 'language']);
  if (!odooConfig?.enabled) {
    await updateActionBadge(odooConfig, null, language);
    return {config: odooConfig || null, data: null};
  }
  const {odooAutomationUnlocked} = await chrome.storage.local.get('odooAutomationUnlocked');
  odooConfig.autoAttendance = odooConfig.autoAttendance === true && odooAutomationUnlocked === true;
  if (odooConfig.autoAttendance && odooConfig.autoJitterSeed === undefined) {
    odooConfig.autoJitterSeed = crypto.getRandomValues(new Uint32Array(1))[0];
    await chrome.storage.local.set({odooConfig});
  }
  const {config, profiles, odooMutedDay} = await chrome.storage.local.get(['config', 'profiles', 'odooMutedDay']);
  const requestedDay = today(now), requestedWindow = attendanceWindow(odooConfig, now);
  const onLeave = (profiles?.[config?.profile]?.leaves || []).some((leave) => leave.day === requestedDay && leave.hours >= DAILY_HOURS_TARGET);
  // Keep the alarms running on leave days so deleting the leave entry resumes attendance checks.
  if (scheduledCheck && (requestedWindow === null || onLeave)) {
    if (requestedWindow !== null) await clearOdooFailures(requestedDay, requestedWindow);
    const next = nextAttendanceReminder(odooConfig, now);
    if (next !== null) await chrome.alarms.create(ODOO_REMINDER_ALARM, {when: next});
    else await chrome.alarms.clear(ODOO_REMINDER_ALARM);
    await updateActionBadge(odooConfig, odooData, language);
    return {config: odooConfig, data: odooData || null};
  }
  let data;
  try {
    if (!await chrome.permissions.contains({origins: [`${odooConfig.url}/*`]})) throw new Error('permission_required');
    data = await readAttendance(odooConfig, now);
  } catch (error) {
    const code = ['login_required', 'no_employee', 'permission_required'].includes(error.message) ? error.message : 'unavailable';
    data = {state: 'unknown', error: code, checkedAt: now.toISOString()};
  }
  now = new Date(now.getTime() + Date.now() - started);
  const day = today(now);
  const notified = odooNotified?.day === day ? odooNotified : {day, keys: []};
  notified.completed ||= [];
  const keyFor = (slot) => `${odooConfig.url}|${data.employeeId}|${slot}|${odooConfig.times[slot]}`;
  // A failed read has no employee ID; rely on completions already recorded for this server and time.
  // Automation tracks its bound employee, so another signed-in account cannot complete a milestone for it.
  const trackedEmployee = () => odooConfig.autoAttendance ? odooConfig.autoEmployeeId : data.employeeId;
  const isCompleted = (slot) => trackedEmployee()
    ? notified.completed.includes(`${odooConfig.url}|${trackedEmployee()}|${slot}|${odooConfig.times[slot]}`)
    : notified.completed.some((key) => key.startsWith(`${odooConfig.url}|`) && key.endsWith(`|${slot}|${odooConfig.times[slot]}`));
  let slot = attendanceReminder(odooConfig, data, now);
  if (odooConfig.autoAttendance && !data.error && data.employeeId !== odooConfig.autoEmployeeId) {
    data.autoError = 'account_changed';
  } else if (scheduledCheck && odooConfig.autoAttendance && slot !== null && !notified.completed.includes(keyFor(slot))) {
    const attempts = odooAutoAttempts?.day === day ? odooAutoAttempts : {day, keys: []};
    const key = keyFor(slot);
    if (attempts.keys.includes(key)) {
      data.autoError = 'auto_unconfirmed';
    } else if (slot % 2 === 0 && data.state === 'checked_in') {
      // A previous shift is still open. Never turn a requested check-in into check-out.
      data.autoError = 'previous_shift_open';
    } else {
      // Persist before sending: an ambiguous failure must never retry this toggle.
      attempts.keys.push(key);
      await chrome.storage.local.set({odooAutoAttempts: attempts});
      now = new Date(requestedAt + Date.now() - started);
      if (attendanceWindow(odooConfig, now) === slot) {
        try {
          // ponytail: Odoo's toggle can race with another device; an idempotent server endpoint is needed to prevent that race.
          const changed = await changeAttendance(odooConfig, now);
          if (changed.employeeId !== odooConfig.autoEmployeeId || (slot % 2 === 0 ? changed.state !== 'checked_in' : changed.state === 'checked_in')) {
            throw new Error('unexpected_attendance');
          }
          data = changed;
          slot = attendanceReminder(odooConfig, data, now);
        } catch {
          try {data = await readAttendance(odooConfig, now);}
          catch {data = {state: 'unknown', error: 'unavailable', checkedAt: now.toISOString()};}
          slot = attendanceReminder(odooConfig, data, now);
          if (slot !== null || data.error || data.employeeId !== odooConfig.autoEmployeeId) data.autoError = 'auto_unconfirmed';
        }
      }
    }
  }
  now = new Date(requestedAt + Date.now() - started);
  slot = attendanceReminder(odooConfig, data, now);
  await chrome.storage.local.set({odooData: data});
  const window = attendanceWindow(odooConfig, now);
  if (window !== null && !data.error && data.employeeId && slot === null && !notified.completed.includes(keyFor(window))) {
    notified.completed.push(keyFor(window));
    await chrome.storage.local.set({odooNotified: notified});
  }
  const failure = data.error || data.autoError;
  if (window !== null && (isCompleted(window) || (scheduledCheck && !failure))) await clearOdooFailures(day, window);
  // Muting covers only an unreachable Odoo, never an attendance action that was already attempted.
  const canMute = data.error === 'unavailable' && !data.autoError;
  const muted = canMute && odooMutedDay === day;
  if (scheduledCheck && odooConfig.autoAttendance && window !== null && failure && !muted && !isCompleted(window) && await chrome.notifications.getPermissionLevel() === 'granted') {
    const tick = Math.floor((now.getTime() - attendanceDeadlines(odooConfig, day)[window]) / (10 * 60000));
    const key = `${odooConfig.url}|failed|${window}|${odooConfig.times[window]}|${tick}`;
    if (!notified.keys.includes(key)) {
      await clearOdooFailures(day, window);
      await chrome.notifications.create(`odoo-failed:${day}:${window}:${tick}`, {
        type: 'basic', iconUrl: chrome.runtime.getURL('assets/icon.png'), requireInteraction: true,
        ...odooFailureText(failure, window, odooConfig.times[window], language, canMute),
      });
      notified.keys.push(key);
      await chrome.storage.local.set({odooNotified: notified});
    }
  }
  // Without automation an unreadable Odoo is not reported as an error; remind once per milestone instead.
  if (scheduledCheck && !odooConfig.autoAttendance && odooConfig.reminders && window !== null && failure && !isCompleted(window) && await chrome.notifications.getPermissionLevel() === 'granted') {
    const key = `${odooConfig.url}|unverified|${window}|${odooConfig.times[window]}`;
    if (!notified.keys.includes(key)) {
      setLanguage(language);
      const action = window % 2 === 0 ? 'check-in' : 'check-out';
      await chrome.notifications.create(`odoo-attendance:${window}:0`, {
        type: 'basic', iconUrl: chrome.runtime.getURL('assets/icon.png'),
        title: `Odoo · ${window % 2 === 0 ? 'Check-in' : 'Check-out'} · ${odooConfig.times[window]}`,
        message: t('odoo.time_reminder', {action}),
      });
      notified.keys.push(key);
      await chrome.storage.local.set({odooNotified: notified});
    }
  }
  if (scheduledCheck && !failure && odooConfig.reminders && slot !== null && !notified.completed.includes(keyFor(slot)) && await chrome.notifications.getPermissionLevel() === 'granted') {
    const start = attendanceDeadlines(odooConfig, day)[slot];
    const tick = Math.floor((now.getTime() - start) / (10 * 60000));
    const key = `${keyFor(slot)}|${tick}`;
    if (!notified.keys.includes(key)) {
      const checkIn = slot % 2 === 0;
      await chrome.notifications.create(`odoo-attendance:${slot}:${tick}`, {
        type: 'basic', iconUrl: chrome.runtime.getURL('assets/icon.png'),
        title: `Odoo · ${checkIn ? 'Check-in' : 'Check-out'} · ${odooConfig.times[slot]}`,
        message: language === 'en'
          ? checkIn ? 'No check-in recorded for this shift. Open Odoo to review your attendance.' : 'You are still checked in. Open Odoo to review your check-out.'
          : checkIn ? 'Chưa có check-in cho ca này. Mở Odoo để kiểm tra chấm công.' : 'Vẫn đang check-in. Mở Odoo để kiểm tra check-out.',
      });
      notified.keys.push(key);
      await chrome.storage.local.set({odooNotified: notified});
    }
  }
  const completedSlots = odooConfig.times.map((_, i) => i).filter(isCompleted);
  const nextReminder = nextAttendanceReminder(odooConfig, now, completedSlots);
  if (nextReminder !== null) await chrome.alarms.create(ODOO_REMINDER_ALARM, {when: nextReminder});
  else await chrome.alarms.clear(ODOO_REMINDER_ALARM);
  await updateActionBadge(odooConfig, data, language);
  return {config: odooConfig, data};
}

async function request(config, token, query, variables = {}) {
  const response = await fetch(`${config.url}/api/graphql`, {
    method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(25000),
    headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
    body: JSON.stringify({query, variables}),
  });
  if (!response.ok) throw new Error(`GitLab returned HTTP ${response.status}. Check your token and its read_api scope.`);
  const data = await response.json();
  if (data.errors?.length) throw new Error(`GitLab: ${data.errors.map((error) => error.message).join('; ')}`);
  if (!data.data) throw new Error('GitLab returned no data.');
  return data.data;
}

async function getToken() {
  const session = await chrome.storage.session.get('token');
  if (session.token) return session.token;
  return (await chrome.storage.local.get('token')).token;
}

export async function refreshPersonalTasks(force = false) {
  const {config} = await chrome.storage.local.get('config');
  if (!config?.profile) return {configured:false, items:[]};
  const scope=JSON.stringify([3,config.profile,config.projects]);
  const stored=await chrome.storage.local.get('personalTaskCache');
  let cache=stored.personalTaskCache?.scope===scope ? stored.personalTaskCache : null;
  // Opening the UI only reads stored Tasks; fetching and planning require an explicit refresh.
  if (force) {
    try {
      const token=await getToken();
      if (!token) throw new Error('Re-enter your GitLab token to sync Tasks.');
      const items=[], cursors=new Set(); let after=null;
      while (true) {
        const {issues}=await request(config,token,PERSONAL_TASKS_QUERY,{username:config.username,after});
        if (!Array.isArray(issues?.nodes)||!issues.pageInfo) throw new Error('Incomplete GitLab Task list.');
        items.push(...issues.nodes);
        if (!issues.pageInfo.hasNextPage) break;
        after=issues.pageInfo.endCursor;
        if (!after || cursors.has(after)) throw new Error('Invalid Task pagination cursor.');
        cursors.add(after);
      }
      const tasks=normalizePersonalTasks(items,config);
      const configuredPaths=new Set((config.projects||[]).map(p=>p.url));
      const unconfiguredTasks=tasks.filter(task=>!configuredPaths.has(task.projectPath));
      if (unconfiguredTasks.length) {
        const {profiles}=await chrome.storage.local.get('profiles');
        const names=new Map();
        const timelogCaches=Object.values(profiles?.[config.profile]?.caches || {})
          .sort((a,b)=>(a.syncedAt || '').localeCompare(b.syncedAt || ''));
        for (const timelogCache of timelogCaches) {
          for (const log of timelogCache.logs || []) {
            if (log.projectPath && typeof log.project==='string' && log.project!==log.projectPath) {
              const name=projectName(log.project).trim();
              if (name) names.set(log.projectPath,name);
            }
          }
        }
        const paths=[...new Set(unconfiguredTasks.map(task=>task.projectPath))].filter(path=>!names.has(path));
        // GitLab accepts at most 50 full paths per projects query.
        for (let offset=0; offset<paths.length; offset+=50) {
          const {projects}=await request(config,token,TASK_PROJECTS_QUERY,{paths:paths.slice(offset,offset+50)});
          if (!Array.isArray(projects?.nodes)) throw new Error('Incomplete GitLab project names.');
          for (const project of projects.nodes) {
            if (typeof project?.name==='string' && project.name.trim()) names.set(project.fullPath,project.name.trim());
          }
        }
        for (const task of unconfiguredTasks) {
          if (!names.has(task.projectPath)) throw new Error(`GitLab did not return a name for project ${task.projectPath}.`);
          task.project=names.get(task.projectPath);
        }
      }
      cache={scope,items:tasks,syncedAt:new Date().toISOString(),error:null};
    } catch(error) { cache={...cache,scope,error:error.message}; }
    cache.attemptedAt=new Date().toISOString();
    await chrome.storage.local.set({personalTaskCache:cache});
  }
  return {configured:true,profile:config.profile,items:cache?.items||[],syncedAt:cache?.syncedAt||null,error:cache?.error||null};
}

async function synchronize(day, force = false, cachedOnly = false) {
  const stored = await chrome.storage.local.get(['config', 'profiles']);
  const config = stored.config;
  if (!config?.profile) return {configured: false};
  const profiles = stored.profiles || {};
  const profile = profiles[config.profile] || {leaves: [], caches: {}};
  const range = periods(day), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const key = `${timeZone}|${range.start}/${range.end}`;
  let cache = profile.caches[key]?.taskOnly === true ? profile.caches[key] : undefined;
  const token = await getToken();
  const syncNeeded = force || !cache || Date.now() - Date.parse(cache.attemptedAt || cache.syncedAt || '') >= SYNC_MINUTES * 60000;
  if (syncNeeded && !cachedOnly) {
    try {
      if (!token) throw new Error('Re-enter your token to resume GitLab sync.');
      const logs = [], seen = new Set();
      let after = null;
      while (true) {
        const data = await request(config, token, TIMELOG_QUERY, {
          username: config.username, start: new Date(`${range.start}T00:00:00`).toISOString(),
          end: new Date(`${range.end}T00:00:00`).toISOString(), after,
          includeProjectName: true,
        });
        const connection = data.timelogs;
        if (!Array.isArray(connection?.nodes) || !connection.pageInfo) throw new Error('GitLab returned an incomplete timelog list.');
        logs.push(...connection.nodes);
        if (!connection.pageInfo.hasNextPage) break;
        after = connection.pageInfo.endCursor;
        if (!after || seen.has(after)) throw new Error('GitLab returned an invalid pagination cursor.');
        seen.add(after);
      }
      await chrome.storage.session.remove('reportDataCache');
      cache = {taskOnly: true, logs: normalizeLogs(logs, config, config.username, range.start, range.end), syncedAt: new Date().toISOString(), error: null};
    } catch (error) {
      cache = {...cache, error: error instanceof Error ? error.message : 'Unable to connect to GitLab.'};
    }
    cache.attemptedAt = new Date().toISOString();
    profile.caches[key] = cache;
    // Keep four recent windows; GitLab remains the source of older work logs.
    const recent = Object.entries(profile.caches).sort((a, b) =>
      String(b[1].attemptedAt || b[1].syncedAt || '').localeCompare(String(a[1].attemptedAt || a[1].syncedAt || '')),
    ).slice(0, 4);
    profile.caches = Object.fromEntries(recent);
    profiles[config.profile] = profile;
    await chrome.storage.local.set({profiles});
  }
  // A failed first fetch is unknown, not zero hours.
  const snapshot = makeSnapshot(day, cache?.syncedAt ? cache : null, profile.leaves, profile.manualEntries);
  snapshot.error = cache?.error || null;
  const notes = Object.fromEntries(Object.entries(profile.notes || {}).filter(([date]) => date >= range.monthStart && date < range.monthEnd));
  return {...snapshot, notes, manualRevision: profile.manualRevision || '', profile: config.profile, configured: true, username: config.username, name: config.name || config.username, needsToken: !token, ...(cachedOnly ? {syncing: syncNeeded} : {})};
}

export async function handleMessage(message) {
  switch (message.type) {
    case 'tasks.snapshot': return refreshPersonalTasks(Boolean(message.force));
    case 'odoo.settings': {
      const {odooConfig, odooData} = await chrome.storage.local.get(['odooConfig', 'odooData']);
      const {odooAutomationUnlocked} = await chrome.storage.local.get('odooAutomationUnlocked');
      if (odooConfig) odooConfig.autoAttendance = odooConfig.autoAttendance === true && odooAutomationUnlocked === true;
      return {config: odooConfig || null, data: odooData || null, automationUnlocked: odooAutomationUnlocked === true};
    }
    case 'odoo.connect': {
      const config = validateOdooConfig(message.config);
      if (!await chrome.permissions.contains({origins: [`${config.url}/*`]})) throw new Error('Allow access to your Odoo server first.');
      if (config.autoAttendance) {
        const {odooAutomationUnlocked, odooConfig: existing} = await chrome.storage.local.get(['odooAutomationUnlocked', 'odooConfig']);
        if (odooAutomationUnlocked !== true) throw new Error('Unlock automatic attendance first.');
        config.autoEmployeeId = (await readAttendance(config)).employeeId;
        config.autoJitterSeed = Number.isInteger(existing?.autoJitterSeed) ? existing.autoJitterSeed : crypto.getRandomValues(new Uint32Array(1))[0];
      }
      await chrome.storage.local.set({odooConfig: config});
      await chrome.storage.local.remove('odooMutedDay');
      await clearOdooNotifications();
      await chrome.alarms.create(ODOO_ALARM, {periodInMinutes: SYNC_MINUTES});
      await remindMissingHours();
      return refreshOdoo();
    }
    case 'odoo.lock': {
      await chrome.storage.local.remove('odooAutomationUnlocked');
      const {odooConfig} = await chrome.storage.local.get('odooConfig');
      if (odooConfig) {
        odooConfig.autoAttendance = false;
        delete odooConfig.autoEmployeeId;
        delete odooConfig.autoJitterSeed;
        await chrome.storage.local.set({odooConfig});
      }
      if (!odooConfig?.reminders) {
        await chrome.alarms.clear(ODOO_REMINDER_ALARM);
        await clearOdooNotifications();
      }
      return handleMessage({type: 'odoo.settings'});
    }
    case 'odoo.refresh': return refreshOdoo();
    case 'odoo.disconnect': {
      await chrome.storage.local.remove(['odooConfig', 'odooData', 'odooMutedDay']);
      await clearOdooNotifications();
      await chrome.alarms.clear(ODOO_ALARM);
      await chrome.alarms.clear(ODOO_REMINDER_ALARM);
      await chrome.alarms.clear(HOURS_ALARM);
      await updateActionBadge(null, null);
      return {config: null, data: null};
    }
    case 'settings.update_general': {
      const {config} = await chrome.storage.local.get('config');
      if (config) {
        if (message.config?.excelPattern !== undefined) config.excelPattern = message.config.excelPattern;
        if (message.config?.reminderEnabled !== undefined) config.reminderEnabled = message.config.reminderEnabled;
        if (message.config?.reminderTime !== undefined) config.reminderTime = message.config.reminderTime;
        if (message.config?.language !== undefined) config.language = message.config.language;
        await chrome.storage.local.set({config});
        await remindDailyNote();
        const {odooConfig, odooData} = await chrome.storage.local.get(['odooConfig', 'odooData']);
        await updateActionBadge(odooConfig, odooData, config.language);
      }
      return {config};
    }
    case 'settings': {
      const {config} = await chrome.storage.local.get('config');
      return {config: config ? {...validateConfig(config), username: config.username, name: config.name || config.username} : null, hasToken: Boolean(await getToken())};
    }
    case 'user.profile': {
      const {config} = await chrome.storage.local.get('config');
      if (!config) return null;
      if (config.name && config.name !== config.username) return {username: config.username, name: config.name};
      const token = await getToken();
      if (!token) return {username: config.username, name: config.name || config.username};
      try {
        const user = (await request(config, token, 'query { currentUser { username name } }')).currentUser;
        if (user?.name) {
          config.name = user.name;
          await chrome.storage.local.set({config});
          return {username: config.username, name: user.name};
        }
      } catch {}
      return {username: config.username, name: config.name || config.username};
    }
    case 'connect': {
      await chrome.storage.local.remove('personalTaskCache');
      const config = validateConfig(message.config);
      const existing = (await chrome.storage.local.get('config')).config;
      const token = String(message.token || (existing?.url === config.url ? await getToken() : '') || '').trim();
      if (!token) throw new Error('Enter a GitLab token with the read_api scope.');
      const user = (await request(config, token, 'query { currentUser { username name } }')).currentUser;
      if (!user?.username) throw new Error('GitLab could not identify the account for this token.');
      config.username = user.username;
      config.name = user.name || user.username;
      config.profile = `${config.url}|${user.username}`;
      const {profiles = {}} = await chrome.storage.local.get('profiles');
      for (const profile of Object.values(profiles)) profile.caches = {};
      profiles[config.profile] ||= {leaves: [], caches: {}};
      await chrome.storage.local.set({config, profiles});
      if (config.rememberToken) {
        await chrome.storage.local.set({token});
        await chrome.storage.session.remove('token');
      } else {
        await chrome.storage.session.set({token});
        await chrome.storage.local.remove('token');
      }
      await remindDailyNote();
      const snapshot = await synchronize(message.day || today(), true);
      await remindMissingHours(new Date(), snapshot);
      return snapshot;
    }
    case 'snapshot.cached': return synchronize(message.day || today(), false, true);
    case 'snapshot': return synchronize(message.day || today(), Boolean(message.force));
    case 'note.unlock':
    case 'note.save': {
      parseDay(message.day);
      if (typeof message.text !== 'string' || message.text.length > 5000) throw new Error('Notes must be 5,000 characters or fewer.');
      const {config, profiles = {}} = await chrome.storage.local.get(['config', 'profiles']);
      if (!config?.profile) throw new Error('Connect to GitLab before adding notes.');
      if (message.profile !== config.profile) throw new Error('Your account has changed. Reopen the day to edit its note.');
      const profile = profiles[config.profile];
      if (await verifyAttendanceCode(message.text)) {
        const {odooAutomationUnlocked} = await chrome.storage.local.get('odooAutomationUnlocked');
        if (odooAutomationUnlocked !== true) {
          const {odooConfig} = await chrome.storage.local.get('odooConfig');
          if (odooConfig) {
            odooConfig.autoAttendance = false;
            delete odooConfig.autoEmployeeId;
            await chrome.storage.local.set({odooConfig});
          }
          await chrome.storage.local.set({odooAutomationUnlocked: true});
        }
        return {saved: false, unlocked: true, text: profile.notes?.[message.day] || ''};
      }
      if (message.type === 'note.unlock') return {unlocked: false};
      profile.notes ||= {};
      if (message.text.trim()) profile.notes[message.day] = message.text;
      else delete profile.notes[message.day];
      await chrome.storage.local.set({profiles});
      await remindDailyNote();
      return {saved: true};
    }
    case 'manual.save':
    case 'manual.delete': {
      const {config, profiles = {}} = await chrome.storage.local.get(['config', 'profiles']);
      if (!config?.profile || message.profile !== config.profile) throw new Error('Your account has changed. Reopen Timelog to edit work.');
      const profile = profiles[config.profile];
      const entries = profile.manualEntries || [];
      if (message.id && !entries.some(entry => entry.id === message.id)) throw new Error('The work entry was not found.');
      if (message.type === 'manual.delete') {
        if (!message.id) throw new Error('Choose a work entry to delete.');
        profile.manualEntries = entries.filter(entry => entry.id !== message.id);
      } else {
        const entry = {...validateManualEntry(message.entry), id: message.id || crypto.randomUUID()};
        profile.manualEntries = [...entries.filter(row => row.id !== entry.id), entry];
      }
      profile.manualRevision = crypto.randomUUID();
      profiles[config.profile] = profile;
      await chrome.storage.local.set({profiles});
      return {saved: true};
    }
    case 'leave.save': {
      const {config, profiles = {}} = await chrome.storage.local.get(['config', 'profiles']);
      if (!config?.profile) throw new Error('Connect to GitLab before adding leave.');
      const profile = profiles[config.profile], entry = {...validateLeave(message.entry), id: message.id || crypto.randomUUID()};
      if (message.id && !profile.leaves.some((row) => row.id === message.id)) throw new Error('The leave entry to edit was not found.');
      if (profile.leaves.some((row) => row.day === entry.day && row.id !== entry.id)) throw new Error('This day already has a leave entry. Edit the existing entry.');
      profile.leaves = [...profile.leaves.filter((row) => row.id !== entry.id), entry];
      await chrome.storage.local.set({profiles});
      return {saved: true};
    }
    case 'leave.delete': {
      const {config, profiles = {}} = await chrome.storage.local.get(['config', 'profiles']);
      const profile = profiles[config?.profile];
      if (!profile?.leaves.some((row) => row.id === message.id)) throw new Error('The leave entry to delete was not found.');
      profile.leaves = profile.leaves.filter((row) => row.id !== message.id);
      await chrome.storage.local.set({profiles});
      return {deleted: true};
    }
    case 'backup': {
      const {config, profiles = {}, language, odooConfig} = await chrome.storage.local.get(['config', 'profiles', 'language', 'odooConfig']);
      if (!config?.profile) throw new Error('Connect an account before creating a backup.');
      return {version: 2, profile: config.profile, leaves: profiles[config.profile].leaves,
        manualEntries: profiles[config.profile].manualEntries || [], notes: profiles[config.profile].notes || {},
        settings: {...validateConfig({...config, language: language || config.language}),
          odooConfig: odooConfig ? {...validateOdooConfig(odooConfig), autoAttendance: false} : null}};
    }
    case 'restore': {
      const {config, profiles = {}} = await chrome.storage.local.get(['config', 'profiles']);
      const backup = message.backup;
      if (!config?.profile || ![1, 2].includes(backup?.version) || backup.profile !== config.profile || !Array.isArray(backup.leaves)) {
        throw new Error('This backup is invalid or belongs to another GitLab account.');
      }
      const byDay = new Map(profiles[config.profile].leaves.map((row) => [row.day, row]));
      let added = 0;
      for (const input of backup.leaves) {
        const entry = validateLeave(input), old = byDay.get(entry.day);
        if (old && (old.hours !== entry.hours || old.reason !== entry.reason)) throw new Error(`A different leave entry already exists for ${entry.day}. No data was overwritten.`);
        if (!old) {byDay.set(entry.day, {...entry, id: crypto.randomUUID()}); added++;}
      }
      if (backup.manualEntries !== undefined && !Array.isArray(backup.manualEntries)) throw new Error('Invalid work entries in backup.');
      const manualEntries = new Map((profiles[config.profile].manualEntries || []).map(entry => [entry.id, entry]));
      for (const input of backup.manualEntries || []) {
        const entry = validateManualEntry(input);
        if (typeof input.id !== 'string' || !input.id) throw new Error('Invalid work entry ID in backup.');
        const old = manualEntries.get(input.id);
        if (old && (old.day !== entry.day || old.title !== entry.title || old.hours !== entry.hours)) throw new Error('A different work entry already exists. No data was overwritten.');
        if (!old) {manualEntries.set(input.id, {...entry, id: input.id}); added++;}
      }
      const notes = {...profiles[config.profile].notes};
      if (backup.notes !== undefined && (!backup.notes || typeof backup.notes !== 'object' || Array.isArray(backup.notes))) throw new Error('Invalid notes in backup.');
      for (const [day, text] of Object.entries(backup.notes || {})) {
        parseDay(day);
        if (typeof text !== 'string' || text.length > 5000) throw new Error('Notes must be 5,000 characters or fewer.');
        if (!text.trim()) continue;
        if (notes[day] !== undefined && notes[day] !== text) throw new Error(`A different note already exists for ${day}. No data was overwritten.`);
        if (notes[day] === undefined) {notes[day] = text; added++;}
      }
      const updates = {};
      if (backup.settings !== undefined) {
        if (!backup.settings || typeof backup.settings !== 'object' || Array.isArray(backup.settings)) throw new Error('Invalid settings in backup.');
        const restored = validateConfig(backup.settings);
        if (restored.url !== config.url) throw new Error('Backup settings belong to another GitLab server.');
        updates.config = {...config, ...restored};
        updates.language = restored.language;
        if (Object.hasOwn(backup.settings, 'odooConfig')) {
          updates.odooConfig = backup.settings.odooConfig === null ? null
            : {...validateOdooConfig(backup.settings.odooConfig), autoAttendance: false};
        }
      }
      const token = updates.config ? await getToken() : null;
      if (token && updates.config.rememberToken) updates.token = token;
      profiles[config.profile].leaves = [...byDay.values()];
      profiles[config.profile].manualEntries = [...manualEntries.values()];
      profiles[config.profile].notes = notes;
      if (updates.config) profiles[config.profile].caches = {};
      profiles[config.profile].manualRevision = crypto.randomUUID();
      await chrome.storage.local.set({profiles, ...updates});
      if (updates.config) {
        if (token && !updates.config.rememberToken) await chrome.storage.session.set({token});
        if (updates.config.rememberToken) await chrome.storage.session.remove('token');
        else await chrome.storage.local.remove('token');
      }
      await remindDailyNote();
      await remindMissingHours();
      if (Object.hasOwn(updates, 'odooConfig')) {
        await chrome.storage.local.remove(['odooData', 'odooMutedDay']);
        await clearOdooNotifications();
        if (updates.odooConfig) await chrome.alarms.create(ODOO_ALARM, {periodInMinutes: SYNC_MINUTES});
        else await chrome.alarms.clear(ODOO_ALARM);
        const next = updates.odooConfig ? nextAttendanceReminder(updates.odooConfig) : null;
        if (next !== null) await chrome.alarms.create(ODOO_REMINDER_ALARM, {when: next});
        else await chrome.alarms.clear(ODOO_REMINDER_ALARM);
        await updateActionBadge(updates.odooConfig, null, updates.language);
      }
      return {added};
    }
    case 'export': {
      const snapshot = await synchronize(message.day || today(), true);
      if (!snapshot.configured) throw new Error('Connect to GitLab before exporting data.');
      return {csv: exportCsv(snapshot), filename: `tasks_${snapshot.date.slice(5, 7)}_${snapshot.date.slice(0, 4)}.csv`};
    }
    case 'export_excel_data': {
      const day = message.day || today();
      const {reportDataCache: previous} = await chrome.storage.session.get('reportDataCache');
      const fresh = previous && Date.now() - previous.createdAt < SYNC_MINUTES * 60000;
      const snapshot = await synchronize(day, Boolean(message.force) || !fresh);
      if (!snapshot.configured) throw new Error('Connect to GitLab before exporting data.');
      if (snapshot.error) throw new Error(snapshot.error);
      const {config} = await chrome.storage.local.get('config');
      const token = await getToken();
      if (!token) throw new Error('A GitLab token is required to fetch task details.');
      const key = JSON.stringify([snapshot.profile, day.slice(0, 7), snapshot.range, snapshot.syncedAt,
        snapshot.manualRevision, snapshot.leaves, config]);
      const {reportDataCache: cached} = await chrome.storage.session.get('reportDataCache');
      if (!message.force && fresh && cached?.key === key) return cached.data;

      const groupedTasks = processProjectData(snapshot.logs);
      const offEntries = processOffData(snapshot.leaves);

      // Merge configured project renames with any additional projects discovered from this month's logs.
      const configuredPaths = new Set((config.projects || []).map((p) => p.url));
      const discoveredProjects = [...new Map(
        snapshot.logs
          .filter((log) => log.type !== 'MANUAL' && log.projectPath && !configuredPaths.has(log.projectPath))
          .map((log) => [log.projectPath, {project: log.project, url: log.projectPath}])
      ).values()].sort((a, b) => a.url.localeCompare(b.url));
      const reportConfig = {...config, reportMonth: day.slice(0, 7), projects: [...(config.projects || []), ...discoveredProjects]};
      const enrichmentMap = await enrichTasks(request, reportConfig, token, groupedTasks);
      const { projectBlocks, stats } = buildProjectData(groupedTasks, enrichmentMap, reportConfig);

      const year = Number(day.slice(0, 4));
      const month = Number(day.slice(5, 7));
      const filename = formatExcelFilename(config?.excelPattern, month, year);

      const data = {month, year, projectBlocks, offEntries, stats, filename};
      // Incomplete enrichment must be retried, never reused as a complete report.
      if (!enrichmentMap.failed) {
        await chrome.storage.session.set({reportDataCache: {key, createdAt: Date.now(), data}});
      } else {
        await chrome.storage.session.remove('reportDataCache');
      }
      return data;
    }
    case 'disconnect': {
      await chrome.storage.local.remove('personalTaskCache');
      await chrome.storage.local.remove(['config', 'token']);
      await chrome.storage.session.remove(['token', 'reportDataCache']);
      await chrome.alarms.clear(NOTE_ALARM);
      await chrome.alarms.clear(HOURS_ALARM);
      return {disconnected: true};
    }
    case 'view.set_default': {
      const mode = message.mode === 'immersive' ? 'immersive' : 'popup';
      await chrome.storage.local.set({defaultView: mode});
      if (chrome.action?.setPopup) {
        await chrome.action.setPopup({popup: mode === 'immersive' ? '' : 'src/popup.html'});
      }
      return {defaultView: mode};
    }
    default: throw new Error('This action is not supported.');
  }
}

// These only read storage, so they must not wait behind network requests in the shared queue.
const isStorageRead = (message) => ['settings', 'odoo.settings', 'snapshot.cached'].includes(message.type) ||
  (message.type === 'tasks.snapshot' && !message.force);
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  (isStorageRead(message) ? handleMessage(message) : serial(() => handleMessage(message))).then((data) => reply({ok: true, data}),
    (error) => reply({ok: false, error: error instanceof Error ? error.message : 'The action failed.'}));
  return true;
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HOURS_ALARM) {
    void serial(() => remindMissingHours()).catch(console.error);
    return;
  }
  if (alarm.name === ODOO_ALARM || alarm.name === ODOO_REMINDER_ALARM) {
    void serial(async () => {
      await refreshOdoo(new Date(), alarm.name === ODOO_REMINDER_ALARM);
      await remindMissingHours();
    }).catch(console.error);
    return;
  }
  if (alarm.name === NOTE_ALARM || alarm.name === ALARM) {
    void serial(async () => {
      await remindDailyNote();
      if (alarm.name === NOTE_ALARM) await remindDueTasks();
      if (alarm.name === ALARM) {
        const snapshot = await synchronize(today(), true);
        await remindMissingHours(new Date(), snapshot);
      }
    }).catch(console.error);
  }
});
chrome.notifications.onClicked.addListener((id) => {
  void serial(async () => {
    if (/^odoo-(?:attendance:[0-3](?::[0-3])?|failed:\d{4}-\d{2}-\d{2}:[0-3]:[0-3])$/.test(id)) {
      const {odooConfig} = await chrome.storage.local.get('odooConfig');
      if (odooConfig?.enabled) await chrome.tabs.create({url: `${odooConfig.url}/web`});
      await chrome.notifications.clear(id);
      return;
    }
    const dueMatch = /^due-tasks:(.+):(\d{4}-\d{2}-\d{2})$/.exec(id);
    if (dueMatch) {
      const {config, defaultView} = await chrome.storage.local.get(['config', 'defaultView']);
      if (encodeURIComponent(config?.profile) !== dueMatch[1]) return;
      const target = defaultView === 'immersive' ? 'src/immersive.html#card-tasks-board' : 'src/popup.html?tab=tasks#panel-tasks';
      await chrome.tabs.create({url: chrome.runtime.getURL(target)});
      await chrome.notifications.clear(id);
      return;
    }
    const match = /^(?:daily-note|daily-hours):(.+):(\d{4}-\d{2}-\d{2})$/.exec(id);
    if (!match) return;
    const {config} = await chrome.storage.local.get('config');
    if (encodeURIComponent(config?.profile) !== match[1]) return;
    await chrome.tabs.create({url: chrome.runtime.getURL(`src/popup.html?note=${match[2]}`)});
    await chrome.notifications.clear(id);
  }).catch(console.error);
});
chrome.notifications.onButtonClicked.addListener((id) => {
  const match = /^odoo-failed:(\d{4}-\d{2}-\d{2}):[0-3]:[0-3]$/.exec(id);
  if (!match) return;
  void serial(async () => {
    // Use the warning's own day: it may still be on screen the next morning.
    if (match[1] === today()) await chrome.storage.local.set({odooMutedDay: match[1]});
    await chrome.notifications.clear(id);
  }).catch(console.error);
});
chrome.action?.onClicked?.addListener?.(() => {
  void serial(async () => {
    await chrome.tabs.create({url: chrome.runtime.getURL('src/immersive.html')});
  }).catch(console.error);
});
const start = () => void serial(initialize).catch(console.error);
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
start();
