import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test, beforeEach} from 'node:test';
import '../src/vendor/exceljs.min.js';
import {SYNC_MINUTES, today, periods, parseDay, normalizeLogs, makeSnapshot, validateConfig, validateLeave, exportCsv, projectName, timeAllocation, workProjectKey} from '../src/core.js';
import {dailyReport} from '../src/tasks.js';
import {verifyAttendanceCode, ODOO_TIMES, AUTO_JITTER_MINUTES, validateOdooConfig, parseAttendance, readAttendance, attendanceDeadlines, attendanceOffsetMs, attendanceReminder, attendanceWindow, nextAttendanceReminder, formatHoursMinutes} from '../src/odoo.js';

// Existing fixtures use Vietnam time; timezone-specific cases override it explicitly.
process.env.TZ = 'Asia/Ho_Chi_Minh';

const ExcelJS = globalThis.ExcelJS;
const ODOO_URL = 'https://odoo.example.com';
import {t, getLanguage, setLanguage} from '../src/i18n.js';
import {
  parseWorkItemResponse,
  parseMergeRequestResponse,
  QUERY_WORK_ITEM,
  QUERY_MERGE_REQUEST,
  processProjectData,
  processOffData,
  enrichTasks,
  buildProjectData,
  generateExcelWorkbook,
  formatMonthDayYear,
  parseMonthDayYear,
  formatExcelFilename,
} from '../src/excel.js';

const config = {url: 'https://gitlab.example.com', projects: [{project: 'Project A', url: 'group/a'}], rememberToken: false};
const log = (id, spentAt, seconds = 3600, extra = {}) => ({
  id, spentAt, timeSpent: seconds, user: {username: 'me'}, project: {fullPath: 'group/a'},
  issue: {type: 'TASK', iid: 12, title: 'Work item', webUrl: 'https://gitlab.example.com/group/a/-/work_items/12'},
  mergeRequest: null, summary: '', ...extra,
});

test('timelogs preserve Task/MR states without caching unused estimates', () => {
  const issue = {type: 'TASK', iid: 12, title: 'Work', webUrl: 'https://gitlab.example.com/group/a/-/issues/12'};
  const inputs = [
    log('open', '2026-10-01T01:00:00Z', 1800, {issue: {...issue, state: 'opened', timeEstimate: 9000}}),
    log('closed', '2026-10-01T01:00:00Z', 3600, {issue: {...issue, state: 'closed', timeEstimate: 0}}),
    log('merged', '2026-10-01T01:00:00Z', 3600, {issue: null, mergeRequest: {...issue, state: 'merged', timeEstimate: 7200}}),
    log('legacy', '2026-10-01T01:00:00Z'),
    log('invalid', '2026-10-01T01:00:00Z', 3600, {issue: {...issue, timeEstimate: -1}}),
  ];
  const rows = normalizeLogs(inputs, config, 'me', '2026-10-01', '2026-11-01');
  const byId = Object.fromEntries(rows.map(row => [row.id, row]));
  assert.equal(byId.open.state, 'opened');
  assert.equal(byId.open.hours, 0.5);
  assert.ok(rows.every(row => !Object.hasOwn(row, 'estimateHours')));
  assert.equal(byId.closed.state, 'closed');
  assert.equal(byId.merged.state, 'merged');
  assert.equal(byId.merged.type, 'MR');
  assert.equal(byId.legacy.state, null);
  assert.equal(makeSnapshot('2026-10-01', {logs: rows}, []).day.hours, 4.5);
});

test('Vietnam dates, Monday weeks, leap month and exclusive date boundaries', () => {
  assert.equal(today(new Date('2026-09-30T17:00:00Z')), '2026-10-01');
  assert.deepEqual(periods('2024-02-01'), {
    dayStart: '2024-02-01', dayEnd: '2024-02-02', weekStart: '2024-01-29', weekEnd: '2024-02-05',
    monthStart: '2024-02-01', monthEnd: '2024-03-01', start: '2024-01-29', end: '2024-03-01',
  });
  assert.throws(() => parseDay('2024-02-30'));
  const inputs = [
    log('before', '2026-09-30T16:59:59Z'), log('first', '2026-09-30T17:00:00Z'),
    log('fix', '2026-10-01T01:00:00Z', -1800), log('last', '2026-10-31T16:59:59Z', 7200),
    log('after', '2026-10-31T17:00:00Z'), log('someone', '2026-10-01T01:00:00Z', 3600, {user: {username: 'other'}}),
    log('outside', '2026-10-01T01:00:00Z', 3600, {project: {fullPath: 'outside/project'}}),
    log('first', '2026-09-30T17:00:00Z'),
  ];
  const rows = normalizeLogs(inputs, config, 'me', '2026-10-01', '2026-11-01');
  assert.equal(rows.length, 4);
  assert.equal(rows.find((row) => row.id === 'outside')?.project, 'outside/project');
  const snapshot = makeSnapshot('2026-10-01', {logs: rows, syncedAt: new Date().toISOString()}, [{day: '2026-10-01', hours: 4, reason: 'Leave'}]);
  assert.equal(snapshot.day.hours, 1.5);
  assert.equal(snapshot.week.hours, 1.5);
  assert.equal(snapshot.month.hours, 3.5);
  assert.equal(makeSnapshot('2026-10-01', null, []).month.hours, null);
  const crossWeekLogs = [
    {id: 'sep', date: '2026-09-29', project: 'Project A', task: '1', type: 'TASK', hours: 3, title: 'Sep task'},
    {id: 'oct', date: '2026-10-01', project: 'Project A', task: '2', type: 'TASK', hours: 2, title: 'Oct task'},
  ];
  const crossWeekLeaves = [
    {id: 'l-sep', day: '2026-09-28', hours: 8, reason: 'Sep leave'},
    {id: 'l-oct', day: '2026-10-02', hours: 4, reason: 'Oct leave'},
  ];
  const crossSnapshot = makeSnapshot('2026-10-01', {logs: crossWeekLogs, syncedAt: new Date().toISOString()}, crossWeekLeaves);
  assert.equal(crossSnapshot.week.hours, 2);
  assert.equal(crossSnapshot.week.leaveHours, 4);
  const csv = exportCsv(snapshot);
  assert.ok(csv.startsWith('\uFEFF"Project","Task","Type","Time","Date"'));
  assert.ok(csv.includes('"OFF","Leave","OFF","4","October 1, 2026"'));
  assert.ok(csv.includes('"Project A","12","TASK","-0.5","October 1, 2026"'));
  assert.throws(() => exportCsv({...snapshot, error: 'Offline'}));
});

test('configuration and leave validation; external task links do not become executable links', () => {
  assert.equal(validateConfig({...config, projects: JSON.stringify([...config.projects, {project: 'OFF', url: ''}])}).projects.length, 1);
  assert.throws(() => validateConfig({...config, url: 'http://remote.example.com'}));
  assert.throws(() => validateConfig({...config, projects: [...config.projects, ...config.projects]}));
  assert.throws(() => validateConfig({...config, projects: [null]}));
  for (const hours of [0, -1, NaN, Infinity, 25]) assert.throws(() => validateLeave({day: '2026-10-01', hours, reason: 'Off'}));
  assert.throws(() => validateLeave({day: '2026-10-01', hours: 8, reason: ''}));
  const rows = normalizeLogs([log('unsafe', '2026-10-01T01:00:00Z', 3600, {issue: {type: 'TASK', iid: 1, title: '<script>', webUrl: 'javascript:alert(1)'}})], config, 'me', '2026-10-01', '2026-11-01');
  assert.equal(rows[0].url, null);
});

let local = {}, session = {}, fetches = [], replyPages = [], alarm;
let noteAlarm, hoursAlarm, odooAlarm, odooReminderAlarm, notifications = [], openedTabs = [];
let actionBadge = {text: '', color: '', title: ''};
let actionIcon = null;
const events = {};
function area(getData) {
  return {
    async get(keys) {
      const data = getData(), result = {};
      for (const key of (Array.isArray(keys) ? keys : [keys])) if (key in data) result[key] = structuredClone(data[key]);
      return result;
    },
    async set(data) {Object.assign(getData(), structuredClone(data));},
    async remove(keys) {for (const key of (Array.isArray(keys) ? keys : [keys])) delete getData()[key];},
    async setAccessLevel() {},
  };
}
globalThis.chrome = {
  permissions: {async contains() {return true;}},
  storage: {local: area(() => local), session: area(() => session)},
  alarms: {
    async get(name) {return name === 'daily-note' ? noteAlarm : name === 'daily-hours' ? hoursAlarm : name === 'odoo-attendance' ? odooAlarm : name === 'odoo-reminder' ? odooReminderAlarm : alarm;},
    async create(name, options) {
      if (name === 'daily-note') noteAlarm = {name, ...options};
      else if (name === 'daily-hours') hoursAlarm = {name, ...options};
      else if (name === 'odoo-attendance') odooAlarm = {name, ...options};
      else if (name === 'odoo-reminder') odooReminderAlarm = {name, ...options};
      else alarm = {name, ...options};
    },
    async clear(name) {
      if (name === 'daily-note') noteAlarm = undefined;
      if (name === 'daily-hours') hoursAlarm = undefined;
      if (name === 'odoo-attendance') odooAlarm = undefined;
      if (name === 'odoo-reminder') odooReminderAlarm = undefined;
    },
    onAlarm: {addListener(fn) {events.alarm = fn;}},
  },
  action: {
    async setBadgeText(options) {actionBadge.text = options.text;},
    async setBadgeBackgroundColor(options) {actionBadge.color = options.color;},
    async setBadgeTextColor(options) {actionBadge.textColor = options.color;},
    async setTitle(options) {actionBadge.title = options.title;},
    async setIcon(options) {actionIcon = options;},
  },
  notifications: {
    async getPermissionLevel() {return 'granted';},
    async create(id, options) {notifications.push({id, ...options});},
    async clear() {},
    async getAll() {return {};},
    onClicked: {addListener(fn) {events.notificationClick = fn;}},
    onButtonClicked: {addListener(fn) {events.notificationButton = fn;}},
  },
  tabs: {async create(options) {openedTabs.push(options);}},
  runtime: {id: 'test-extension', getURL: (path) => `chrome-extension://test-extension/${path}`, onMessage: {addListener(fn) {events.message = fn;}},
    onInstalled: {addListener(fn) {events.installed = fn;}}, onStartup: {addListener(fn) {events.startup = fn;}},
  },
};
globalThis.fetch = async (url, options) => {
  if (url.includes('/resource_state_events?')) {
    fetches.push({url});
    return {ok: true, headers: new Headers(), json: async () => []};
  }
  const payload = JSON.parse(options.body); fetches.push(payload);
  if (payload.query.includes('currentUser')) return {ok: true, async json() {return {data: {currentUser: {username: 'me'}}};}};
  if (payload.query.includes('workItem(iid:')) {
    return {
      ok: true,
      async json() {
        return {
          data: {
            namespace: {
              workItem: {
                closedAt: '2026-10-05T12:00:00Z',
                widgets: [
                  { startDate: '2026-10-01', dueDate: '2026-10-10' },
                  { timeEstimate: 16200 },
                ],
              },
            },
          },
        };
      },
    };
  }
  if (payload.query.includes('mergeRequest(iid:')) {
    return {
      ok: true,
      async json() {
        return {
          data: {
            project: {
              mergeRequest: { timeEstimate: 7200 },
            },
          },
        };
      },
    };
  }
  const response = replyPages.shift();
  if (response instanceof Error) throw response;
  if (!response) throw new Error('Unexpected fetch');
  return {ok: true, async json() {return response;}};
};
const {handleMessage, remindDailyNote, remindDueTasks, remindMissingHours, refreshOdoo, updateActionBadge, renderStatusIcon, ODOO_STATUS_COLORS} = await import('../src/background.js');
const page = (nodes, hasNextPage = false, endCursor = null) => ({data: {timelogs: {nodes, pageInfo: {hasNextPage, endCursor}}}});
const day = '2026-10-01';
async function connect() {
  replyPages.push(page([log('one', '2026-10-01T01:00:00Z')]));
  return handleMessage({type: 'connect', config, token: 'test-token', day});
}
beforeEach(() => {local = {}; session = {}; fetches = []; replyPages = []; notifications = []; openedTabs = []; noteAlarm = undefined; hoursAlarm = undefined; odooAlarm = undefined; odooReminderAlarm = undefined; actionBadge = {text: '', color: '', title: ''}; actionIcon = null;});

test('system timezone controls local dates and attendance reminders in multiple regions', () => {
  const previous = process.env.TZ;
  try {
    for (const [zone, expectedDay, reminder] of [
      ['America/New_York', '2026-09-30', '2026-10-01T12:30:00Z'],
      ['America/Los_Angeles', '2026-09-30', '2026-10-01T15:30:00Z'],
      ['Asia/Ho_Chi_Minh', '2026-10-01', '2026-10-01T01:30:00Z'],
      ['Asia/Kolkata', '2026-10-01', '2026-10-01T03:00:00Z'],
    ]) {
      process.env.TZ = zone;
      const instant = new Date('2026-10-01T01:00:00Z');
      assert.equal(today(instant), expectedDay);
      const rows = normalizeLogs([log('one', instant.toISOString())], config, 'me', '2026-09-01', '2026-11-01');
      assert.equal(rows[0].date, expectedDay);
      const settings = validateOdooConfig({url: ODOO_URL, reminders: true});
      assert.equal(nextAttendanceReminder(settings, new Date('2026-10-01T08:00:00')), Date.parse(reminder));
      const now = new Date('2026-10-01T08:30:00');
      assert.equal(attendanceWindow(settings, now), 0);
      const absent = parseAttendance({id: 7, attendance_state: 'checked_out', last_check_in: false}, now);
      assert.equal(attendanceReminder(settings, absent, now), 0);
      const morning = new Date('2026-10-01T08:20:00');
      const checkedOut = parseAttendance({id: 7, attendance_state: 'checked_out', last_check_in: morning.toISOString().slice(0, 19).replace('T', ' ')}, now);
      assert.equal(checkedOut.state, 'checked_out');
      assert.equal(checkedOut.lastCheckIn, morning.toISOString());
      assert.equal(attendanceReminder(settings, checkedOut, now), null);
    }
  } finally {process.env.TZ = previous;}
});

test('timezone changes invalidate GitLab caches and scheduling follows daylight saving changes', async () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    await connect();
    assert.equal(fetches.at(-1).variables.start, '2026-09-28T04:00:00.000Z');
    assert.equal(fetches.at(-1).variables.end, '2026-11-01T04:00:00.000Z');
    const before = fetches.length;
    process.env.TZ = 'America/Los_Angeles';
    replyPages.push(page([log('local-day', '2026-10-01T07:30:00Z')]));
    const snapshot = await handleMessage({type: 'snapshot', day});
    assert.equal(fetches.length, before + 1);
    assert.equal(fetches.at(-1).variables.start, '2026-09-28T07:00:00.000Z');
    assert.equal(snapshot.logs[0].date, day);
    process.env.TZ = 'America/New_York';
    replyPages.push(page([]));
    await handleMessage({type: 'snapshot', day: '2026-03-10'});
    assert.equal(fetches.at(-1).variables.start, '2026-03-01T05:00:00.000Z');
    assert.equal(fetches.at(-1).variables.end, '2026-04-01T04:00:00.000Z');
    for (const [now, next, hours] of [
      ['2026-03-07T15:00:00Z', '2026-03-08T14:00:00Z', 23],
      ['2026-10-31T14:00:00Z', '2026-11-01T15:00:00Z', 25],
    ]) {
      await remindDailyNote(new Date(now));
      assert.equal(noteAlarm.when, Date.parse(next));
      assert.equal((noteAlarm.when - Date.parse(now)) / 3600000, hours);
    }
    const settings = validateOdooConfig({url: ODOO_URL, reminders: true});
    assert.equal(nextAttendanceReminder(settings, new Date('2026-10-30T18:30:00')), Date.parse('2026-11-02T13:30:00Z'));
  } finally {process.env.TZ = previous;}
});

test('thirty-minute scheduling is recreated; refresh reads every page, caches, and handles deleted logs', async () => {
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(SYNC_MINUTES, 30);
  assert.equal(alarm.periodInMinutes, 30);
  await connect();
  assert.equal(local.token, undefined);
  assert.equal(session.token, 'test-token');
  const before = fetches.length;
  assert.equal((await handleMessage({type: 'snapshot', day})).month.hours, 1);
  assert.equal(fetches.length, before);
  replyPages.push(page([log('one', '2026-10-01T01:00:00Z')], true, 'next'), page([log('two', '2026-10-01T02:00:00Z', 7200)]));
  const snapshot = await handleMessage({type: 'snapshot', day, force: true});
  assert.equal(snapshot.month.hours, 3);
  assert.equal(fetches.at(-1).variables.after, 'next');
  replyPages.push(page([]));
  assert.equal((await handleMessage({type: 'snapshot', day, force: true})).month.hours, 0);
});

test('failed pagination preserves old data; a failed first load stays unknown; retry requires force or five minutes', async () => {
  await connect();
  replyPages.push(page([log('partial', '2026-10-01T02:00:00Z', 7200)], true, 'next'), new Error('Offline'));
  const stale = await handleMessage({type: 'snapshot', day, force: true});
  assert.equal(stale.month.hours, 1);
  assert.equal(stale.error, 'Offline');
  const before = fetches.length;
  assert.equal((await handleMessage({type: 'snapshot', day})).month.hours, 1);
  assert.equal(fetches.length, before);
  await assert.rejects(handleMessage({type: 'export', day}));
  local.profiles[local.config.profile].caches = {};
  replyPages.push(new Error('Offline'));
  assert.equal((await handleMessage({type: 'snapshot', day})).month.hours, null);
});

test('the scheduled alarm forces a refresh of the current period even with a fresh cache', async () => {
  await connect();
  const current = today();
  replyPages.push(page([log('current', `${current}T09:00:00+07:00`, 7200)]));
  const before = fetches.length;
  events.alarm({name: 'unrelated'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches.length, before);
  events.alarm({name: 'gitlab-sync'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches.length, before + 1);
  assert.equal((await handleMessage({type: 'snapshot', day: current})).day.hours, 2);
});

test('leave create/edit/delete, atomic restore, account isolation and token-free backups', async () => {
  await connect();
  await handleMessage({type: 'leave.save', entry: {day, hours: 4, reason: 'Vacation, "AM"'}});
  await assert.rejects(handleMessage({type: 'leave.save', entry: {day, hours: 8, reason: 'Duplicate'}}));
  const backup = await handleMessage({type: 'backup'}), id = backup.leaves[0].id;
  assert.equal(JSON.stringify(backup).includes('test-token'), false);
  await handleMessage({type: 'leave.save', id, entry: {day, hours: 8, reason: 'Full day'}});
  const snapshot = await handleMessage({type: 'snapshot', day});
  assert.equal(snapshot.day.hours, 1);
  assert.equal(snapshot.day.leaveHours, 8);
  await assert.rejects(handleMessage({type: 'restore', backup: {...backup, profile: 'other-account'}}));
  await assert.rejects(handleMessage({type: 'restore', backup: {...backup, leaves: [{day: '2026-10-02', hours: 8, reason: 'Valid'}, {day: 'bad', hours: 8, reason: 'Invalid'}]}}));
  assert.equal((await handleMessage({type: 'backup'})).leaves.length, 1);
  await handleMessage({type: 'leave.delete', id});
  assert.equal((await handleMessage({type: 'backup'})).leaves.length, 0);
  assert.equal((await handleMessage({type: 'restore', backup})).added, 1);
  assert.equal((await handleMessage({type: 'restore', backup})).added, 0);
  replyPages.push(page([log('one', '2026-10-01T01:00:00Z')]));
  const exported = await handleMessage({type: 'export', day});
  assert.equal(exported.filename, 'tasks_10_2026.csv');
  assert.ok(exported.csv.includes('"OFF","Vacation, ""AM""","OFF","4"'));
});

test('backup restores notes and settings, rejects conflicts atomically and accepts legacy files', async () => {
  await connect();
  const profile = local.config.profile;
  local.profiles[profile].notes = {[day]: 'First note', '2026-11-01': 'Next month'};
  Object.assign(local.config, {excelPattern: 'Work_MM_YYYY', reminderTime: '09:45', reminderEnabled: false, rememberToken: true});
  local.language = 'en';
  local.odooConfig = {...validateOdooConfig({url: ODOO_URL, reminders: true, autoAttendance: true}), autoEmployeeId: 7};
  local.odooAutomationUnlocked = true;
  const backup = await handleMessage({type: 'backup'});
  assert.equal(backup.version, 2);
  assert.deepEqual(backup.notes, local.profiles[profile].notes);
  assert.equal(backup.settings.language, 'en');
  assert.equal(backup.settings.odooConfig.autoAttendance, false);
  assert.equal(backup.settings.odooConfig.autoEmployeeId, undefined);
  assert.equal(JSON.stringify(backup).includes('test-token'), false);
  assert.equal(JSON.stringify(backup).includes('odooAutomationUnlocked'), false);

  local.profiles[profile].notes = {};
  local.config.excelPattern = 'Changed';
  local.odooData = {state: 'checked_in'};
  const result = await handleMessage({type: 'restore', backup});
  assert.equal(result.added, 2);
  assert.deepEqual(local.profiles[profile].notes, backup.notes);
  assert.equal(local.config.excelPattern, 'Work_MM_YYYY');
  assert.equal(local.config.reminderTime, '09:45');
  assert.equal(local.language, 'en');
  assert.equal(local.token, 'test-token');
  assert.equal(session.token, undefined);
  assert.equal(local.odooConfig.autoAttendance, false);
  assert.equal(local.odooConfig.autoEmployeeId, undefined);
  assert.equal(local.odooData, undefined);
  assert.equal(odooAlarm.periodInMinutes, 30);
  assert.equal(noteAlarm, undefined);
  assert.equal((await handleMessage({type: 'settings'})).config.language, 'en');
  assert.equal((await handleMessage({type: 'restore', backup})).added, 0);

  for (const bad of [
    {...backup, notes: {[day]: 'Conflicting note'}},
    {...backup, notes: {'2026-02-30': 'Invalid date'}},
    {...backup, notes: {[day]: 'x'.repeat(5001)}},
    {...backup, notes: []},
    {...backup, settings: {...backup.settings, reminderTime: '25:00'}},
    {...backup, settings: {...backup.settings, url: 'https://other.example.com'}},
    {...backup, settings: {...backup.settings, odooConfig: {url: 'http://unsafe.example.com'}}},
  ]) {
    const before = structuredClone(local);
    await assert.rejects(handleMessage({type: 'restore', backup: {...bad, leaves: [{day, hours: 8, reason: 'Must not be saved'}]}}));
    assert.deepEqual(local, before);
  }
  const legacy = {version: 1, profile, leaves: []};
  assert.equal((await handleMessage({type: 'restore', backup: legacy})).added, 0);
  assert.deepEqual(local.profiles[profile].notes, backup.notes);
  const sessionBackup = {...backup, settings: {...backup.settings, rememberToken: false, token: 'injected', odooConfig: {...backup.settings.odooConfig, autoAttendance: true, autoEmployeeId: 99}}};
  await handleMessage({type: 'restore', backup: sessionBackup});
  assert.equal(session.token, 'test-token');
  assert.equal(local.token, undefined);
  assert.equal(local.config.token, undefined);
  assert.equal(local.odooConfig.autoAttendance, false);
  assert.equal(local.odooConfig.autoEmployeeId, undefined);
  await handleMessage({type: 'restore', backup: {...backup, settings: {...backup.settings, odooConfig: null}}});
  assert.equal(local.odooConfig, null);
  assert.equal(odooAlarm, undefined);
  assert.equal(odooReminderAlarm, undefined);
});

test('daily notes persist independently of sync, validate input and stay isolated by account and month', async () => {
  await assert.rejects(handleMessage({type: 'note.save', day, text: 'No account'}));
  await connect();
  const profile = local.config.profile;
  const save = (date, text) => handleMessage({type: 'note.save', day: date, profile, text});
  const text = 'Việc cần làm\n<script>alert(1)</script>';
  await save(day, text);
  await save('2026-10-02', 'Ngày mai');
  await save('2026-11-01', 'Tháng sau');
  let snapshot = await handleMessage({type: 'snapshot', day});
  assert.deepEqual(snapshot.notes, {[day]: text, '2026-10-02': 'Ngày mai'});
  assert.equal(snapshot.month.hours, 1);
  const before = fetches.length;
  await save(day, 'Nội dung đã sửa');
  assert.equal(fetches.length, before);
  await assert.rejects(save('2026-02-30', 'Invalid day'));
  await assert.rejects(save(day, 'x'.repeat(5001)));
  await assert.rejects(save(day, null));
  assert.equal(local.profiles[profile].notes[day], 'Nội dung đã sửa');
  await save('2026-10-02', '   ');
  assert.equal(local.profiles[profile].notes['2026-10-02'], undefined);
  replyPages.push(new Error('Offline'));
  snapshot = await handleMessage({type: 'snapshot', day, force: true});
  assert.equal(snapshot.error, 'Offline');
  assert.equal(snapshot.notes[day], 'Nội dung đã sửa');
  await save(day, 'Ghi được khi mất mạng');
  session = {};
  snapshot = await handleMessage({type: 'snapshot', day});
  assert.equal(snapshot.notes[day], 'Ghi được khi mất mạng');
  await handleMessage({type: 'disconnect'});
  await connect();
  assert.equal((await handleMessage({type: 'snapshot', day})).notes[day], 'Ghi được khi mất mạng');
  local.config.profile = 'https://gitlab.example.com|other';
  local.profiles[local.config.profile] = {leaves: [], caches: {}};
  await assert.rejects(save(day, 'Wrong account'));
  replyPages.push(page([]));
  assert.deepEqual((await handleMessage({type: 'snapshot', day})).notes, {});
  await handleMessage({type: 'note.save', day, profile: local.config.profile, text: 'Other account'});
  assert.equal(local.profiles[profile].notes[day], 'Ghi được khi mất mạng');
});

test('attendance unlock consumes exact codes, preserves notes and persists across browser sessions', async () => {
  assert.equal(await verifyAttendanceCode('wrong-code'), false);
  assert.equal(await verifyAttendanceCode('short'), false);
  assert.equal(await verifyAttendanceCode(' wrong-code '), false);
  await connect();
  const profile = local.config.profile;
  const note = 'Keep this saved note';
  await handleMessage({type: 'note.save', day, profile, text: note});
  local.odooConfig = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true}), autoEmployeeId: 7};
  const fetchOriginal = globalThis.fetch, deriveOriginal = crypto.subtle.deriveBits;
  let writes = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/systray_check_in_out')) writes++;
    return {ok: true, json: async () => ({result: {id: 7, attendance_state: 'checked_out', last_check_in: false}})};
  };
  // Supply the real code through the environment for a full crypto verification.
  // Routine runs mock only the successful KDF result, never storing the real code.
  const code = process.env.ODOO_UNLOCK_TEST_CODE || 'fixtureKey';
  try {
    const settings = await handleMessage({type: 'odoo.settings'});
    assert.equal(settings.automationUnlocked, false);
    assert.equal(settings.config.autoAttendance, false);
    await assert.rejects(handleMessage({type: 'odoo.connect', config: {url: ODOO_URL, autoAttendance: true}}), /Unlock/);
    await refreshOdoo(new Date('2026-10-08T08:30:00+07:00'), true);
    assert.equal(writes, 0);
    assert.deepEqual(await handleMessage({type: 'note.unlock', day, profile, text: 'wrong-code'}), {unlocked: false});
    assert.equal(local.odooAutomationUnlocked, undefined);
    assert.equal(local.profiles[profile].notes[day], note);
    if (!process.env.ODOO_UNLOCK_TEST_CODE) {
      const verifierSource = fs.readFileSync(new URL('../src/odoo.js', import.meta.url), 'utf8');
      const hash = verifierSource.match(/const C1 = '([a-f0-9]+)'/)[1];
      crypto.subtle.deriveBits = async (params) => {
        assert.equal(params.iterations, 600000);
        assert.equal(params.salt.length, 16);
        assert.equal(params.hash, 'SHA-256');
        return Uint8Array.from(hash.match(/../g), byte => parseInt(byte, 16)).buffer;
      };
    }
    const unlocked = await handleMessage({type: 'note.unlock', day, profile, text: code});
    assert.deepEqual(unlocked, {saved: false, unlocked: true, text: note});
    assert.equal(local.odooAutomationUnlocked, true);
    assert.equal(local.profiles[profile].notes[day], note);
    assert.equal(local.odooConfig.autoAttendance, false);
    assert.equal((await handleMessage({type: 'odoo.settings'})).config.autoAttendance, false);
    // Saving before the input's unlock response arrives must also consume the code.
    assert.equal((await handleMessage({type: 'note.save', day: '2026-10-02', profile, text: code})).text, '');
    assert.equal(local.profiles[profile].notes['2026-10-02'], undefined);
    assert.ok(!JSON.stringify(local).includes(code));
    await handleMessage({type: 'odoo.connect', config: {url: ODOO_URL, autoAttendance: true}});
    assert.equal((await handleMessage({type: 'odoo.settings'})).config.autoAttendance, true);
    // Clearing session storage on browser restart must preserve the unlock and setting.
    assert.equal((await handleMessage({type: 'odoo.settings'})).automationUnlocked, true);
    session = {};
    assert.equal((await handleMessage({type: 'odoo.settings'})).automationUnlocked, true);
    assert.equal((await handleMessage({type: 'odoo.settings'})).config.autoAttendance, true);
    await refreshOdoo(new Date('2026-10-08T08:40:00+07:00'), true);
    assert.equal(writes, 1);
    await handleMessage({type: 'note.unlock', day, profile, text: code});
    assert.equal(local.odooConfig.autoAttendance, true);
    const locked = await handleMessage({type: 'odoo.lock'});
    assert.equal(locked.automationUnlocked, false);
    assert.equal(locked.config.autoAttendance, false);
    assert.equal(local.odooAutomationUnlocked, undefined);
    assert.equal(local.odooConfig.autoEmployeeId, undefined);
    assert.equal(writes, 1);
    session = {};
    assert.equal((await handleMessage({type: 'odoo.settings'})).automationUnlocked, false);
    await refreshOdoo(new Date('2026-10-09T08:30:00+07:00'), true);
    assert.equal(writes, 1);
    await assert.rejects(handleMessage({type: 'odoo.connect', config: {url: ODOO_URL, autoAttendance: true}}), /Unlock/);
    await handleMessage({type: 'note.unlock', day, profile, text: code});
    assert.equal((await handleMessage({type: 'odoo.settings'})).automationUnlocked, true);
    assert.equal(local.odooConfig.autoAttendance, false);
    assert.equal(local.profiles[profile].notes[day], note);
  } finally {globalThis.fetch = fetchOriginal; crypto.subtle.deriveBits = deriveOriginal;}
});

test('Odoo 17 uses only the read endpoint with the existing browser session and validates responses', async () => {
  const config = validateOdooConfig({url: `${ODOO_URL}/web`, reminders: true});
  assert.equal(config.url, ODOO_URL);
  assert.deepEqual(config.times, ODOO_TIMES);
  for (const url of ['http://odoo.example.com', 'https://user:pass@odoo.example.com', `${ODOO_URL}/web?token=secret`]) {
    assert.throws(() => validateOdooConfig({url}));
  }
  assert.throws(() => validateOdooConfig({}), /Enter your Odoo server URL/);
  assert.throws(() => validateOdooConfig({url: '  '}), /Enter your Odoo server URL/);
  assert.throws(() => validateOdooConfig({url: ODOO_URL, times: ['08:30', '12:00', '11:00', '18:00']}));
  const now = new Date('2026-10-08T09:00:00+07:00');
  const result = {id: 7, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:20:00', hours_today: 4.75};
  const data = await readAttendance(config, now, async (url, options) => {
    assert.equal(url, `${ODOO_URL}/hr_attendance/attendance_user_data`);
    assert.equal(options.credentials, 'include');
    assert.deepEqual(JSON.parse(options.body), {jsonrpc: '2.0', method: 'call', params: {}, id: 1});
    assert.equal(options.headers.Authorization, undefined);
    return {ok: true, json: async () => ({result})};
  });
  assert.equal(data.state, 'checked_in');
  assert.equal(data.lastCheckIn, '2026-10-08T01:20:00.000Z');
  assert.equal(data.hoursToday, 4.75);
  assert.equal(parseAttendance({...result, hours_today: 0}, now).hoursToday, 0);
  for (const hours_today of [undefined, null, '4.75', NaN, Infinity, -1]) {
    assert.equal(parseAttendance({...result, hours_today}, now).hoursToday, null);
  }
  assert.equal(parseAttendance({...result, attendance_state: 'checked_out'}, now).state, 'checked_out');
  assert.equal(parseAttendance({...result, attendance_state: 'checked_out', last_check_in: '2026-10-07 01:20:00'}, now).state, 'not_today');
  assert.equal(parseAttendance({...result, attendance_state: 'checked_out', last_check_in: false}, now).state, 'not_today');
  assert.throws(() => parseAttendance({}, now), /no_employee/);
  assert.throws(() => parseAttendance({...result, last_check_in: 'bad'}, now), /unavailable/);
  assert.throws(() => parseAttendance({...result, last_check_in: '2026-10-09 01:20:00'}, now), /unavailable/);
  await assert.rejects(readAttendance(config, now, async () => ({ok: true, json: async () => ({error: {code: 100}})})), /login_required/);
});

test('Odoo checkout uses the actual attendance timestamp and tolerates missing read access', async () => {
  const config = validateOdooConfig({url: ODOO_URL});
  const now = new Date('2026-10-08T18:10:00+07:00');
  const result = {id: 7, attendance_state: 'checked_out', last_check_in: '2026-10-08 06:25:00', hours_today: 8};
  const checkOut = '2026-10-08 11:00:00';
  const data = await readAttendance(config, now, async (url, options) => {
    if (url.endsWith('/attendance_user_data')) return {ok: true, json: async () => ({result})};
    assert.equal(url, `${ODOO_URL}/web/dataset/call_kw/hr.attendance/search_read`);
    assert.equal(options.credentials, 'include');
    assert.deepEqual(JSON.parse(options.body).params.kwargs, {
      domain: [['employee_id', '=', 7], ['check_in', '=', result.last_check_in]], fields: ['check_out'], limit: 1,
    });
    return {ok: true, json: async () => ({result: [{check_out: checkOut}]})};
  });
  assert.equal(data.lastCheckOut, '2026-10-08T11:00:00.000Z');
  assert.equal(data.lastCheckIn, '2026-10-08T06:25:00.000Z');
  const direct = await readAttendance(config, now, async (url) => {
    assert.ok(url.endsWith('/attendance_user_data'));
    return {ok: true, json: async () => ({result: {...result, attendance: {check_out: checkOut}}})};
  });
  assert.equal(direct.lastCheckOut, data.lastCheckOut);
  for (const response of [{ok: false, status: 403}, {ok: true, json: async () => ({error: {code: 200}})}, {ok: true, json: async () => ({result: []})}]) {
    const unavailable = await readAttendance(config, now, async (url) => url.endsWith('/attendance_user_data')
      ? {ok: true, json: async () => ({result})} : response);
    assert.equal(unavailable.state, 'checked_out');
    assert.equal(unavailable.lastCheckOut, null);
  }
  assert.throws(() => parseAttendance({...result, last_check_out: 'bad'}, now), /unavailable/);
  assert.throws(() => parseAttendance({...result, last_check_out: '2026-10-09 11:00:00'}, now), /unavailable/);
});

test('Odoo reminders distinguish both shifts, skip weekends and do not replay earlier milestones after sleep', () => {
  const config = validateOdooConfig({url: ODOO_URL, reminders: true});
  const at = (time, date = '2026-10-08') => new Date(`${date}T${time}:00+07:00`);
  const absent = (now) => parseAttendance({id: 7, attendance_state: 'checked_out', last_check_in: false}, now);
  const morning = (now, state = 'checked_in') => parseAttendance({id: 7, attendance_state: state, last_check_in: '2026-10-08 01:15:00'}, now);
  assert.equal(attendanceReminder(config, absent(at('08:29')), at('08:29')), null);
  assert.equal(attendanceReminder(config, absent(at('08:30')), at('08:30')), 0);
  assert.equal(attendanceReminder(config, morning(at('08:30')), at('08:30')), null);
  assert.equal(attendanceReminder(config, morning(at('12:00')), at('12:00')), 1);
  assert.equal(attendanceReminder(config, morning(at('12:00'), 'checked_out'), at('12:00')), null);
  assert.equal(attendanceReminder(config, morning(at('13:30'), 'checked_out'), at('13:30')), 2);
  assert.equal(attendanceReminder(config, morning(at('13:30')), at('13:30')), 2);
  const afternoon = parseAttendance({id: 7, attendance_state: 'checked_in', last_check_in: '2026-10-08 06:20:00'}, at('13:30'));
  assert.equal(attendanceReminder(config, afternoon, at('13:30')), null);
  assert.equal(attendanceReminder(config, {...afternoon, checkedAt: at('18:00').toISOString()}, at('18:00')), 3);
  assert.equal(attendanceReminder(config, morning(at('19:00')), at('19:00')), null);
  for (const [start, end, slot] of [['08:50', '09:00', 0], ['12:20', '12:30', 1], ['13:50', '14:00', 2], ['18:20', '18:30', 3]]) {
    const data = slot % 2 ? morning : absent;
    assert.equal(attendanceReminder(config, data(at(start)), at(start)), slot);
    assert.equal(attendanceReminder(config, data(at(end)), at(end)), slot);
    const delayed = new Date(at(end).getTime() + 59999);
    assert.equal(attendanceReminder(config, data(delayed), delayed), slot);
    const expired = new Date(at(end).getTime() + 60000);
    assert.equal(attendanceReminder(config, data(expired), expired), null);
  }
  const saturday = at('08:30', '2026-10-10');
  assert.equal(attendanceReminder(config, absent(saturday), saturday), null);
  assert.equal(attendanceReminder({...config, reminders: false}, absent(at('08:30')), at('08:30')), null);
  assert.equal(attendanceReminder(config, {error: 'login_required'}, at('08:30')), null);
  assert.equal(nextAttendanceReminder(config, at('08:29')), at('08:30').getTime());
  assert.equal(nextAttendanceReminder(config, at('08:30')), at('08:40').getTime());
  assert.equal(nextAttendanceReminder(config, at('08:40')), at('08:50').getTime());
  assert.equal(nextAttendanceReminder(config, at('08:50')), at('09:00').getTime());
  assert.equal(nextAttendanceReminder(config, at('09:00')), at('12:00').getTime());
  assert.equal(nextAttendanceReminder(config, at('08:30'), [0]), at('12:00').getTime());
  assert.equal(nextAttendanceReminder(config, at('12:00')), at('12:10').getTime());
  assert.equal(nextAttendanceReminder(config, at('13:30')), at('13:40').getTime());
  assert.equal(nextAttendanceReminder(config, at('18:20', '2026-10-09')), at('18:30', '2026-10-09').getTime());
  assert.equal(nextAttendanceReminder(config, at('18:30', '2026-10-09')), at('08:30', '2026-10-12').getTime());
  assert.equal(nextAttendanceReminder({...config, reminders: false}, at('08:30')), null);
});

test('Odoo polling persists unknown errors, deduplicates reminders by employee and stops on disconnect', async () => {
  const fetchOriginal = globalThis.fetch, permissionOriginal = chrome.permissions.contains;
  let result = {id: 7, attendance_state: 'checked_out', last_check_in: false, hours_today: 0};
  const now = new Date('2026-10-08T08:30:00+07:00');
  globalThis.fetch = async () => ({ok: true, json: async () => ({result})});
  try {
    local.odooConfig = validateOdooConfig({url: ODOO_URL, reminders: true});
    await refreshOdoo(now, true);
    assert.equal(local.odooData.hoursToday, 0);
    assert.equal(odooReminderAlarm.when, Date.parse('2026-10-08T08:40:00+07:00'));
    await refreshOdoo(now, true);
    assert.equal(notifications.length, 1);
    events.notificationClick(notifications[0].id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(openedTabs.at(-1).url, `${ODOO_URL}/web`);
    result = {id: 8, attendance_state: 'checked_out', last_check_in: false};
    await refreshOdoo(now, true);
    assert.equal(notifications.length, 2);
    globalThis.fetch = async () => {throw new Error('Offline');};
    assert.equal((await refreshOdoo(now, true)).data.state, 'unknown');
    assert.equal(local.odooData.hoursToday, undefined);
    assert.equal(notifications.length, 3);
    globalThis.fetch = async () => ({ok: true, json: async () => ({error: {code: 100}})});
    assert.equal((await refreshOdoo(now, true)).data.error, 'login_required');
    assert.equal(notifications.length, 3);
    chrome.permissions.contains = async () => false;
    assert.equal((await refreshOdoo(now, true)).data.error, 'permission_required');
    await assert.rejects(handleMessage({type: 'odoo.connect', config: {url: ODOO_URL}}));
    chrome.permissions.contains = permissionOriginal;
    globalThis.fetch = async () => ({ok: true, json: async () => ({result})});
    await handleMessage({type: 'odoo.connect', config: {url: ODOO_URL, reminders: false}});
    assert.equal(odooAlarm.periodInMinutes, 30);
    assert.equal(odooReminderAlarm, undefined);
    assert.equal((await handleMessage({type: 'odoo.settings'})).config.reminders, false);
    local.odooData = null;
    events.alarm({name: 'odoo-attendance'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(local.odooData.employeeId, 8);
    odooAlarm = {name: 'odoo-attendance', periodInMinutes: 5};
    events.startup();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(odooAlarm.periodInMinutes, 30);
    await handleMessage({type: 'odoo.disconnect'});
    assert.equal(odooAlarm, undefined);
    assert.equal(local.odooData, undefined);
    assert.equal((await refreshOdoo(now, true)).data, null);
  } finally {
    globalThis.fetch = fetchOriginal;
    chrome.permissions.contains = permissionOriginal;
  }
});

test('Odoo repeats every ten minutes within the window and stops after completion or expiry', async () => {
  const originalFetch = globalThis.fetch;
  const at = (time) => new Date(`2026-10-08T${time}:00+07:00`);
  let result = {id: 7, attendance_state: 'checked_out', last_check_in: false};
  globalThis.fetch = async () => ({ok: true, json: async () => ({result})});
  try {
    local.odooConfig = validateOdooConfig({url: ODOO_URL, reminders: true});
    for (const time of ['08:30', '08:31', '08:40', '08:41', '08:50', '08:51', '09:00', '09:00', '09:01', '09:10']) await refreshOdoo(at(time), true);
    assert.equal(notifications.length, 4);
    assert.equal(new Set(notifications.map(n => n.id)).size, 4);
    assert.equal(odooReminderAlarm.when, at('12:00').getTime());

    assert.equal(notifications.at(-1).id, 'odoo-attendance:0:3');
    events.notificationClick(notifications.at(-1).id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(openedTabs.at(-1).url, `${ODOO_URL}/web`);

    // A different employee completes check-in before the second reminder.
    result = {id: 8, attendance_state: 'checked_out', last_check_in: false};
    await refreshOdoo(at('08:30'), true);
    result = {id: 8, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:35:00'};
    await refreshOdoo(at('08:40'), true);
    assert.equal(notifications.length, 5);
    assert.equal(odooReminderAlarm.when, at('12:00').getTime());
    result = {id: 8, attendance_state: 'checked_out', last_check_in: false};
    await refreshOdoo(at('08:50'), true);
    assert.equal(notifications.length, 5);

    result = {id: 8, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:35:00'};
    await refreshOdoo(at('12:00'), true);
    await refreshOdoo(at('12:10'), true);
    assert.equal(notifications.length, 7);
    result.attendance_state = 'checked_out';
    await refreshOdoo(at('12:20'), true);
    assert.equal(notifications.length, 7);
    assert.equal(odooReminderAlarm.when, at('13:30').getTime());
    result.attendance_state = 'checked_in';
    await refreshOdoo(at('12:25'), true);
    assert.equal(notifications.length, 7);
  } finally {globalThis.fetch = originalFetch;}
});

test('unreachable Odoo sends one plain reminder per milestone, and warns only with automation', async () => {
  const originalFetch = globalThis.fetch, originalClear = chrome.notifications.clear;
  const at = (time) => new Date(`2026-10-08T${time}:00+07:00`);
  const cleared = [];
  let result = null, writes = 0;
  chrome.notifications.clear = async (id) => {cleared.push(id);};
  globalThis.fetch = async (url) => {
    if (!result) throw new Error('Offline');
    if (url.endsWith('/systray_check_in_out')) writes++;
    return {ok: true, json: async () => ({result})};
  };
  try {
    local.odooConfig = validateOdooConfig({url: ODOO_URL, reminders: true});
    await refreshOdoo(at('08:30'));
    assert.equal(notifications.length, 0);
    for (const time of ['08:30', '08:31', '08:40', '08:50', '09:00', '09:01']) await refreshOdoo(at(time), true);
    assert.deepEqual(notifications.map(n => n.id), ['odoo-attendance:0:0']);
    assert.equal(notifications[0].requireInteraction, undefined);
    assert.equal(notifications[0].buttons, undefined);
    assert.match(notifications[0].title, /Check-in · 08:30/);
    assert.match(notifications[0].message, /Đến giờ check-in/);
    events.notificationClick('odoo-attendance:0:0');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(openedTabs.at(-1).url, `${ODOO_URL}/web`);

    // Once checkout is confirmed, losing the network must not warn about it again.
    await refreshOdoo(at('12:00'), true);
    assert.equal(notifications.length, 2);
    assert.match(notifications.at(-1).title, /Check-out · 12:00/);
    assert.equal(odooReminderAlarm.when, at('12:10').getTime());
    result = {id: 7, attendance_state: 'checked_out', last_check_in: '2026-10-08 01:00:00', last_check_out: '2026-10-08 05:05:00'};
    await refreshOdoo(at('12:10'), true);
    result = null;
    await refreshOdoo(at('12:20'), true);
    assert.equal(notifications.length, 2);
    assert.equal(odooReminderAlarm.when, at('13:30').getTime());

    // Automation with reminders disabled still warns, then checks in once reconnected.
    notifications = [];
    local.language = 'en';
    local.odooNotified = undefined;
    local.odooAutomationUnlocked = true;
    local.odooConfig = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42};
    const start = attendanceDeadlines(local.odooConfig, '2026-10-08')[0];
    await refreshOdoo(new Date(start), true);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].requireInteraction, true);
    assert.match(notifications[0].message, /Unable to read Odoo attendance/);
    assert.equal(odooReminderAlarm.when, start + 10 * 60000);
    events.notificationClick(notifications[0].id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(openedTabs.length, 2);
    await refreshOdoo(new Date(start + 5 * 60000), true);
    assert.equal(notifications.length, 1);
    result = {id: 7, attendance_state: 'checked_out', last_check_in: false};
    await refreshOdoo(new Date(start + 10 * 60000), true);
    assert.equal(writes, 1);
  } finally {globalThis.fetch = originalFetch; chrome.notifications.clear = originalClear;}
});

test('automatic attendance failures warn with their cause and replace the generic reminder', async () => {
  const originalFetch = globalThis.fetch, originalClear = chrome.notifications.clear;
  const cleared = [];
  let result, writes = 0;
  chrome.notifications.clear = async (id) => {cleared.push(id);};
  globalThis.fetch = async (url) => {
    if (url.endsWith('/systray_check_in_out')) {writes++; throw new Error('Response lost');}
    return {ok: true, json: async () => ({result})};
  };
  try {
    for (const reminders of [false, true]) {
      notifications = []; cleared.length = 0; writes = 0;
      local = {odooAutomationUnlocked: true,
        odooConfig: {...validateOdooConfig({url: ODOO_URL, reminders, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42}};
      const deadlines = attendanceDeadlines(local.odooConfig, '2026-10-08');
      const check = (slot, minutes = 0, scheduled = true) => refreshOdoo(new Date(deadlines[slot] + minutes * 60000), scheduled);

      // Another account that already checked in must not hide the bound account's missing check-in.
      result = {id: 8, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:00:00'};
      await check(0);
      assert.equal(odooReminderAlarm.when, deadlines[0] + 10 * 60000);
      await check(0, 10);
      assert.deepEqual(notifications.map(n => n.id), ['odoo-failed:2026-10-08:0:0', 'odoo-failed:2026-10-08:0:1']);
      assert.match(notifications[0].message, /Tài khoản chấm công đã đổi/);

      // The toggle is sent once, but its failure is reported at each check.
      result = {id: 7, attendance_state: 'checked_out', last_check_in: false};
      await check(0, 20);
      await check(0, 30);
      assert.equal(writes, 1);
      assert.equal(notifications.length, 4);
      assert.match(notifications[3].message, /Không xác nhận được chấm công tự động/);
      cleared.length = 0;
      await check(0, 30, false);
      assert.deepEqual(cleared, []);
      result = {id: 7, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:00:00'};
      await check(0, 30, false);
      assert.ok(cleared.includes('odoo-failed:2026-10-08:0:3'));

      // The morning shift was never closed.
      await check(2);
      assert.equal(notifications.length, 5);
      assert.match(notifications[4].message, /Ca trước chưa check-out/);
      assert.equal(writes, 1);
    }
  } finally {globalThis.fetch = originalFetch; chrome.notifications.clear = originalClear;}
});

test('full-day leave pauses attendance checks and automation; partial or deleted leave does not', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {calls++; throw new Error('Offline');};
  try {
    local = {odooAutomationUnlocked: true, config: {profile: 'me'},
      profiles: {me: {leaves: [{id: 'x', day: '2026-10-08', hours: 8, reason: 'Leave'}], caches: {}}},
      odooConfig: {...validateOdooConfig({url: ODOO_URL, reminders: true, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42}};
    const start = attendanceDeadlines(local.odooConfig, '2026-10-08')[0];
    await refreshOdoo(new Date(start), true);
    assert.equal(calls, 0);
    assert.equal(notifications.length, 0);
    assert.equal(odooReminderAlarm.when, start + 10 * 60000);
    local.profiles.me.leaves[0].hours = 4;
    await refreshOdoo(new Date(start + 10 * 60000), true);
    assert.equal(notifications.length, 1);
    local.profiles.me.leaves = [];
    await refreshOdoo(new Date(start + 20 * 60000), true);
    assert.equal(notifications.length, 2);
  } finally {globalThis.fetch = originalFetch;}
});

test('muting silences only unreachable Odoo for that day and keeps automation running', async () => {
  const originalFetch = globalThis.fetch, originalDate = globalThis.Date;
  let clock, mode = 'offline', writes = 0;
  globalThis.Date = class extends originalDate {
    constructor(...args) {super(...(args.length ? args : [clock]));}
    static now() {return clock;}
  };
  globalThis.fetch = async (url) => {
    if (mode === 'offline') throw new Error('Offline');
    if (mode === 'expired') return {ok: true, json: async () => ({error: {code: 100}})};
    if (url.endsWith('/systray_check_in_out')) {writes++; mode = 'offline'; throw new Error('Response lost');}
    return {ok: true, json: async () => ({result: {id: 7, attendance_state: 'checked_out', last_check_in: false}})};
  };
  const drain = () => new Promise(resolve => setImmediate(resolve));
  try {
    local = {odooAutomationUnlocked: true,
      odooConfig: {...validateOdooConfig({url: ODOO_URL, reminders: true, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42}};
    const check = async (day, slot, minutes = 0) => {
      clock = attendanceDeadlines(local.odooConfig, day)[slot] + minutes * 60000;
      await refreshOdoo(new Date(), true);
    };
    await check('2026-10-08', 0);
    assert.equal(notifications[0].buttons.length, 1);
    events.notificationButton('odoo-failed:2026-10-07:0:0', 0);
    await drain();
    assert.equal(local.odooMutedDay, undefined);
    events.notificationButton(notifications[0].id, 0);
    await drain();
    assert.equal(local.odooMutedDay, '2026-10-08');
    await check('2026-10-08', 0, 10);
    assert.equal(notifications.length, 1);

    mode = 'expired';
    await check('2026-10-08', 0, 20);
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].buttons, undefined);

    // Back at the office: automation runs, and an attempt with a lost response still warns.
    mode = 'online';
    await check('2026-10-08', 2);
    assert.equal(writes, 1);
    assert.equal(notifications.length, 3);
    assert.equal(notifications[2].buttons, undefined);

    mode = 'offline';
    await check('2026-10-09', 0);
    assert.equal(notifications.length, 4);
  } finally {globalThis.fetch = originalFetch; globalThis.Date = originalDate;}
});

test('disconnecting, saving, locking or restoring Odoo settings removes its warnings only', async () => {
  const originalFetch = globalThis.fetch, {clear, getAll} = chrome.notifications;
  let active;
  chrome.notifications.getAll = async () => ({...active});
  chrome.notifications.clear = async (id) => {delete active[id];};
  globalThis.fetch = async () => {throw new Error('Offline');};
  const odooConfig = validateOdooConfig({url: ODOO_URL});
  const leftovers = async (message, reminders = false) => {
    active = {'odoo-failed:2026-10-07:3:3': true, 'odoo-attendance:0:1': true, 'daily-note:me:2026-10-08': true};
    local = {odooConfig: {...odooConfig, reminders}, config: {...config, username: 'me', profile: 'me'}, profiles: {me: {leaves: [], caches: {}}}};
    local.odooMutedDay = '2026-10-08';
    await handleMessage(message);
    return Object.keys(active);
  };
  try {
    const note = ['daily-note:me:2026-10-08'];
    assert.deepEqual(await leftovers({type: 'odoo.disconnect'}), note);
    assert.deepEqual(await leftovers({type: 'odoo.connect', config: {url: ODOO_URL}}), note);
    assert.deepEqual(await leftovers({type: 'odoo.lock'}), note);
    assert.equal((await leftovers({type: 'odoo.lock'}, true)).length, 3);
    assert.deepEqual(await leftovers({type: 'restore', backup: {version: 2, profile: 'me', leaves: [], settings: {...config, odooConfig: null}}}), note);
    assert.equal(local.odooMutedDay, undefined);
    assert.deepEqual(await leftovers({type: 'restore', backup: {version: 2, profile: 'me', leaves: [], settings: {...config, odooConfig: {url: 'https://other.example.com'}}}}), note);
    assert.equal(local.odooMutedDay, undefined);
  } finally {globalThis.fetch = originalFetch; Object.assign(chrome.notifications, {clear, getAll});}
});

test('stored data is served immediately while a slow GitLab sync holds the queue', async () => {
  await connect();
  const originalFetch = globalThis.fetch;
  const ask = (message) => new Promise(resolve => events.message(message, {id: 'test-extension'}, resolve));
  let release;
  const cache = Object.values(Object.values(local.profiles)[0].caches)[0];
  assert.equal((await ask({type: 'snapshot.cached', day})).data.syncing, false);
  cache.attemptedAt = '2026-01-01T00:00:00Z';
  globalThis.fetch = () => new Promise(resolve => {release = () => resolve({ok: true, json: async () => page([log('two', '2026-10-01T01:00:00Z', 7200)])});});
  try {
    let synced = false;
    const slow = ask({type: 'snapshot', day}).then(reply => {synced = true; return reply;});
    const cached = (await ask({type: 'snapshot.cached', day})).data;
    assert.equal(cached.syncing, true);
    assert.equal(cached.day.hours, 1);
    assert.equal((await ask({type: 'settings'})).ok, true);
    assert.equal((await ask({type: 'odoo.settings'})).ok, true);
    assert.equal((await ask({type: 'tasks.snapshot'})).ok, true);
    // A month without stored data is unknown, not zero, and is not fetched here.
    const empty = (await ask({type: 'snapshot.cached', day: '2026-07-01'})).data;
    assert.equal(empty.syncing, true);
    assert.equal(empty.month.hours, null);
    assert.equal(synced, false);
    release();
    assert.equal((await slow).data.day.hours, 2);
    assert.equal((await ask({type: 'snapshot.cached', day})).data.syncing, false);
  } finally {globalThis.fetch = originalFetch;}
});

test('popup reload renders stored data before GitLab responds and ignores results for another day', async () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function reload('), source.indexOf('function renderOdooAutomation('));
  const anchor = {value: day}, rendered = [], sent = [];
  let finish, fail, syncing = true;
  const reload = new Function('$', 'send', 'rendered', `
    let snapshot = null;
    const render = data => {snapshot = data; rendered.push(data);};
    ${code}
    return reload;
  `)(() => anchor, message => {
    sent.push(message.type);
    return message.type === 'snapshot.cached' ? Promise.resolve({from: 'cache', syncing})
      : new Promise((resolve, reject) => {finish = resolve; fail = reject;});
  }, rendered);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  let pending = reload();
  await settle();
  assert.deepEqual(rendered, [{from: 'cache', syncing: true}]);
  finish({from: 'gitlab'});
  await pending;
  assert.equal(rendered.at(-1).from, 'gitlab');

  pending = reload();
  await settle();
  fail(new Error('Offline'));
  await assert.rejects(pending, /Offline/);
  assert.deepEqual(rendered.at(-1), {from: 'cache', syncing: false, error: 'Offline'});

  let released = false;
  pending = reload(false, {background: true}).then(() => {released = true;});
  await settle();
  assert.equal(released, true);
  anchor.value = '2026-10-02';
  const count = rendered.length;
  finish({from: 'gitlab'});
  await settle();
  assert.equal(rendered.length, count);

  syncing = false; sent.length = 0;
  await reload();
  assert.deepEqual(sent, ['snapshot.cached']);
});

test('automatic Odoo attendance is opt-in, binds the employee and performs each scheduled action once', async () => {
  const originalFetch = globalThis.fetch;
  const at = (time, day = '2026-10-08') => new Date(`${day}T${time}:00+07:00`);
  let clock = at('08:30');
  let result = {id: 7, attendance_state: 'checked_out', last_check_in: false};
  let writes = 0;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/systray_check_in_out')) {
      writes++;
      assert.equal(options.credentials, 'include');
      assert.deepEqual(JSON.parse(options.body).params, {});
      assert.equal(local.odooAutoAttempts.day, today(clock));
      assert.equal(local.odooAutoAttempts.keys.length, writes);
      if (result.attendance_state === 'checked_out') {
        result = {...result, attendance_state: 'checked_in', last_check_in: clock.toISOString().slice(0, 19).replace('T', ' ')};
      } else result = {...result, attendance_state: 'checked_out'};
    } else assert.ok(url.endsWith('/attendance_user_data'));
    return {ok: true, json: async () => ({result})};
  };
  try {
    assert.equal(validateOdooConfig({url: ODOO_URL}).autoAttendance, false);
    local.odooAutomationUnlocked = true;
    await handleMessage({type: 'odoo.connect', config: {url: ODOO_URL, autoAttendance: true, reminders: false}});
    assert.equal(local.odooConfig.autoEmployeeId, 7);
    assert.ok(Number.isInteger(local.odooConfig.autoJitterSeed));
    assert.equal(writes, 0);
    const deadlines = attendanceDeadlines(local.odooConfig, '2026-10-08');
    await refreshOdoo(new Date(deadlines[0] - 1000), true);
    await refreshOdoo(new Date(deadlines[0]));
    assert.equal(writes, 0);
    for (const [instant, expected, state] of [
      [deadlines[0], 1, 'checked_in'], [deadlines[0] + 10 * 60000, 1, 'checked_in'],
      [deadlines[1], 2, 'checked_out'], [deadlines[1] + 20 * 60000, 2, 'checked_out'],
      [deadlines[2], 3, 'checked_in'], [deadlines[3], 4, 'checked_out'],
    ]) {
      clock = new Date(instant);
      const updated = await refreshOdoo(clock, true);
      assert.equal(writes, expected);
      assert.equal(updated.data.state, state);
      assert.equal(updated.data.autoError, undefined);
    }
    clock = at('08:30', '2026-10-10');
    await refreshOdoo(clock, true);
    assert.equal(writes, 4);
    assert.equal(notifications.length, 0);
  } finally {globalThis.fetch = originalFetch;}
});

test('only reminder alarms check and automate attendance inside the thirty-minute window', async () => {
  const originalDate = globalThis.Date, originalFetch = globalThis.fetch;
  let clock = originalDate.parse('2026-10-08T08:30:00+07:00'), reads = 0, writes = 0;
  globalThis.Date = class extends originalDate {
    constructor(...args) {super(...(args.length ? args : [clock]));}
    static now() {return clock;}
  };
  let result = {id: 7, attendance_state: 'checked_out', last_check_in: false};
  globalThis.fetch = async (url) => {
    if (url.endsWith('/systray_check_in_out')) {
      writes++;
      result = {id: 7, attendance_state: 'checked_in', last_check_in: new originalDate(clock).toISOString().slice(0, 19).replace('T', ' ')};
    } else reads++;
    return {ok: true, json: async () => ({result})};
  };
  const drain = () => new Promise(resolve => setImmediate(resolve));
  try {
    local.odooAutomationUnlocked = true;
    local.odooConfig = {...validateOdooConfig({url: ODOO_URL, reminders: true, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42};
    const deadlines = attendanceDeadlines(local.odooConfig, '2026-10-08');
    clock = deadlines[0];
    events.startup();
    await drain();
    events.alarm({name: 'odoo-attendance'});
    await drain();
    await handleMessage({type: 'odoo.refresh'});
    assert.equal(reads, 3);
    assert.equal(writes, 0);
    assert.equal(notifications.length, 0);
    events.alarm({name: 'odoo-reminder'});
    await drain();
    assert.equal(reads, 4);
    assert.equal(writes, 1);
    assert.equal(notifications.length, 0);
    assert.equal(odooReminderAlarm.when, deadlines[1]);
    // Delayed reminder alarms must not read attendance after the cutoff.
    for (const start of deadlines) {
      clock = start + 31 * 60000;
      events.alarm({name: 'odoo-reminder'});
      await drain();
    }
    assert.equal(reads, 4);
    assert.equal(writes, 1);
    assert.equal(notifications.length, 0);
    events.alarm({name: 'odoo-attendance'});
    await drain();
    assert.equal(reads, 5);
    assert.equal(writes, 1);
  } finally {globalThis.Date = originalDate; globalThis.fetch = originalFetch;}
});

test('automatic attendance skips unknown states, changed employees and an open previous shift', async () => {
  const originalFetch = globalThis.fetch;
  const at = (time) => new Date(`2026-10-08T${time}:00+07:00`);
  let result = {id: 8, attendance_state: 'checked_out', last_check_in: false};
  let writes = 0, fail = false;
  globalThis.fetch = async (url) => {
    if (fail) throw new Error('Offline');
    if (url.endsWith('/systray_check_in_out')) writes++;
    return {ok: true, json: async () => ({result})};
  };
  try {
    local.odooAutomationUnlocked = true;
    local.odooConfig = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42};
    const deadlines = attendanceDeadlines(local.odooConfig, '2026-10-08');
    assert.equal((await refreshOdoo(new Date(deadlines[0]), true)).data.autoError, 'account_changed');
    assert.equal(writes, 0);
    result = {id: 7, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:00:00'};
    assert.equal((await refreshOdoo(new Date(deadlines[2]), true)).data.autoError, 'previous_shift_open');
    assert.equal(writes, 0);
    fail = true;
    assert.equal((await refreshOdoo(new Date(deadlines[3]), true)).data.state, 'unknown');
    assert.equal(writes, 0);
    await assert.rejects(handleMessage({type: 'odoo.connect', config: {url: ODOO_URL, autoAttendance: true}}));
    assert.equal(local.odooConfig.autoEmployeeId, 7);
  } finally {globalThis.fetch = originalFetch;}
});

test('an ambiguous automatic attendance response never repeats the toggle, even after restart', async () => {
  const originalFetch = globalThis.fetch;
  const at = (time) => new Date(`2026-10-08T${time}:00+07:00`);
  let result = {id: 7, attendance_state: 'checked_out', last_check_in: false};
  let writes = 0, apply = false, appliedAt = '2026-10-08 06:30:00';
  globalThis.fetch = async (url) => {
    if (url.endsWith('/systray_check_in_out')) {
      writes++;
      if (apply) result = {...result, attendance_state: 'checked_in', last_check_in: appliedAt};
      throw new Error('Response lost');
    }
    return {ok: true, json: async () => ({result})};
  };
  try {
    local.odooAutomationUnlocked = true;
    local.odooConfig = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42};
    const deadlines = attendanceDeadlines(local.odooConfig, '2026-10-08');
    assert.equal((await refreshOdoo(new Date(deadlines[0]), true)).data.autoError, 'auto_unconfirmed');
    const persisted = structuredClone(local);
    local = persisted;
    assert.equal((await refreshOdoo(new Date(deadlines[0] + 10 * 60000), true)).data.autoError, 'auto_unconfirmed');
    assert.equal(writes, 1);
    apply = true;
    appliedAt = new Date(deadlines[2]).toISOString().slice(0, 19).replace('T', ' ');
    const afternoon = await refreshOdoo(new Date(deadlines[2]), true);
    assert.equal(afternoon.data.state, 'checked_in');
    assert.equal(afternoon.data.autoError, undefined);
    await refreshOdoo(new Date(deadlines[2] + 10 * 60000), true);
    assert.equal(writes, 2);
    assert.equal(local.odooAutoAttempts.keys.length, 2);
  } finally {globalThis.fetch = originalFetch;}
});

test('automatic attendance does not write when status reads or attempt storage outlast the window', async () => {
  const originalFetch = globalThis.fetch, originalNow = Date.now, originalSet = chrome.storage.local.set;
  let elapsed = 0, writes = 0;
  Date.now = () => elapsed;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/systray_check_in_out')) writes++;
    elapsed += 20000;
    return {ok: true, json: async () => ({result: {id: 7, attendance_state: 'checked_out', last_check_in: false}})};
  };
  try {
    local.odooAutomationUnlocked = true;
    local.odooConfig = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true}), autoEmployeeId: 7, autoJitterSeed: 42};
    const start = attendanceDeadlines(local.odooConfig, '2026-10-08')[0];
    await refreshOdoo(new Date(start + 30 * 60000 + 50000), true);
    assert.equal(writes, 0);
    elapsed = 0;
    chrome.storage.local.set = async (data) => {
      if (data.odooAutoAttempts) elapsed += 20000;
      await originalSet(data);
    };
    await refreshOdoo(new Date(start + 30 * 60000 + 30000), true);
    assert.equal(writes, 0);
    assert.equal(local.odooAutoAttempts.keys.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    chrome.storage.local.set = originalSet;
  }
});

test('automatic attendance jitters deadlines within ±5 minutes and still catches up at 08:45', () => {
  const auto = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true}), autoJitterSeed: 12345};
  const manual = validateOdooConfig({url: ODOO_URL, reminders: true, autoAttendance: false});
  const offsets = new Set();
  for (const day of ['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09']) {
    for (let slot = 0; slot < 4; slot++) {
      assert.equal(attendanceOffsetMs(manual, day, slot), 0);
      const offset = attendanceOffsetMs(auto, day, slot);
      assert.ok(offset >= -AUTO_JITTER_MINUTES * 60000 && offset <= AUTO_JITTER_MINUTES * 60000);
      assert.equal(offset, attendanceOffsetMs(auto, day, slot));
      offsets.add(offset);
    }
    // 08:45 is always inside the 31-minute window regardless of ±5m jitter around 08:30.
    assert.equal(attendanceWindow(auto, new Date(`${day}T08:45:00+07:00`)), 0);
  }
  assert.ok(offsets.size > 1);
});

test('Odoo hours display as hours and minutes, including rounding across hour boundaries', () => {
  assert.equal(formatHoursMinutes(4.75), '4h 45m');
  assert.equal(formatHoursMinutes(0), '0h 00m');
  assert.equal(formatHoursMinutes(1.999), '2h 00m');
  assert.equal(formatHoursMinutes(0.5), '0h 30m');
  for (const value of [undefined, null, '4.75', NaN, Infinity, -1]) assert.equal(formatHoursMinutes(value), '—');
});

test('message router rejects other extensions and returns errors intentionally', async () => {
  assert.equal(events.message({type: 'settings'}, {id: 'other'}, () => {}), false);
  const result = await new Promise((resolve) => {
    assert.equal(events.message({type: 'unknown'}, {id: 'test-extension'}, resolve), true);
  });
  assert.equal(result.ok, false);
});

test('date formatters and parsers convert correctly between ISO and MM/DD/YYYY', () => {
  assert.equal(formatMonthDayYear('2026-10-01'), '10/01/2026');
  assert.equal(formatMonthDayYear(new Date(Date.UTC(2026, 9, 5))), '10/05/2026');
  assert.equal(formatMonthDayYear(''), '');
  assert.equal(formatMonthDayYear(null), '');

  const parsed = parseMonthDayYear('10/01/2026');
  assert.equal(parsed.getUTCFullYear(), 2026);
  assert.equal(parsed.getUTCMonth(), 9);
  assert.equal(parsed.getUTCDate(), 1);
  assert.equal(parseMonthDayYear(''), null);
  assert.equal(parseMonthDayYear('invalid'), null);
});

test('date picker overlay formats ISO dates as DD/MM/YYYY', () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const fnMatch = source.match(/const formatDisplayDate = ([^;]+);/);
  assert.ok(fnMatch);
  const formatDisplayDate = new Function(`return (${fnMatch[1]})`)();
  assert.equal(formatDisplayDate('2026-11-12'), '12/11/2026');
  assert.equal(formatDisplayDate('2026-05-09'), '09/05/2026');
  assert.equal(formatDisplayDate(''), '—');
  assert.equal(formatDisplayDate(null), '—');
});

test('processProjectData groups by project/task/type, sums hours and finds earliest date', () => {
  const sampleLogs = [
    { project: 'Project A', task: '12', type: 'TASK', hours: 2.5, date: '2026-10-05' },
    { project: 'Project A', task: '12', type: 'TASK', hours: 1.5, date: '2026-10-01' },
    { project: 'Project A', task: '15', type: 'MR', hours: 4.0, date: '2026-10-02' },
    { project: 'OFF', task: 'Leave', type: 'OFF', hours: 8, date: '2026-10-03' },
  ];
  const grouped = processProjectData(sampleLogs);
  assert.equal(grouped.length, 2);
  const task12 = grouped.find((g) => g.Task === '12');
  assert.equal(task12.Spent, 4);
  assert.equal(task12.Start_date, '10/01/2026');

  const leaves = [{ day: '2026-10-03', hours: 8, reason: 'Vacation' }];
  const off = processOffData(leaves);
  assert.equal(off.length, 1);
  assert.equal(off[0].Task, 'Vacation');
  assert.equal(off[0].Start_date, '10/03/2026');
  assert.equal(off[0].Spent, 8);
});

test('pure JS Excel report preserves task formulas and links, with leave only in the scoring explanation', async () => {
  const templatePath = path.resolve('assets/templates/work_report.xlsx');
  const templateBuffer = fs.readFileSync(templatePath);

  const reportData = {
    month: 10,
    year: 2026,
    projectBlocks: [
      {
        project: 'Project A',
        tasks: [
          {
            Url: 'https://gitlab.example.com/group/a/-/work_items/12',
            'Start date': '10/01/2026',
            'Due date': '10/10/2026',
            'Closed date': '10/05/2026',
            Estimate: '4.50',
            Spent: 4.0,
            'Reopen count': 0,
            'Task Type': 'Kế hoạch',
            Progress: 'Đúng hạn',
          },
          {
            Url: 'https://gitlab.example.com/group/a/-/merge_requests/15',
            'Start date': '10/02/2026',
            'Due date': '10/02/2026',
            'Closed date': '10/02/2026',
            Estimate: '2.00',
            Spent: 2.0,
            'Reopen count': 0,
            'Task Type': 'Phát sinh',
            Progress: 'Đúng hạn',
          },
        ],
      },
    ],
    offEntries: [
      {
        Task: 'Nghỉ phép',
        Start_date: '10/03/2026',
        Spent: 8.0,
      },
    ],
  };

  const buffer = await generateExcelWorkbook(templateBuffer, reportData, ExcelJS);
  assert.ok(buffer && buffer.byteLength > 0);

  // Read back generated workbook with ExcelJS to verify formulas & cells
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  assert.deepEqual(wb.worksheets.map((sheet) => sheet.name), ['Báo cáo công việc', 'Chấm điểm KPI']);
  const kpi = wb.getWorksheet('Chấm điểm KPI');
  for (const [row, metric] of [[15, 26], [20, 24], [25, 25], [30, 27], [35, 33], [40, 29], [45, 31]]) {
    assert.equal(kpi.getCell(`F${row}`).value.formula, `IF('Báo cáo công việc'!M5=0,"",'Báo cáo công việc'!M${metric}${row === 35 ? '' : '/100'})`);
    assert.ok(kpi.getCell(`G${row}`).value.formula.startsWith(`IF(F${row}="","",IF(`));
  }
  assert.ok(kpi.getCell('G35').value.formula.includes('F35>=80,3'));
  assert.ok(kpi.getCell('G50').value.formula.includes('E45*G45)/10'));
  assert.equal(kpi.getCell('A53').value, '1. Nghỉ phép 8h (03/10)');
  for (const address of ['A55', 'A57']) assert.equal(kpi.getCell(address).value, null);
  const sheet = wb.getWorksheet('Báo cáo công việc');
  assert.ok(sheet);

  assert.equal(sheet.getCell('B2').value, 'Tháng 01/10/2026 - 31/10/2026');
  assert.equal(sheet.getCell('M5').value?.formula, 'M6+M7');
  assert.equal(sheet.getCell('M6').value?.formula, 'COUNTIF(I6:I8,"Kế hoạch")');
  assert.equal(sheet.getCell('M7').value?.formula, 'COUNTIF(I6:I8,"Phát sinh")');
  assert.equal(sheet.getCell('M9').value?.formula, 'SUM(F6:F8)');
  assert.equal(sheet.getCell('M10').value?.formula, 'SUM(G6:G8)');
  assert.equal(sheet.getCell('M11').value?.formula, 'M10-M12');
  assert.equal(sheet.getCell('M12').value?.formula, 'SUMIF(I6:I8,"Phát sinh",G6:G8)');
  for (const row of [...Array.from({length: 17}, (_, i) => i + 4), ...Array.from({length: 14}, (_, i) => i + 23)]) assert.ok(sheet.getCell(`L${row}`).value, `Blank summary row ${row}`);
  assert.equal(sheet.getCell('L23').value, 'Tỉ lệ (%)');
  assert.equal(sheet.getCell('M30').value.formula, 'IFERROR(M19/M5*100,0)');
  assert.equal(sheet.getCell('M33').value.formula, 'IFERROR(M10/M8*100,0)');
  for (const row of [21, 22, 37, 38, 39]) {
    assert.equal(sheet.getCell(`L${row}`).value, null);
    assert.equal(sheet.getCell(`M${row}`).value, null);
  }

  // Formula wrap IFERROR verification
  for (const r of [24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36]) {
    const f = sheet.getCell(`M${r}`).value?.formula;
    assert.ok(f && f.startsWith('IFERROR(') && f.endsWith(',0)'), `Row ${r} formula: ${f}`);
  }

  // Hyperlink and task row verification
  const linkCell = sheet.getCell('B6');
  assert.equal(linkCell.value?.hyperlink, 'https://gitlab.example.com/group/a/-/work_items/12');
  assert.equal(sheet.getCell('F6').value, 4.5);
  assert.equal(sheet.getCell('G6').value, 4.0);

  const workLabels = sheet.getColumn(2).values;
  assert.equal(workLabels.includes('OFF'), false);
  assert.equal(workLabels.includes('Nghỉ phép'), false);
});

test('Excel explanation groups leave by reason with hours and dates, and stays blank without leave', async () => {
  const template = fs.readFileSync(new URL('../assets/templates/work_report.xlsx', import.meta.url));
  const offEntries = processOffData([
    {day: '2026-09-03', hours: 8, reason: 'Nghỉ lễ'},
    {day: '2026-09-02', hours: 8, reason: 'Nghỉ lễ'},
    {day: '2026-09-07', hours: 4, reason: 'Nghỉ phép'},
    {day: '2026-09-08', hours: 0.5, reason: 'Khám sức khỏe'},
  ]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await generateExcelWorkbook(template, {month: 9, year: 2026, offEntries}, ExcelJS));
  const scoring = workbook.getWorksheet('Chấm điểm KPI');
  assert.equal(scoring.getCell('A53').value, '1. Nghỉ lễ 16h (02/09, 03/09)\n2. Nghỉ phép 4h (07/09)\n3. Khám sức khỏe 0.5h (08/09)');
  assert.equal(scoring.getCell('A53').alignment.wrapText, true);
  assert.ok(scoring.getRow(53).height > 48);
  for (const address of ['A55', 'A57']) assert.equal(scoring.getCell(address).value, null);
  const empty = new ExcelJS.Workbook();
  await empty.xlsx.load(await generateExcelWorkbook(template, {month: 10, year: 2026}, ExcelJS));
  assert.equal(empty.getWorksheet('Chấm điểm KPI').getCell('A53').value, null);
});

test('formatExcelFilename replaces MM and YYYY and guarantees .xlsx extension', () => {
  assert.equal(formatExcelFilename('Report - KPI (MM/YYYY)', 10, 2026), 'Report - KPI (10_2026).xlsx');
  assert.equal(formatExcelFilename('report_MM_YYYY.xlsx', 10, 2026), 'report_10_2026.xlsx');
  assert.equal(formatExcelFilename('Bao_cao_KPI_MM_YYYY', 2, 2024), 'Bao_cao_KPI_02_2024.xlsx');
  assert.equal(formatExcelFilename('kpi_YYYY_MM.xlsx', 1, 2025), 'kpi_2025_01.xlsx');
  assert.equal(formatExcelFilename('', 5, 2026), 'report_05_2026.xlsx');
  assert.equal(formatExcelFilename(null, 5, 2026), 'report_05_2026.xlsx');
});

test('handleMessage export_excel_data integrates background enrichment and returns structured data with custom filename pattern', async () => {
  await connect();
  local.config.excelPattern = 'Bao_cao_KPI_MM_YYYY';
  replyPages.push(page([log('one', '2026-10-01T01:00:00Z', 3600)]));
  const data = await handleMessage({type: 'export_excel_data', day});
  assert.equal(data.month, 10);
  assert.equal(data.year, 2026);
  assert.equal(data.filename, 'Bao_cao_KPI_10_2026.xlsx');
  assert.equal(data.projectBlocks.length, 1);
  assert.equal(data.projectBlocks[0].project, 'Project A');
  assert.equal(data.projectBlocks[0].tasks.length, 1);
  assert.equal(data.projectBlocks[0].tasks[0].Estimate, '4.50');
  assert.equal(data.projectBlocks[0].tasks[0].Task, '12');
  assert.equal(data.projectBlocks[0].tasks[0].Title, 'Work item');
  assert.equal(data.projectBlocks[0].tasks[0].Type, 'TASK');
  assert.equal(data.projectBlocks[0].tasks[0]['Due date'], '10/10/2026');
});


test('missing hours syncs all pages after final checkout, counts manual work and leave, and notifies once', async () => {
  await connect();
  const profile = local.config.profile;
  local.odooConfig = validateOdooConfig({url: ODOO_URL, times: ['08:00', '12:00', '13:00', '17:30']});
  local.profiles[profile].manualEntries = [{id: 'manual', day, title: 'Meeting', hours: 1}];
  local.profiles[profile].leaves = [{id: 'leave', day, reason: 'Leave', hours: 0.5}];
  const before = fetches.length;
  await remindMissingHours(new Date(`${day}T17:29:59+07:00`));
  assert.equal(fetches.length, before);
  assert.equal(hoursAlarm.when, Date.parse(`${day}T17:30:00+07:00`));
  replyPages.push(page([log('today-1', `${day}T09:00:00+07:00`, 4 * 3600)], true, 'next'),
    page([log('today-2', `${day}T14:00:00+07:00`, 2 * 3600), log('yesterday', '2026-09-30T09:00:00+07:00', 8 * 3600)]));
  await remindMissingHours(new Date(`${day}T17:30:00+07:00`));
  assert.equal(fetches.length, before + 2);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].message.includes('7h 30m / 8h'));
  assert.ok(notifications[0].message.includes('0h 30m'));
  assert.equal(local.profiles[profile].lastHoursCheck, day);
  assert.equal(Object.values(local.profiles[profile].caches)[0].logs.length, 3);
  assert.equal(hoursAlarm.when, Date.parse('2026-10-02T17:30:00+07:00'));
  await remindMissingHours(new Date(`${day}T22:00:00+07:00`));
  assert.equal(fetches.length, before + 2);
  assert.equal(notifications.length, 1);
  events.notificationClick(notifications[0].id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedTabs[0].url, `chrome-extension://test-extension/src/popup.html?note=${day}`);
  local.config.profile = 'another-account';
  events.notificationClick(notifications[0].id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedTabs.length, 1);
});

test('missing hours ignores stale or failed syncs and retries after token or notification permission returns', async () => {
  await connect();
  local.odooConfig = validateOdooConfig({url: ODOO_URL});
  const profile = local.config.profile, now = new Date(`${day}T19:00:00+07:00`);
  session = {};
  await remindMissingHours(now);
  assert.equal(notifications.length, 0);
  assert.equal(local.profiles[profile].lastHoursCheck, undefined);
  session.token = 'test-token';
  replyPages.push(page([log('partial', `${day}T09:00:00+07:00`, 8 * 3600)], true, 'next'), new Error('Offline'));
  await remindMissingHours(now);
  assert.equal(notifications.length, 0);
  assert.equal(local.profiles[profile].lastHoursCheck, undefined);
  const before = fetches.length, permission = chrome.notifications.getPermissionLevel;
  chrome.notifications.getPermissionLevel = async () => 'denied';
  replyPages.push(page([log('fresh', `${day}T09:00:00+07:00`, 2 * 3600)]));
  try {await remindMissingHours(now);} finally {chrome.notifications.getPermissionLevel = permission;}
  assert.equal(fetches.length, before + 1);
  assert.equal(Object.values(local.profiles[profile].caches)[0].logs[0].id, 'fresh');
  assert.equal(local.profiles[profile].lastHoursCheck, undefined);
  local.config.language = 'en';
  replyPages.push(page([]));
  await remindMissingHours(now);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].title.startsWith('Missing work hours'));
  assert.ok(notifications[0].message.includes('0h 00m / 8h'));
});

test('missing hours skips weekends, schedules local checkout across DST, and stops on disconnect', async () => {
  await connect();
  local.odooConfig = validateOdooConfig({url: ODOO_URL});
  const previous = process.env.TZ, before = fetches.length;
  try {
    process.env.TZ = 'America/New_York';
    await remindMissingHours(new Date('2026-10-30T17:00:00-04:00'));
    assert.equal(hoursAlarm.when, Date.parse('2026-10-30T18:00:00-04:00'));
    await remindMissingHours(new Date('2026-10-31T19:00:00-04:00'));
    assert.equal(hoursAlarm.when, Date.parse('2026-11-02T18:00:00-05:00'));
    assert.equal(fetches.length, before);
  } finally {process.env.TZ = previous;}
  await handleMessage({type: 'odoo.disconnect'});
  assert.equal(hoursAlarm, undefined);
  await remindMissingHours(new Date(`${day}T19:00:00+07:00`));
  assert.equal(fetches.length, before);
  local.odooConfig = validateOdooConfig({url: ODOO_URL});
  await remindMissingHours(new Date(`${day}T17:00:00+07:00`));
  assert.ok(hoursAlarm);
  await handleMessage({type: 'disconnect'});
  assert.equal(hoursAlarm, undefined);
});

test('missing hours reuses the periodic sync, accepts enough hours, and catches up through the dedicated alarm', async () => {
  await connect();
  local.odooConfig = validateOdooConfig({url: ODOO_URL});
  const profile = local.config.profile, RealDate = Date;
  let instant = new RealDate(`${day}T19:00:00+07:00`).getTime();
  globalThis.Date = class extends RealDate {
    constructor(...args) {super(...(args.length ? args : [instant]));}
    static now() {return instant;}
  };
  try {
    local.profiles[profile].manualEntries = [{id: 'manual', day, title: 'Meeting', hours: 1}];
    local.profiles[profile].leaves = [{id: 'leave', day, reason: 'Leave', hours: 1}];
    replyPages.push(page([log('enough', `${day}T09:00:00+07:00`, 6 * 3600)]));
    const before = fetches.length;
    events.alarm({name: 'gitlab-sync'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetches.length, before + 1);
    assert.equal(notifications.length, 0);
    assert.equal(local.profiles[profile].lastHoursCheck, day);
    instant = new RealDate('2026-10-02T21:00:00+07:00').getTime();
    replyPages.push(page([]));
    events.alarm({name: 'daily-hours'});
    events.alarm({name: 'daily-hours'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetches.length, before + 2);
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].id.endsWith(':2026-10-02'));
    assert.equal(hoursAlarm.when, RealDate.parse('2026-10-05T18:00:00+07:00'));
  } finally {globalThis.Date = RealDate;}
});

test('automatic evening checkout also syncs missing hours when its separate alarm is missing', async () => {
  await connect();
  local.odooAutomationUnlocked = true;
  local.odooConfig = {...validateOdooConfig({url: ODOO_URL, autoAttendance: true, reminders: false}), autoEmployeeId: 7, autoJitterSeed: 42};
  const RealDate = Date, originalFetch = globalThis.fetch;
  const instant = attendanceDeadlines(local.odooConfig, day)[3];
  let writes = 0, checkedOut = false;
  globalThis.Date = class extends RealDate {
    constructor(...args) {super(...(args.length ? args : [instant]));}
    static now() {return instant;}
  };
  globalThis.fetch = async (url, options) => {
    if (!url.startsWith(ODOO_URL)) return originalFetch(url, options);
    if (url.endsWith('/systray_check_in_out')) {writes++; checkedOut = true;}
    return {ok: true, json: async () => ({result: {
      id: 7, attendance_state: checkedOut ? 'checked_out' : 'checked_in',
      last_check_in: '2026-10-01 06:30:00',
      last_check_out: checkedOut ? '2026-10-01 11:00:00' : false,
    }})};
  };
  const drain = () => new Promise(resolve => events.message({type: 'queue.drain'}, {id: 'test-extension'}, resolve));
  try {
    hoursAlarm = undefined;
    replyPages.push(page([log('checkout', `${day}T09:00:00+07:00`, 3 * 3600)]));
    const before = fetches.length;
    events.alarm({name: 'odoo-reminder'});
    await drain();
    assert.equal(writes, 1);
    assert.equal(local.odooData.state, 'checked_out');
    assert.equal(fetches.length, before + 1);
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].id.startsWith('daily-hours:'));
    assert.ok(notifications[0].message.includes('3h 00m / 8h'));
    assert.equal(local.profiles[local.config.profile].lastHoursCheck, day);
    assert.equal(hoursAlarm.when, RealDate.parse('2026-10-02T18:00:00+07:00'));
    events.alarm({name: 'daily-hours'});
    events.alarm({name: 'odoo-reminder'});
    await drain();
    assert.equal(writes, 1);
    assert.equal(fetches.length, before + 1);
    assert.equal(notifications.length, 1);
  } finally {globalThis.Date = RealDate; globalThis.fetch = originalFetch;}
});

test('a fresh service worker restores the checkout alarm and syncs when it fires', async () => {
  await connect();
  local.odooConfig = validateOdooConfig({url: ODOO_URL});
  const RealDate = Date, originalFetch = globalThis.fetch, listeners = {...events};
  let instant = new RealDate(`${day}T17:59:00+07:00`).getTime();
  globalThis.Date = class extends RealDate {
    constructor(...args) {super(...(args.length ? args : [instant]));}
    static now() {return instant;}
  };
  // Attendance availability must not affect the separate GitLab checkout check.
  globalThis.fetch = (url, options) => url.startsWith(ODOO_URL)
    ? Promise.reject(new Error('Odoo offline')) : originalFetch(url, options);
  const drain = () => new Promise(resolve => events.message({type: 'queue.drain'}, {id: 'test-extension'}, resolve));
  try {
    hoursAlarm = undefined;
    await import('../src/background.js?checkout-cold-start');
    await drain();
    assert.equal(hoursAlarm.when, RealDate.parse(`${day}T18:00:00+07:00`));
    const before = fetches.length;
    instant = hoursAlarm.when;
    replyPages.push(page([log('checkout', `${day}T09:00:00+07:00`, 2 * 3600)]));
    events.alarm({name: 'daily-hours'});
    await drain();
    assert.equal(fetches.length, before + 1);
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].message.includes('2h 00m / 8h'));
    assert.equal(local.profiles[local.config.profile].lastHoursCheck, day);
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = originalFetch;
    Object.assign(events, listeners);
  }
});

test('daily note reminders respect Vietnam time, catch up once, and open the correct note', async () => {
  await connect();
  const profile = local.config.profile;
  local.profiles[profile].notes = {'2026-10-01': 'Review the release\nCall the team', '2026-10-02': 'Next day'};
  await remindDailyNote(new Date('2026-10-01T02:59:00Z'));
  assert.equal(notifications.length, 0);
  assert.equal(noteAlarm.when, Date.parse('2026-10-01T03:00:00Z'));
  await remindDailyNote(new Date('2026-10-01T03:00:00Z'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].message, 'Review the release\nCall the team');
  assert.equal(local.profiles[profile].lastNoteReminder, '2026-10-01');
  assert.equal(noteAlarm.when, Date.parse('2026-10-02T03:00:00Z'));
  await remindDailyNote(new Date('2026-10-01T06:00:00Z'));
  assert.equal(notifications.length, 1);
  events.notificationClick(notifications[0].id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openedTabs[0].url, 'chrome-extension://test-extension/src/popup.html?note=2026-10-01');
  local.config.reminderTime = '08:30';
  await remindDailyNote(new Date('2026-10-02T01:29:00Z'));
  assert.equal(notifications.length, 1);
  assert.equal(noteAlarm.when, Date.parse('2026-10-02T01:30:00Z'));
  // Resuming hours late catches up for today only.
  await remindDailyNote(new Date('2026-10-02T08:00:00Z'));
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].message, 'Next day');
  await remindDailyNote(new Date('2026-10-03T08:00:00Z'));
  assert.equal(notifications.length, 2);
});

test('reminders handle disabled settings, blocked notifications, account changes and disconnect', async () => {
  await connect();
  const profile = local.config.profile;
  local.profiles[profile].notes = {[day]: 'Reminder'};
  const due = new Date('2026-10-01T03:00:00Z');
  local.config.reminderEnabled = false;
  await remindDailyNote(due);
  assert.equal(noteAlarm, undefined);
  assert.equal(notifications.length, 0);
  local.config.reminderEnabled = true;
  const permission = chrome.notifications.getPermissionLevel;
  chrome.notifications.getPermissionLevel = async () => 'denied';
  try {
    await remindDailyNote(due);
    assert.equal(local.profiles[profile].lastNoteReminder, undefined);
  } finally {chrome.notifications.getPermissionLevel = permission;}
  session = {}; // Local notes still work when the session token has expired.
  await remindDailyNote(due);
  assert.equal(notifications.length, 1);
  local.config.profile = 'https://gitlab.example.com|other';
  local.profiles[local.config.profile] = {notes: {[day]: 'Other account'}, leaves: [], caches: {}};
  events.notificationClick(notifications[0].id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openedTabs.length, 0);
  await remindDailyNote(due);
  assert.equal(notifications.at(-1).message, 'Other account');
  await handleMessage({type: 'disconnect'});
  await remindDailyNote(due);
  assert.equal(noteAlarm, undefined);
  assert.equal(notifications.length, 2);
});

test('reminder settings default to 10:00 and reject invalid times', () => {
  assert.equal(validateConfig(config).reminderTime, '10:00');
  assert.equal(validateConfig(config).reminderEnabled, true);
  for (const time of ['24:00', '10:60', '9:00', '', 1000]) {
    assert.throws(() => validateConfig({...config, reminderTime: time}));
  }
  assert.equal(validateConfig({...config, reminderTime: '08:15', reminderEnabled: false}).reminderEnabled, false);
});


test('startup restores missing reminder alarms and alarm events deliver only once', async () => {
  await connect();
  const profile = local.config.profile;
  local.config.reminderTime = '00:00';
  local.profiles[profile].notes = {[today()]: '   '};
  events.alarm({name: 'daily-note'});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notifications.length, 0);
  local.profiles[profile].notes[today()] = 'Catch up after restart';
  noteAlarm = undefined;
  events.startup();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(noteAlarm.when > Date.now());
  assert.equal(notifications.length, 1);
  events.alarm({name: 'daily-note'});
  events.startup();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notifications.length, 1);
  local.config.reminderTime = '08:45';
  const settings = await handleMessage({type: 'settings'});
  assert.equal(settings.config.reminderTime, '08:45');
  assert.equal(settings.config.reminderEnabled, true);
});

test('due task reminders share the daily note schedule, ignore overdue tasks, notify once and open Tasks', async () => {
  await connect();
  const taskNode = (iid, title, dueDate) => ({
    id: `gid://gitlab/WorkItem/${iid}`, iid: String(iid), title, type: 'TASK', state: 'opened', dueDate,
    timeEstimate: 3600, totalTimeSpent: 0, webUrl: `https://gitlab.example.com/group/a/-/work_items/${iid}`,
    reference: `group/a#${iid}`,
  });
  await remindDueTasks(new Date('2026-10-01T02:59:00Z'));
  assert.equal(notifications.length, 0);
  replyPages.push({data: {issues: {nodes: [
    taskNode(1, 'Overdue task', '2026-09-30'),
    taskNode(2, 'Due today A', '2026-10-01'),
    taskNode(3, 'Due today B', '2026-10-01'),
    taskNode(4, 'Due today C', '2026-10-01'),
    taskNode(5, 'Due today D', '2026-10-01'),
    taskNode(6, 'Future task', '2026-10-02'),
  ], pageInfo: {hasNextPage: false, endCursor: null}}}});
  await remindDueTasks(new Date('2026-10-01T03:00:00Z'));
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /\(4\)/);
  assert.match(notifications[0].message, /Due today A/);
  assert.doesNotMatch(notifications[0].message, /Overdue task|Future task/);
  assert.match(notifications[0].message, /1/);
  // Calling again on the same day does not re-notify or re-fetch.
  await remindDueTasks(new Date('2026-10-01T06:00:00Z'));
  assert.equal(notifications.length, 1);
  events.notificationClick(notifications[0].id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openedTabs[0].url, 'chrome-extension://test-extension/src/popup.html?tab=tasks#panel-tasks');
  // Respects reminderEnabled = false.
  local.config.reminderEnabled = false;
  await remindDueTasks(new Date('2026-10-02T03:00:00Z'));
  assert.equal(notifications.length, 1);
});

test('automatic project discovery accepts empty filters and keeps same-name projects distinct', () => {
  assert.equal(projectName('Shared (team-a/app)'), 'Shared');
  assert.equal(projectName('Custom (Mobile)'), 'Custom (Mobile)');
  assert.equal(projectName('Nghiên cứu'), 'Nghiên cứu');
  for (const projects of [undefined, '', '  ', '[]', []]) {
    assert.deepEqual(validateConfig({...config, projects}).projects, []);
  }
  assert.throws(() => validateConfig({...config, projects: '{}'}));
  const inputs = [
    log('a', '2026-10-01T01:00:00Z', 3600, {project: {name: 'Shared', fullPath: 'team-a/app'}}),
    log('b', '2026-10-01T01:00:00Z', 7200, {project: {name: 'Shared', fullPath: 'team-b/app'}}),
    log('fallback', '2026-10-01T01:00:00Z', -1800, {project: {fullPath: 'team-c/app'}}),
    log('other-user', '2026-10-01T01:00:00Z', 3600, {user: {username: 'someone-else'}}),
    log('outside-month', '2026-09-01T01:00:00Z'),
  ];
  const rows = normalizeLogs(inputs, {...config, projects: []}, 'me', day, '2026-11-01');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.project), ['Shared (team-a/app)', 'Shared (team-b/app)', 'team-c/app']);
  assert.deepEqual(rows.map((row) => row.projectPath), ['team-a/app', 'team-b/app', 'team-c/app']);
  assert.equal(rows[2].hours, -0.5);
  const renamed = normalizeLogs(inputs, {...config, projects: [{project: 'Custom', url: 'team-b/app'}]}, 'me', day, '2026-11-01');
  assert.equal(renamed.length, 3);
  assert.deepEqual(renamed.map((row) => row.project), ['Shared (team-a/app)', 'Custom', 'team-c/app']);
  assert.throws(() => normalizeLogs([log('missing', '2026-10-01T01:00:00Z', 3600, {project: null})], {...config, projects: []}, 'me', day, '2026-11-01'));
});

test('projects.json only renames matching projects while keeping and enriching unconfigured projects', async () => {
  const logs = [
    log('a', '2026-10-01T01:00:00Z', 3600, {project: {name: 'Alpha', fullPath: 'team-a/app'}}),
    log('b', '2026-10-01T01:00:00Z', 7200, {project: {name: 'Beta', fullPath: 'team-b/app'}, issue: null,
      mergeRequest: {iid: 12, title: 'Merge request', webUrl: 'https://gitlab.example.com/team-b/app/-/merge_requests/12'}}),
  ];
  replyPages.push(page(logs));
  const snapshot = await handleMessage({
    type: 'connect',
    config: {url: config.url, projects: [{project: 'Alpha Alias', url: 'team-a/app'}]},
    token: 'test-token',
    day,
  });
  assert.equal(snapshot.month.hours, 3);
  assert.deepEqual(snapshot.logs.map((row) => row.project), ['Alpha Alias', 'Beta (team-b/app)']);
  replyPages.push(page(logs));
  const report = await handleMessage({type: 'export_excel_data', day});
  assert.deepEqual(report.projectBlocks.map((block) => block.project), ['Alpha Alias', 'Beta (team-b/app)']);
  assert.equal(report.projectBlocks[0].tasks[0].Url, 'https://gitlab.example.com/team-a/app/-/work_items/12');
  assert.equal(report.projectBlocks[1].tasks[0].Url, 'https://gitlab.example.com/team-b/app/-/merge_requests/12');
  assert.equal(report.projectBlocks[1].tasks[0].Estimate, '2.00');

  const taskItems = [
    {id: 't1', iid: '1', type: 'TASK', state: 'opened', title: 'Mapped', reference: 'team-a/app#1', webUrl: `${config.url}/team-a/app/-/work_items/1`},
    {id: 't2', iid: '2', type: 'TASK', state: 'opened', title: 'Unmapped', reference: 'team-c/extra#2', webUrl: `${config.url}/team-c/extra/-/work_items/2`},
  ];
  replyPages.push(
    {data: {issues: {nodes: taskItems, pageInfo: {hasNextPage: false, endCursor: null}}}},
    {data: {projects: {nodes: [{fullPath: 'team-c/extra', name: 'Extra Project'}]}}},
  );
  const taskResult = await handleMessage({type: 'tasks.snapshot', force: true});
  assert.equal(taskResult.error, null);
  assert.deepEqual(taskResult.items.map((item) => item.project), ['Alpha Alias', 'Extra Project']);
  assert.deepEqual(fetches.at(-1).variables.paths, ['team-c/extra']);
});

test('connecting without a project file exports discovered projects with correct enrichment and links', async () => {
  const logs = [
    log('a', '2026-10-01T01:00:00Z', 3600, {project: {name: 'App', fullPath: 'team-a/app'}}),
    log('b', '2026-10-01T01:00:00Z', 7200, {project: {name: 'App', fullPath: 'team-b/app'}, issue: null,
      mergeRequest: {iid: 12, title: 'Merge request', webUrl: 'https://gitlab.example.com/team-b/app/-/merge_requests/12'}}),
  ];
  replyPages.push(page(logs));
  const snapshot = await handleMessage({type: 'connect', config: {url: config.url}, token: 'test-token', day});
  assert.equal(snapshot.month.hours, 3);
  assert.equal(snapshot.logs.length, 2);
  assert.deepEqual(local.config.projects, []);
  assert.equal(fetches.at(-1).variables.includeProjectName, true);
  assert.ok(fetches.at(-1).query.includes('name @include(if: $includeProjectName)'));
  assert.ok(exportCsv(snapshot).includes('App (team-a/app)'));
  replyPages.push(page(logs));
  const report = await handleMessage({type: 'export_excel_data', day});
  assert.deepEqual(report.projectBlocks.map((block) => block.project), ['App (team-a/app)', 'App (team-b/app)']);
  assert.equal(report.projectBlocks[0].tasks[0].Url, 'https://gitlab.example.com/team-a/app/-/work_items/12');
  assert.equal(report.projectBlocks[1].tasks[0].Url, 'https://gitlab.example.com/team-b/app/-/merge_requests/12');
  assert.equal(report.projectBlocks[0].tasks[0].Estimate, '4.50');
  assert.equal(report.projectBlocks[1].tasks[0].Estimate, '2.00');
  assert.equal(report.projectBlocks[0].tasks[0]['Task Type'], 'Kế hoạch');
  assert.equal(report.projectBlocks[0].tasks[0].Progress, 'Đúng hạn');
  assert.deepEqual(fetches.filter((request) => request.variables?.fullPath).map((request) => request.variables.fullPath).sort(), ['team-a/app', 'team-b/app']);
  const template = fs.readFileSync(new URL('../assets/templates/work_report.xlsx', import.meta.url));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await generateExcelWorkbook(template, report, ExcelJS));
  const labels = workbook.getWorksheet('Báo cáo công việc').getColumn(2).values;
  assert.equal(labels.filter(value => value === 'App').length, 2);
  assert.equal(labels.includes('App (team-a/app)'), false);
  assert.equal(labels.includes('App (team-b/app)'), false);
  replyPages.push(page([]));
  const empty = await handleMessage({type: 'export_excel_data', day, force: true});
  assert.deepEqual(empty.projectBlocks, []);
});


test('single-item GraphQL responses preserve report fields and tolerate missing items', () => {
  assert.deepEqual(parseWorkItemResponse({namespace: {workItem: {
    closedAt: '2026-10-03T12:00:00Z',
    widgets: [{startDate: '2026-10-01', dueDate: '2026-10-04'}, {timeEstimate: 7200}],
  }}}), {start_date: '10/01/2026', due_date: '10/04/2026', closed_date: '10/03/2026', estimate: '2.00', task_type: 'Kế hoạch'});
  for (const data of [null, {}, {namespace: null}, {namespace: {workItem: null}}]) {
    assert.deepEqual(parseWorkItemResponse(data), {start_date: '', due_date: '', closed_date: '', estimate: '', task_type: 'Kế hoạch'});
  }
  assert.deepEqual(parseMergeRequestResponse({project: {mergeRequest: {timeEstimate: 7200}}}), {estimate: '2.00'});
  for (const data of [null, {}, {project: null}, {project: {mergeRequest: null}}]) {
    assert.deepEqual(parseMergeRequestResponse(data), {estimate: ''});
  }
});

test('UNPLANNED labels classify only work items, including later label pages, in Excel', async () => {
  const response = (titles, hasNextPage = false, endCursor = null) => ({namespace: {workItem: {widgets: [
    {labels: {nodes: titles.map((title) => ({title})), pageInfo: {hasNextPage, endCursor}}},
    {timeEstimate: 3600},
  ]}}});
  for (const title of ['UNPLANNED', 'unplanned', ' UnPlAnNeD ']) {
    assert.equal(parseWorkItemResponse(response([title])).task_type, 'Phát sinh');
  }
  for (const titles of [[], ['PLANNED'], ['NOT_UNPLANNED'], ['type::UNPLANNED']]) {
    assert.equal(parseWorkItemResponse(response(titles)).task_type, 'Kế hoạch');
  }
  assert.equal(parseWorkItemResponse({}).task_type, 'Kế hoạch');
  const tasks = [
    {Project: 'Project A', Task: '1', Type: 'TASK', Start_date: '10/01/2026', Spent: 2},
    {Project: 'Project A', Task: '2', Type: 'TASK', Start_date: '10/01/2026', Spent: 3},
    {Project: 'Project A', Task: '1', Type: 'MR', Start_date: '10/01/2026', Spent: 1},
  ];
  const calls = [];
  const request = async (_, token, query, variables) => {
    calls.push({query, variables});
    if (query === QUERY_MERGE_REQUEST) return {project: {mergeRequest: {timeEstimate: 7200}}};
    assert.equal(query, QUERY_WORK_ITEM);
    assert.ok(query.includes('... on WorkItemWidgetLabels'));
    if (variables.iid === '2') return response(['PLANNED']);
    return variables.labelsAfter ? response(['UNPLANNED']) : response(['backend'], true, 'page-2');
  };
  const enriched = await enrichTasks(request, config, 'token', tasks);
  assert.ok(calls.some(({variables}) => variables.labelsAfter === 'page-2'));
  const {projectBlocks} = buildProjectData(tasks, enriched, config);
  assert.deepEqual(projectBlocks[0].tasks.map((task) => task['Task Type']), ['Phát sinh', 'Kế hoạch', 'Kế hoạch']);
  const template = fs.readFileSync(new URL('../assets/templates/work_report.xlsx', import.meta.url));
  const bytes = await generateExcelWorkbook(template, {month: 10, year: 2026, projectBlocks}, ExcelJS);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const sheet = workbook.getWorksheet('Báo cáo công việc');
  assert.deepEqual([6, 7, 8].map((row) => sheet.getCell(`I${row}`).value), ['Phát sinh', 'Kế hoạch', 'Kế hoạch']);
  assert.equal(sheet.getCell('M7').value.formula, 'COUNTIF(I6:I9,"Phát sinh")');
});

test('i18n keys are unique within each language and match across languages', () => {
  const source = fs.readFileSync(new URL('../src/i18n.js', import.meta.url), 'utf8');
  const split = source.indexOf('\n  en: {');
  const [vi, en] = [source.slice(0, split), source.slice(split)].map(part => [...part.matchAll(/^    '([\w.]+)':/gm)].map(match => match[1]));
  for (const keys of [vi, en]) assert.deepEqual(keys.filter((key, i) => keys.indexOf(key) !== i), []);
  assert.ok(vi.length > 0);
  assert.deepEqual([...vi].sort(), [...en].sort());
});

test('i18n dictionary supports English and Vietnamese switching and config preservation', () => {
  setLanguage('vi');
  assert.equal(getLanguage(), 'vi');
  assert.equal(t('card.today'), 'Hôm nay');
  assert.equal(t('card.work', {hours: '8h'}), 'Làm: 8h');

  setLanguage('en');
  assert.equal(getLanguage(), 'en');
  assert.equal(t('card.today'), 'Today');
  assert.equal(t('card.work', {hours: '8h'}), 'Work: 8h');

  const cfgVi = validateConfig({url: 'https://gitlab.example.com', language: 'vi'});
  assert.equal(cfgVi.language, 'vi');
  const cfgEn = validateConfig({url: 'https://gitlab.example.com', language: 'en'});
  assert.equal(cfgEn.language, 'en');
  const cfgDefault = validateConfig({url: 'https://gitlab.example.com'});
  assert.equal(cfgDefault.language, 'vi');

  setLanguage('vi');
});

test('Odoo status updates drawn status dot and title', async () => {
  assert.equal(ODOO_STATUS_COLORS.checked_in, '#16a34a');
  assert.equal(ODOO_STATUS_COLORS.checked_out, '#dc2626');
  assert.equal(ODOO_STATUS_COLORS.not_today, '#2563eb');
  assert.equal(ODOO_STATUS_COLORS.error, '#d97706');

  // When disabled/disconnected
  await updateActionBadge({enabled: false}, null);
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
  assert.equal(actionBadge.title, 'GitLab Work Hours Tracker');

  // When checked in (Vietnamese)
  await updateActionBadge({enabled: true}, {state: 'checked_in'}, 'vi');
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
  assert.equal(actionBadge.title, 'GitLab Work Hours Tracker (Đang check-in)');

  // When checked in (English)
  await updateActionBadge({enabled: true}, {state: 'checked_in'}, 'en');
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
  assert.equal(actionBadge.title, 'GitLab Work Hours Tracker (Checked in)');

  // When checked out
  await updateActionBadge({enabled: true}, {state: 'checked_out'}, 'vi');
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
  assert.equal(actionBadge.title, 'GitLab Work Hours Tracker (Đã check-out)');

  // When not today
  await updateActionBadge({enabled: true}, {state: 'not_today'}, 'vi');
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
  assert.equal(actionBadge.title, 'GitLab Work Hours Tracker (Chưa check-in hôm nay)');

  // When error
  await updateActionBadge({enabled: true}, {error: 'login_required'}, 'vi');
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
  assert.equal(actionBadge.title, 'GitLab Work Hours Tracker (Lỗi Odoo)');
  // Unknown and disconnected states clear a previously displayed dot.
  await updateActionBadge({enabled: true}, {state: 'unknown'});
  assert.equal(actionBadge.text, '');
  await updateActionBadge({enabled: true}, {state: 'checked_in'});
  await updateActionBadge({enabled: false}, null);
  assert.equal(actionBadge.text, '');
  assert.equal(actionIcon, null);
});


test('icon image load failures do not interrupt attendance sync or clearing the badge', async () => {
  const originalSetIcon = chrome.action.setIcon;
  const originalFetch = globalThis.fetch;
  const originalCanvas = globalThis.OffscreenCanvas, originalBitmap = globalThis.createImageBitmap;
  const originalWarn = console.warn;
  let warnings = 0;
  globalThis.OffscreenCanvas = class {};
  globalThis.createImageBitmap = async () => ({});
  console.warn = () => {warnings++;};
  chrome.action.setIcon = async () => {throw new Error("Failed to set icon 'assets/icon.png': Failed to fetch");};
  globalThis.fetch = async (url) => {
    if (url === chrome.runtime.getURL('assets/icon.png')) throw new Error('Failed to fetch');
    assert.ok(url.endsWith('/attendance_user_data'));
    return {ok: true, json: async () => ({result: {id: 7, attendance_state: 'checked_in', last_check_in: '2026-10-08 01:30:00', hours_today: 1}})};
  };
  try {
    local.odooConfig = validateOdooConfig({url: ODOO_URL});
    const result = await refreshOdoo(new Date('2026-10-08T08:40:00+07:00'));
    assert.equal(result.data.state, 'checked_in');
    assert.equal(local.odooData.hoursToday, 1);
    assert.equal(actionBadge.text, '');
    await updateActionBadge({enabled: false}, null);
    assert.equal(actionBadge.text, '');
    assert.equal(warnings, 2);
  } finally {
    chrome.action.setIcon = originalSetIcon; globalThis.fetch = originalFetch;
    globalThis.OffscreenCanvas = originalCanvas; globalThis.createImageBitmap = originalBitmap;
    console.warn = originalWarn;
  }
});

test('status dots extend past a slightly smaller intact base icon', () => {
  const originalCanvas = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {this.record = {width, height, circles: []};}
    getContext() {
      const record = this.record;
      return {
        drawImage(bitmap, x, y, width, height) {record.base = {x, y, width, height};},
        clearRect(x, y, width, height) {record.cutout = {x, y, width, height};},
        beginPath() {},
        arc(x, y, radius) {this.circle = {x, y, radius};},
        fill() {record.circles.push({...this.circle, color: this.fillStyle});},
        getImageData() {return record;},
      };
    }
  };
  try {
    for (const size of [16, 32, 48]) {
      for (const color of Object.values(ODOO_STATUS_COLORS)) {
        const image = renderStatusIcon({}, size, color);
        assert.deepEqual(image.base, {x: 0, y: 0, width: size * 0.92, height: size * 0.92});
        assert.equal(image.cutout, undefined);
        assert.equal(image.circles.length, 2);
        assert.equal(image.circles[0].color, '#ffffff');
        assert.equal(image.circles[1].color, color);
        for (const {x, y, radius} of image.circles) {
          assert.ok(x > size / 2 && y > size / 2);
          assert.ok(x + radius > image.base.width && y + radius > image.base.height);
          assert.ok(x - radius >= 0 && y - radius >= 0);
          assert.ok(x + radius <= size && y + radius <= size);
        }
      }
      const plain = renderStatusIcon({}, size, null);
      assert.deepEqual(plain.base, {x: 0, y: 0, width: size, height: size});
      assert.equal(plain.circles.length, 0);
      assert.equal(plain.cutout, undefined);
    }
  } finally {globalThis.OffscreenCanvas = originalCanvas;}
});

test('time allocation groups monthly net work by project path, includes manual work, and excludes leave', () => {
  const logs = [
    {id: 'a1', date: day, project: 'App (team-a/app)', projectPath: 'team-a/app', type: 'TASK', hours: 5},
    {id: 'a2', date: day, project: 'App (team-a/app)', projectPath: 'team-a/app', type: 'MR', hours: -1},
    {id: 'b', date: day, project: 'App (team-b/app)', projectPath: 'team-b/app', type: 'TASK', hours: 2},
    {id: 'manual', date: day, project: 'Nghiên cứu', type: 'MANUAL', hours: 2},
    {id: 'last-month', date: '2026-09-30', project: 'App', type: 'TASK', hours: 20},
  ];
  const snapshot = makeSnapshot(day, {logs, syncedAt: 'now'}, [{day, hours: 4, reason: 'Leave'}]);
  const result = timeAllocation(snapshot);
  assert.equal(result.total, snapshot.month.hours);
  assert.equal(timeAllocation({...snapshot, logs: [...logs, {date: day, type: 'OFF', hours: 8}]}).total, 8);
  assert.equal(result.total, 8);
  assert.equal(result.rows.length, 3);
  assert.equal(result.rows[0].projectPath, 'team-a/app');
  assert.deepEqual(result.rows.map(row => row.hours), [4, 2, 2]);
  assert.deepEqual(result.rows.map(row => row.share), [0.5, 0.25, 0.25]);
  assert.equal(result.rows.reduce((sum, row) => sum + row.share, 0), 1);
  assert.equal(workProjectKey(logs[0]), workProjectKey(logs[1]));
  assert.notEqual(workProjectKey(logs[0]), workProjectKey(logs[2]));
  assert.deepEqual(timeAllocation({date: day, logs: []}), {rows: [], total: 0, hasNegative: false});
  const negative = timeAllocation({date: day, logs: [...logs, {...logs[2], hours: -5}]});
  assert.equal(negative.total, 3);
  assert.equal(negative.hasNegative, true);
  assert.ok(negative.rows.every(row => row.share === null));
  assert.equal(timeAllocation({date: day, logs: [{...logs[0], hours: 0}]}).rows[0].share, null);
});

test('allocation renders safe labels, separates duplicate names, and opens the selected project for the whole month', () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const start = source.indexOf('function renderTimeAllocation()');
  const end = source.indexOf('\nfunction renderDayNote', start);
  const element = () => ({children: [], style: {setProperty(k, v) { this[k] = v; }}, events: {}, textContent: '',
    append(...children) {this.children.push(...children);}, appendChild(child) {this.children.push(child);},
    replaceChildren() {this.children = [];}, setAttribute() {},
    addEventListener(type, callback) {this.events[type] = callback;}, focus() {this.focused = true;}});
  const ids = Object.fromEntries(['allocation-total', 'allocation-count', 'allocation-list', 'allocation-status', 'day-only', 'logs-search', 'logs-project-filter'].map(id => [id, element()]));
  const snapshot = {configured: true, syncedAt: 'now', date: day, month: {hours: 8}, logs: [
    {date: day, project: '<App> (team-a/app)', projectPath: 'team-a/app', type: 'TASK', hours: 6},
    {date: day, project: '<App> (team-b/app)', projectPath: 'team-b/app', type: 'TASK', hours: 2},
  ]};
  const render = new Function('$', 'document', 'snapshot', 'timeAllocation', 'projectName', 'formatHours', 't', `
    const currentLang = 'en', busy = false;
    let allocationSelection = null, tab = null, renders = 0;
    const switchTab = value => {tab = value;}, renderLogs = () => {renders++;};
    ${source.slice(start, end)}
    renderTimeAllocation();
    return {click: () => { $('allocation-list').children[0].events.click(); return {allocationSelection, tab, renders}; }};
  `);
  const controls = render(id => ids[id], {createElement: element}, snapshot, timeAllocation, projectName, value => `${value}h`, key => key);
  const rows = ids['allocation-list'].children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].children[0].textContent, '<App> (team-a/app)');
  assert.equal(rows[0].children[0].children[1].children[0].textContent, '6h');
  assert.equal(rows[0].children[0].children[1].children[1].textContent, '75%');
  assert.equal(rows[0].children[0].children[1].children[1].style.backgroundColor, '#eff6ff');
  assert.equal(rows[0].children[1].children[0].style.width, '75%');
  assert.equal(rows[0].children[1].children[0].style.backgroundColor, '#3b82f6');
  assert.equal(rows[1].children[0].children[1].children[0].textContent, '2h');
  assert.equal(rows[1].children[0].children[1].children[1].textContent, '25%');
  assert.equal(rows[1].children[1].children[0].style.width, '25%');
  assert.equal(rows[1].children[1].children[0].style.backgroundColor, '#10b981');
  assert.equal(ids['allocation-total'].textContent, '8h');
  assert.equal(ids['allocation-count'].textContent, '2');
  assert.equal(ids['allocation-count'].hidden, false);
  assert.deepEqual(controls.click(), {allocationSelection: 'project:team-a/app', tab: 'logs', renders: 1});
  assert.equal(ids['day-only'].checked, false);
  assert.equal(ids['logs-search'].value, '');
  assert.equal(ids['logs-project-filter'].value, '<App> (team-a/app)');
  assert.equal(ids['logs-project-filter'].focused, true);
  render(id => ids[id], {createElement: element}, {...snapshot, error: 'Offline'}, timeAllocation, projectName, value => `${value}h`, key => key);
  assert.equal(ids['allocation-status'].textContent, 'allocation.stale');
});

test('monthly report renders Excel task totals, ratios and missing estimates safely', () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const renderSource = source.slice(source.indexOf('function renderMonthlyReport()'), source.indexOf("$('report-load-tasks').addEventListener"));
  const element = () => ({children: [], textContent: '', appendChild(child) {this.children.push(child);}, replaceChildren() {this.children = [];}});
  const ids = Object.fromEntries(['report-tasks-body', 'report-tasks-table', 'report-tasks-status', 'report-stat-company-ratio'].map(id => [id, element()]));
  const render = new Function('$', 'document', 'monthlyReport', 't', 'formatHours', 'currentLang', 'projectName', `${renderSource}; renderMonthlyReport();`);
  const grouped = processProjectData([
    {project: 'Project A', task: '12', type: 'TASK', title: '<Work>', date: '2026-10-01', hours: 2},
    {project: 'Project A', task: '12', type: 'TASK', title: '<Work>', date: '2026-10-02', hours: 4},
    {project: 'Project A', task: '13', type: 'MR', title: 'Review', date: '2026-10-02', hours: 1},
  ]);
  const report = buildProjectData(grouped, new Map([['Project A:::12:::TASK', {estimate: '4.50'}]]), config);
  report.projectBlocks[0].project = 'Project A (group/a)';
  render(id => ids[id], {createElement: element}, report, key => key, hours => `${hours}h`, 'en', projectName);
  const rows = ids['report-tasks-body'].children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].textContent, 'Project A');
  assert.equal(rows[0].dataset.project, 'Project A (group/a)');
  assert.equal(ids['report-stat-company-ratio'].textContent, '3.6%');
  assert.equal(rows[0].children[1].children[0].textContent, '#12 · <Work>');
  assert.equal(rows[0].children[2].textContent, '6h');
  assert.equal(rows[0].children[3].textContent, '4.5h');
  assert.equal(rows[0].children[4].textContent, '133.3%');
  assert.equal(rows[0].children[4].className, 'report-over-estimate');
  assert.equal(rows[1].children[3].textContent, '—');
  assert.equal(rows[1].children[4].textContent, '—');
  render(id => ids[id], {createElement: element}, null, key => key, hours => `${hours}h`, 'en', projectName);
  assert.equal(ids['report-tasks-table'].hidden, true);
  assert.equal(ids['report-tasks-body'].children.length, 0);
});

test('Timelog project filter puts research and OFF after GitLab projects', () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const start = source.indexOf('function updateProjectFilterOptions()');
  const end = source.indexOf('\n/**', start);
  const select = {
    value: 'Nghiên cứu', children: [],
    replaceChildren() {this.children = [];},
    appendChild(option) {this.children.push(option);},
  };
  const update = new Function('$', 'document', 'snapshot', 't', 'projectName', `${source.slice(start, end)}; updateProjectFilterOptions();`);
  const snapshot = {logs: [
    {project: 'Z Project (group/z)', type: 'ISSUE'},
    {project: 'Nghiên cứu', type: 'MANUAL'},
    {project: 'A Project', type: 'ISSUE'},
  ], leaves: [{day}]};
  update(() => select, {createElement: () => ({})}, snapshot, key => key, projectName);
  assert.deepEqual(select.children.map(option => option.value), ['', 'A Project', 'Z Project (group/z)', 'Nghiên cứu', 'OFF']);
  assert.equal(select.children[2].textContent, 'Z Project');
  assert.equal(select.value, 'Nghiên cứu');
  assert.equal(select.children[3].textContent, 'manual.project');
});

test('manual work persists locally, groups equal names in monthly Excel and counts as work rather than OFF', async () => {
  await connect();
  const profile = local.config.profile;
  const save = entry => handleMessage({type: 'manual.save', profile, entry});
  await save({day, title: '  Giao tiếp khách hàng  ', hours: 2});
  await save({day: '2026-10-02', title: 'Giao tiếp khách hàng'.normalize('NFD'), hours: 3});
  await save({day: '2026-09-30', title: 'Giao tiếp khách hàng', hours: 7});
  await save({day, title: 'Nhân sự', hours: 1.5});
  const snapshot = await handleMessage({type: 'snapshot', day});
  assert.equal(snapshot.day.hours, 4.5); // 1 GitLab + 2 client work + 1.5 HR
  assert.equal(snapshot.month.hours, 7.5);
  assert.equal(snapshot.day.leaveHours, 0);
  assert.equal(snapshot.logs.filter(log => log.type === 'MANUAL').length, 3);
  const revision = snapshot.manualRevision;
  const csv = exportCsv(snapshot);
  assert.ok(csv.includes('"Nghiên cứu","Giao tiếp khách hàng","MANUAL","2"'));

  replyPages.push(page([log('one', '2026-10-01T01:00:00Z')]));
  const report = await handleMessage({type: 'export_excel_data', day});
  const manualBlock = report.projectBlocks.find(block => block.project === 'Nghiên cứu');
  assert.equal(manualBlock.tasks.length, 2);
  const client = manualBlock.tasks.find(task => task.Title === 'Giao tiếp khách hàng');
  assert.equal(client.Spent, 5);
  assert.equal(client.Estimate, '');
  assert.equal(client.Url, '');
  assert.equal(report.stats.totalTasks, 3);
  assert.equal(report.stats.totalSpent, 7.5);
  assert.deepEqual(report.offEntries, []);
  assert.ok(fetches.filter(request => request.query?.includes('workItem(iid:')).every(request => request.variables.fullPath === 'group/a'));

  const template = fs.readFileSync(new URL('../assets/templates/work_report.xlsx', import.meta.url));
  const bytes = await generateExcelWorkbook(template, report, ExcelJS);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const sheet = workbook.getWorksheet('Báo cáo công việc');
  const clientRows = [];
  assert.ok(sheet.getColumn(2).values.includes('Nghiên cứu'));
  sheet.eachRow(row => {if (row.getCell(2).value === 'Giao tiếp khách hàng') clientRows.push(row);});
  assert.equal(clientRows.length, 1);
  const clientRow = clientRows[0];
  assert.equal(clientRow.getCell(6).value, null); // Estimate
  assert.equal(clientRow.getCell(7).value, 5); // Spent
  assert.equal(clientRow.getCell(9).value, 'Kế hoạch');
  assert.ok(Number(sheet.getCell('M10').value.formula.match(/G(\d+)\)$/)[1]) >= clientRow.number);

  const entry = local.profiles[profile].manualEntries[0];
  const before = fetches.length;
  session = {}; // Expired token must not prevent local edits.
  await handleMessage({type: 'manual.save', profile, id: entry.id, entry: {day, title: 'Khách hàng', hours: 4}});
  assert.equal(fetches.length, before);
  const updated = await handleMessage({type: 'snapshot', day});
  assert.equal(updated.month.hours, 9.5);
  assert.notEqual(updated.manualRevision, revision);
  await handleMessage({type: 'manual.delete', profile, id: entry.id});
  assert.equal((await handleMessage({type: 'snapshot', day})).month.hours, 5.5);
  await connect();
  assert.equal((await handleMessage({type: 'snapshot', day})).month.hours, 5.5);
});

test('manual work rejects invalid input and stale accounts; backups restore atomically without duplicates', async () => {
  await connect();
  const profile = local.config.profile;
  const save = entry => handleMessage({type: 'manual.save', profile, entry});
  for (const entry of [null, {day: 'bad', title: 'Work', hours: 1}, {day, title: ' ', hours: 1},
    {day, title: 'x'.repeat(501), hours: 1}, ...[0, -1, 25, NaN, Infinity].map(hours => ({day, title: 'Work', hours}))]) {
    await assert.rejects(save(entry));
  }
  await assert.rejects(handleMessage({type: 'manual.save', profile: 'other', entry: {day, title: 'Work', hours: 1}}));
  await assert.rejects(handleMessage({type: 'manual.delete', profile, id: 'missing'}));
  await save({day, title: 'Work', hours: 1});
  const backup = await handleMessage({type: 'backup'});
  assert.equal(backup.manualEntries.length, 1);
  assert.equal(JSON.stringify(backup).includes('test-token'), false);
  const entry = backup.manualEntries[0];
  await handleMessage({type: 'manual.delete', profile, id: entry.id});
  assert.equal((await handleMessage({type: 'restore', backup})).added, 1);
  assert.equal((await handleMessage({type: 'restore', backup})).added, 0);
  await assert.rejects(handleMessage({type: 'restore', backup: {...backup, profile: 'other'}}));
  await assert.rejects(handleMessage({type: 'restore', backup: {...backup,
    leaves: [{day, reason: 'Leave', hours: 8}], manualEntries: [{...entry, hours: 2}]}}));
  assert.equal((await handleMessage({type: 'backup'})).leaves.length, 0);
  assert.equal((await handleMessage({type: 'backup'})).manualEntries[0].hours, 1);
  await handleMessage({type: 'restore', backup: {version: 1, profile, leaves: []}}); // Old backups remain valid.
  assert.equal((await handleMessage({type: 'backup'})).manualEntries.length, 1);
  local.config.profile = 'other';
  local.profiles.other = {leaves: [], caches: {}};
  replyPages.push(page([]));
  assert.equal((await handleMessage({type: 'snapshot', day})).logs.length, 0);
  await assert.rejects(handleMessage({type: 'manual.delete', profile, id: entry.id}));
});

test('sync excludes Issues and unknown types from totals, CSV and Excel data', async () => {
  await connect();
  const task = log('task', '2026-10-01T01:00:00Z', 7200);
  const inputs = [
    task,
    ...['ISSUE', 'INCIDENT', null].map((type, i) => log(`excluded-${i}`, task.spentAt, 36000, {
      issue: {...task.issue, iid: 20 + i, type},
    })),
  ];
  replyPages.push(page(inputs));
  const snapshot = await handleMessage({type: 'snapshot', day, force: true});
  assert.deepEqual(snapshot.logs.map(row => row.id), ['task']);
  assert.equal(snapshot.day.hours, 2);
  const grouped = processProjectData(snapshot.logs);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].Spent, 2);
  const csv = exportCsv(snapshot);
  assert.equal(csv.trim().split('\r\n').length, 2);
  assert.ok(csv.includes('"12","TASK","2"'));
  assert.ok(fetches.at(-1).query.includes('state type'));
  assert.ok(!fetches.at(-1).query.includes('timeEstimate'));
  assert.equal(fetches.at(-1).variables.includeProjectName, true);
  replyPages.push(page(inputs));
  const report = await handleMessage({type: 'export_excel_data', day});
  assert.equal(report.projectBlocks[0].tasks.length, 1);
  assert.equal(report.projectBlocks[0].tasks[0].Task, '12');
  assert.equal(report.projectBlocks[0].tasks[0].Spent, 2);
});

test('legacy caches are not used when refreshing task-only data fails', async () => {
  await connect();
  const caches = local.profiles[local.config.profile].caches;
  for (const cache of Object.values(caches)) delete cache.taskOnly;
  replyPages.push(new Error('Offline'));
  const snapshot = await handleMessage({type: 'snapshot', day});
  assert.equal(snapshot.day.hours, null);
  assert.deepEqual(snapshot.logs, []);
  assert.match(snapshot.error, /Offline/);
  replyPages.push(page([log('verified-task', '2026-10-01T01:00:00Z')]));
  const refreshed = await handleMessage({type: 'snapshot', day, force: true});
  assert.equal(refreshed.day.hours, 1);
  assert.equal(refreshed.logs[0].id, 'verified-task');
});

test('summary and Excel reuse fresh report data, invalidate edits, and refresh on demand', async () => {
  await connect();
  const entry = log('one', '2026-10-01T01:00:00Z');
  replyPages.push(page([entry]));
  const first = await handleMessage({type: 'export_excel_data', day});
  let count = fetches.length;
  assert.deepEqual(await handleMessage({type: 'export_excel_data', day}), first);
  assert.equal(fetches.length, count, 'export after summary makes no GitLab request');

  const profile = local.config.profile;
  await handleMessage({type: 'manual.save', profile, entry: {day, title: 'Meeting', hours: 2}});
  const manual = await handleMessage({type: 'export_excel_data', day});
  assert.equal(manual.stats.totalSpent, first.stats.totalSpent + 2);
  await handleMessage({type: 'leave.save', entry: {day, hours: 4, reason: 'Leave'}});
  const leave = await handleMessage({type: 'export_excel_data', day});
  assert.equal(leave.offEntries.length, 1);
  local.config.excelPattern = 'new_MM_YYYY.xlsx';
  assert.equal((await handleMessage({type: 'export_excel_data', day})).filename, 'new_10_2026.xlsx');

  replyPages.push(page([entry]));
  count = fetches.length;
  await handleMessage({type: 'export_excel_data', day, force: true});
  assert.equal(fetches.length, count + 3, 'explicit reload fetches timelogs, task metadata and history');
  session.reportDataCache.createdAt -= SYNC_MINUTES * 60000;
  replyPages.push(page([entry]));
  count = fetches.length;
  await handleMessage({type: 'export_excel_data', day});
  assert.equal(fetches.length, count + 3, 'expired report refreshes GitLab data');

  replyPages.push(page([log('updated', entry.spentAt, 7200)]));
  await handleMessage({type: 'snapshot', day, force: true});
  assert.equal(session.reportDataCache, undefined, 'Sync invalidates report even within the same millisecond');
  replyPages.push(page([log('updated', entry.spentAt, 7200)]));
  assert.equal((await handleMessage({type: 'export_excel_data', day})).stats.totalSpent, 4);

  const otherDay = '2026-11-04';
  replyPages.push(page([log('november', '2026-11-04T01:00:00Z', 10800)]));
  const november = await handleMessage({type: 'export_excel_data', day: otherDay});
  assert.equal(november.month, 11);
  assert.equal(november.stats.totalSpent, 3);
  await handleMessage({type: 'disconnect'});
  assert.equal(session.reportDataCache, undefined);
  await assert.rejects(handleMessage({type: 'export_excel_data', day}), /Connect/);
});

test('failed sync and enrichment never serve or cache a report as fresh', async () => {
  await connect();
  const entry = log('one', '2026-10-01T01:00:00Z');
  replyPages.push(page([entry]));
  await handleMessage({type: 'export_excel_data', day});
  replyPages.push(new Error('Offline'));
  await assert.rejects(handleMessage({type: 'export_excel_data', day, force: true}), /Offline/);
  await assert.rejects(handleMessage({type: 'export_excel_data', day}), /Offline/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (JSON.parse(options.body).query.includes('workItem(iid:')) throw new Error('Task unavailable');
    return originalFetch(url, options);
  };
  replyPages.push(page([entry]));
  try {
    await handleMessage({type: 'export_excel_data', day, force: true});
    assert.equal(session.reportDataCache, undefined);
  } finally {globalThis.fetch = originalFetch;}
  replyPages.push(page([entry]));
  const retried = await handleMessage({type: 'export_excel_data', day});
  assert.equal(retried.projectBlocks[0].tasks[0].Estimate, '4.50');
});

test('ExcelJS is loaded only on export and its module creates valid workbooks', async () => {
  const html = fs.readFileSync(new URL('../src/popup.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('vendor/exceljs.min.js'));
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  assert.ok(source.indexOf("await import('./vendor/exceljs.min.js')") > source.indexOf('const handleExportExcel'));
  const previous = globalThis.ExcelJS;
  delete globalThis.ExcelJS;
  try {
    const url = new URL('../src/vendor/exceljs.min.js?lazy-test', import.meta.url).href;
    await import(url);
    const first = globalThis.ExcelJS;
    await import(url);
    assert.equal(globalThis.ExcelJS, first);
    const workbook = new first.Workbook();
    workbook.addWorksheet('Report').getCell('A1').value = 'Ready';
    const output = await workbook.xlsx.writeBuffer();
    const loaded = new first.Workbook();
    await loaded.xlsx.load(output);
    assert.equal(loaded.getWorksheet('Report').getCell('A1').value, 'Ready');
  } finally {globalThis.ExcelJS = previous;}
});

test('first-run popup opens setup in a tab; existing accounts keep the quick popup', async () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const setupSource = source.slice(source.indexOf('async function openSetupTab('), source.indexOf('function openSettingsModal('));
  const bootSource = source.slice(source.indexOf('  isActionPopup = !(await chrome.tabs.getCurrent());'), source.indexOf('  const initialLang ='));
  for (const [currentTab, config, expectedTabs] of [[undefined, null, 1], [undefined, {}, 0], [{id: 1}, null, 0]]) {
    const created = [];
    let closed = 0;
    const run = new Function('chrome', 'window', 'send', `
      let isActionPopup = true;
      ${setupSource}
      return (async () => { ${bootSource} })();
    `);
    await run({runtime: chrome.runtime, tabs: {
      async getCurrent() {return currentTab;}, async create(tab) {created.push(tab);},
    }}, {close() {closed++;}}, async () => ({config}));
    assert.equal(created.length, expectedTabs);
    assert.equal(closed, expectedTabs);
    if (created.length) assert.equal(created[0].url, chrome.runtime.getURL('src/popup.html'));
  }
});

test('popup settings route to the requested tab before any form is populated', async () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const setupSource = source.slice(source.indexOf('async function openSetupTab('), source.indexOf('function closeSettingsModal('));
  for (const name of ['general', 'gitlab', 'odoo']) {
    const created = [];
    let pending, closed = false;
    const open = new Function('chrome', 'window', 'act', '$', `
      let isActionPopup = true;
      ${setupSource}
      return openSettingsModal;
    `)({runtime: chrome.runtime, tabs: {async create(tab) {created.push(tab);}}},
      {close() {closed = true;}}, fn => {pending = fn();}, () => {throw new Error('Popup must not render connection fields');});
    open(name);
    await pending;
    assert.equal(new URL(created[0].url).searchParams.get('settings'), name);
    assert.equal(closed, true);
  }
});

test('GitLab and Odoo setup preserve inputs on Deny and connect once after Allow', async () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  for (const [form, start, end, type, urlField, tokenField] of [
    ['onboarding-form', "$('onboarding-form').addEventListener('submit'", '/* ============================================================\n   SETTINGS MODAL', 'connect', 'onboarding-url', 'onboarding-token'],
    ['settings-form', "$('settings-form').addEventListener('submit'", '// Disconnect account', 'connect', 'gitlab-url', 'gitlab-token'],
    ['odoo-form', "$('odoo-form')?.addEventListener('submit'", "$('odoo-lock').addEventListener", 'odoo.connect', 'odoo-url', null],
  ]) {
    const fields = new Map(), messages = [];
    const $ = id => {
      if (!fields.has(id)) fields.set(id, {value: '', checked: false, hidden: true, addEventListener(event, fn) {this[event] = fn;}});
      return fields.get(id);
    };
    $(urlField).value = type === 'connect' ? config.url : ODOO_URL;
    if (tokenField) $(tokenField).value = 'test-token';
    $('anchor').value = day;
    $('reminder-time').value = '10:00';
    ODOO_TIMES.forEach((time, i) => $(`odoo-time-${i}`).value = time);
    let pending, answer, requested = 0;
    const api = {permissions: {request() {requested++; return new Promise(resolve => {answer = resolve;});}}};
    const handlerSource = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
    new Function('$', 'act', 'chrome', 'send', 'validateConfig', 'validateOdooConfig', 'ODOO_TIMES', `
      let currentConfig = null, currentLang = 'vi', odooSnapshot = {config: null};
      const t = key => key, render = () => {}, showToast = () => {}, closeSettingsModal = () => {}, renderOdoo = () => {};
      ${handlerSource}
    `)($, fn => {pending = fn();}, api, async message => {messages.push(message); return {username: 'me'};}, validateConfig, validateOdooConfig, ODOO_TIMES);
    $(form).submit({preventDefault() {}});
    assert.equal(requested, 1, 'permission request starts in the submit gesture');
    assert.equal(messages.length, 0);
    answer(false);
    await assert.rejects(pending);
    assert.equal($(urlField).value, type === 'connect' ? config.url : ODOO_URL);
    if (tokenField) assert.equal($(tokenField).value, 'test-token');
    assert.equal(messages.length, 0);
    $(form).submit({preventDefault() {}});
    answer(true);
    await pending;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, type);
    if (tokenField) {
      assert.equal(messages[0].token, 'test-token');
      assert.equal($(tokenField).value, '', 'submitted token is cleared after connection');
    }
  }
});

test('personal Tasks paginate independently and retain the complete cache on failure', async () => {
  await connect();
  const item = {id:'task-1',iid:'1',type:'TASK',state:'opened',title:'Planning',webUrl:config.url+'/group/a/-/work_items/1',reference:'group/a#1',dueDate:'2026-11-09',timeEstimate:57600};
  const taskPage = (nodes, more=false, cursor=null) => ({data:{issues:{nodes,pageInfo:{hasNextPage:more,endCursor:cursor}}}});
  const oldCaches=structuredClone(local.profiles[local.config.profile].caches);
  replyPages.push(taskPage([item],true,'next'),taskPage([{...item,id:'task-2',iid:'2'}]));
  const result=await handleMessage({type:'tasks.snapshot',force:true});
  assert.equal(result.items.length,2);
  assert.equal(result.items[0].startDate,'2026-11-06');
  assert.equal(result.items[0].project,'Project A');
  assert.ok(!fetches.some(fetch=>fetch.query.includes('query TaskProjects')), 'configured names need no project lookup');
  assert.equal(fetches.at(-1).variables.after,'next');
  assert.deepEqual(local.profiles[local.config.profile].caches,oldCaches);
  const count=fetches.length;
  await handleMessage({type:'tasks.snapshot'});
  assert.equal(fetches.length,count);
  replyPages.push(new Error('Offline'));
  const failed=await handleMessage({type:'tasks.snapshot',force:true});
  assert.equal(failed.items.length,2);
  assert.equal(failed.error,'Offline');
  replyPages.push(taskPage([]));
  assert.deepEqual((await handleMessage({type:'tasks.snapshot',force:true})).items,[]);
});

test('personal Tasks reuse current profile timelog names and query only missing names', async () => {
  await connect();
  local.config.projects=[];
  local.profiles[local.config.profile].caches={
    newer:{syncedAt:'2026-11-10',logs:[{projectPath:'group/a',project:'Current (group/a)'}]},
    older:{syncedAt:'2026-11-01',logs:[{projectPath:'group/a',project:'Old (group/a)'},{projectPath:'group/b',project:'group/b'}]},
  };
  local.profiles.other={caches:{month:{logs:[{projectPath:'group/b',project:'Wrong account'}]}}};
  const items=['a','b'].map(name=>({id:name,iid:'1',type:'TASK',state:'opened',title:name,
    reference:`group/${name}#1`,webUrl:`${config.url}/group/${name}/-/work_items/1`}));
  const page=nodes=>({data:{issues:{nodes,pageInfo:{hasNextPage:false,endCursor:null}}}});
  replyPages.push(page(items),{data:{projects:{nodes:[{fullPath:'group/b',name:'Fetched'}]}}});
  const result=await handleMessage({type:'tasks.snapshot',force:true});
  assert.equal(result.error,null);
  assert.deepEqual(result.items.map(item=>item.project),['Current','Fetched']);
  assert.deepEqual(fetches.at(-1).variables.paths,['group/b']);
  const count=fetches.length;
  replyPages.push(page([items[0]]));
  const cached=await handleMessage({type:'tasks.snapshot',force:true});
  assert.equal(cached.error,null);
  assert.equal(cached.items[0].project,'Current');
  assert.equal(fetches.length,count+1,'only the Tasks query is needed');
});

test('personal Tasks load GitLab names in batches, reuse them in reports, and retain named cache if lookup fails', async () => {
  await connect();
  local.config.projects=[];
  const taskPage=nodes=>({data:{issues:{nodes,pageInfo:{hasNextPage:false,endCursor:null}}}});
  const items=Array.from({length:51},(_,i)=>({id:`task-${i}`,iid:'1',type:'TASK',state:'opened',title:`Work ${i}`,
    reference:`group/sub/project-${i}#1`,webUrl:`${config.url}/group/sub/project-${i}/-/work_items/1`,dueDate:'2026-11-09',timeEstimate:57600}));
  const names=items.map((_,i)=>({fullPath:`group/sub/project-${i}`,name:`Friendly ${i}`}));
  replyPages.push(taskPage([...items,{...items[0],id:'another-task',iid:'2',reference:'group/sub/project-0#2'}]),
    {data:{projects:{nodes:names.slice(0,50)}}}, {data:{projects:{nodes:names.slice(50)}}});
  const result=await handleMessage({type:'tasks.snapshot',force:true});
  assert.equal(result.error,null);
  assert.equal(result.items.length,52);
  assert.equal(result.items[0].project,'Friendly 0');
  assert.equal(result.items[0].projectPath,'group/sub/project-0');
  assert.equal(result.items.at(-1).project,'Friendly 0');
  const requests=fetches.filter(fetch=>fetch.query.includes('query TaskProjects'));
  assert.deepEqual(requests.map(fetch=>fetch.variables.paths.length),[50,1]);
  assert.equal(new Set(requests.flatMap(fetch=>fetch.variables.paths)).size,51);
  const report=dailyReport({date:'2026-11-06',username:'me',logs:[]},result.items);
  assert.ok(report.includes('- Friendly 0\n'));
  assert.ok(!report.includes('- group/sub/project-'));
  const count=fetches.length;
  assert.deepEqual((await handleMessage({type:'tasks.snapshot'})).items,result.items);
  assert.equal(fetches.length,count,'reading named cache makes no GitLab requests');
  for (const reply of [new Error('Project names offline'),{data:{projects:{nodes:[]}}}]) {
    replyPages.push(taskPage([items[0]]),reply);
    const failed=await handleMessage({type:'tasks.snapshot',force:true});
    assert.ok(failed.error);
    assert.deepEqual(failed.items,result.items);
    assert.equal(failed.syncedAt,result.syncedAt);
  }
});


test('opening personal Tasks only reads cache even when missing, expired or offline', async () => {
  await connect();
  let count = fetches.length;
  const empty = await handleMessage({type:'tasks.snapshot'});
  assert.deepEqual(empty.items, []);
  assert.equal(empty.syncedAt, null);
  assert.equal(fetches.length, count);
  const scope = JSON.stringify([3, local.config.profile, local.config.projects]);
  const items = [{id:'cached', startDate:'2026-11-06'}];
  local.personalTaskCache = {scope, items, syncedAt:'2025-01-01T00:00:00Z', attemptedAt:'2025-01-01T00:00:00Z', error:null};
  delete session.token;
  const cached = await handleMessage({type:'tasks.snapshot'});
  assert.deepEqual(cached.items, items);
  assert.equal(cached.syncedAt, '2025-01-01T00:00:00Z');
  assert.equal(fetches.length, count);
  local.personalTaskCache.scope=JSON.stringify([2,local.config.profile,local.config.projects]);
  assert.deepEqual((await handleMessage({type:'tasks.snapshot'})).items, [], 'old path-only cache requires an explicit refresh');
  assert.equal(fetches.length, count);
  local.config.projects = [{url:'other/project', project:'Other'}];
  assert.deepEqual((await handleMessage({type:'tasks.snapshot'})).items, []);
  assert.equal(fetches.length, count);
});

test('immersive dashboard shows each result as it arrives and ignores superseded refreshes', async () => {
  const source = fs.readFileSync(new URL('../src/immersive.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('let refreshRun = 0;'), source.indexOf('function getTracked('));
  const shown = [], waiting = {}, nodes = {};
  const $ = id => nodes[id] ||= {disabled: false, classList: {add() {}, remove() {}}};
  const send = message => {
    if (message.type === 'snapshot.cached') return Promise.resolve({day: message.day, from: 'cache', name: 'Me', username: 'me', syncing: true, syncedAt: 'old'});
    if (message.type === 'settings') return Promise.resolve({config: {}});
    if (message.type === 'odoo.settings') return Promise.resolve({config: {enabled: true}, from: 'cache'});
    if (message.type === 'tasks.snapshot' && !message.force) return Promise.resolve({from: 'cache'});
    return new Promise((resolve, reject) => {waiting[`${message.type}:${message.day || ''}`] = {resolve, reject};});
  };
  const ui = new Function('$', 'send', 'shown', `
    let currentDay = '2026-10-01', currentSnapshot, currentTasksSnapshot, currentOdooSnapshot, currentSettings;
    const renderDailyGauge = data => shown.push(['hours', data.from, data.day, data.error]);
    const renderTasks = data => shown.push(['tasks', data.from]), renderOdoo = data => shown.push(['odoo', data.from]);
    const renderMonthlyKPI = () => {}, renderAllocation = () => {}, renderDailyReport = () => {}, renderTimelogsAndNotes = () => {};
    ${code}
    return {refreshAllData, go(day) {currentDay = day;}};
  `)($, send, shown);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  let pending = ui.refreshAllData(true);
  await settle();
  assert.deepEqual(shown.map(row => row.slice(0, 2)), [['hours', 'cache'], ['tasks', 'cache'], ['odoo', 'cache']]);
  assert.equal($('btn-generate-report').disabled, true);
  waiting['snapshot:2026-10-01'].resolve({day: '2026-10-01', from: 'gitlab', name: 'Me', username: 'me'});
  await settle();
  // Tasks and Odoo are still loading.
  assert.deepEqual(shown.at(-1).slice(0, 2), ['hours', 'gitlab']);
  assert.equal($('btn-generate-report').disabled, true);
  assert.equal($('chk-report-include-missing').disabled, true);
  waiting['tasks.snapshot:'].resolve({from: 'gitlab'});
  await settle();
  assert.deepEqual(shown.at(-1), ['tasks', 'gitlab']);
  assert.equal($('btn-generate-report').disabled, false);
  assert.equal($('chk-report-include-missing').disabled, false);
  waiting['odoo.refresh:'].resolve({from: 'odoo'});
  await pending;
  assert.deepEqual(shown.at(-1), ['odoo', 'odoo']);

  pending = ui.refreshAllData();
  await settle();
  waiting['snapshot:2026-10-01'].resolve({username: 'old', from: 'gitlab'});
  await pending;
  const oldProfile = waiting['user.profile:'];
  pending = ui.refreshAllData();
  await settle();
  ui.go('2026-10-02');
  const next = ui.refreshAllData();
  await settle();
  const count = shown.length;
  oldProfile.resolve({name: 'Old account'});
  await settle();
  assert.equal($('user-greeting').textContent, 'Xin chào, Me');
  waiting['snapshot:2026-10-01'].resolve({day: '2026-10-01', from: 'gitlab'});
  await pending;
  assert.equal(shown.length, count);
  waiting['snapshot:2026-10-02'].reject(new Error('Offline'));
  await next;
  assert.deepEqual(shown.at(-1), ['hours', 'cache', '2026-10-02', 'Offline']);
});

test('immersive note drafts and pending saves stay separate across rapid day changes', async () => {
  const source = fs.readFileSync(new URL('../src/immersive.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function showNote('), source.indexOf('// ===', source.indexOf('function showNote(')));
  const timers = new Set(), sent = [], nodes = {};
  const ui = new Function('$', 'send', 'setTimeout', 'clearTimeout', `
    const pendingNotes = new Map(), currentSnapshot = {profile: 'me', notes: {}};
    let currentDay;
    ${code}
    return {queueNoteSave, go(day) {currentDay = day; showNote(currentSnapshot);}};
  `)(id => nodes[id] ||= {}, async msg => {sent.push(msg); return {saved: true};},
    fn => {timers.add(fn); return fn;}, fn => timers.delete(fn));
  ui.go('2026-10-01');
  ui.queueNoteSave('first');
  ui.queueNoteSave('revised');
  ui.go('2026-10-02');
  ui.queueNoteSave('second');
  ui.go('2026-10-01');
  assert.equal(nodes['daily-note-text'].value, 'revised');
  for (const save of timers) await save();
  assert.deepEqual(sent.map(m => [m.day, m.text]), [['2026-10-01', 'revised'], ['2026-10-02', 'second']]);
  ui.go('2026-10-02');
  assert.equal(nodes['daily-note-text'].value, 'second');
});

test('open day breakdown refreshes totals without replacing the note draft', () => {
  const source = fs.readFileSync(new URL('../src/popup.js', import.meta.url), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const nodes = {};
  const $ = id => nodes[id] ||= {style: {}, replaceChildren() {}, appendChild() {}};
  const refresh = new Function('$', `
    const document = {createElement: () => ({})};
    const t = String, shortDay = String, fullDayLabel = String, formatHours = String;
    const getTracked = item => item, updateNoteStatus = () => {}, updateModalState = () => {};
    const noteDrafts = new Map([['me|2026-10-01', 'draft']]);
    let currentBreakdownScope = 'day', currentBreakdownDate = null, noteDay, snapshot;
    ${section('function renderDayNote(', 'function updateNoteStatus(')}
    ${section('function openBreakdownModal(', "for (const kind of ['work', 'leave'])")}
    return total => {
      snapshot = {profile: 'me', date: '2026-10-01', day: {total, work: total, leave: 0}};
      ${section("if (currentBreakdownScope && !", '// Top Work Hours Metrics')}
    };
  `)($);
  refresh(5);
  assert.equal($('breakdown-total-val').textContent, '5');
  refresh(8);
  assert.equal($('breakdown-total-val').textContent, '8');
  assert.equal($('day-note').value, 'draft');
});

test('Excel counts unique local-month Task reopens across pages and discards partial history on error', async () => {
  await connect();
  const original = globalThis.fetch;
  const pages = [];
  const event = (id, created_at, state = 'opened') => ({id, created_at, state});
  const first = event(1, '2026-09-30T17:00:00Z');
  let offline = false;
  globalThis.fetch = async (url, options) => {
    if (!url.includes('/resource_state_events?')) return original(url, options);
    pages.push(url);
    if (url.endsWith('page=1')) return {
      ok: true, headers: new Headers({'X-Next-Page': '2'}),
      json: async () => [first, event(2, '2026-10-02T00:00:00Z', 'closed'), event(3, '2026-09-30T16:59:59Z')],
    };
    if (offline) return {ok: false, status: 403};
    return {ok: true, headers: new Headers(), json: async () =>
      [first, event(4, '2026-10-31T16:59:59Z', 'reopened'), event(5, '2026-10-31T17:00:00Z')]};
  };
  const report = async () => {
    replyPages.push(page([log('a', '2026-10-01T01:00:00Z'), log('b', '2026-10-02T01:00:00Z')]));
    return (await handleMessage({type: 'export_excel_data', day, force: true})).projectBlocks[0].tasks[0];
  };
  try {
    assert.equal((await report())['Reopen count'], 2);
    assert.deepEqual(pages, [1, 2].map(n =>
      `${config.url}/api/v4/projects/group%2Fa/issues/12/resource_state_events?per_page=100&page=${n}`));
    offline = true;
    const fallback = await report();
    assert.equal(fallback['Reopen count'], 0);
    assert.equal(fallback.Estimate, '4.50');
    assert.equal(session.reportDataCache, undefined);
  } finally {globalThis.fetch = original;}
});
