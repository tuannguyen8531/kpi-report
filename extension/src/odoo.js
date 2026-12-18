import {today, parseDay, addDays} from './core.js';

const C0 = '0ab8a6d6d63f144d3b8fba1a4cb9cea3';
const C1 = '35df22242fdfcdbef6a479b5793bad624a4de1219ff2aa19d3f9dafcd178836b';
export const ENTRY_SIZE = 10;
export const ODOO_TIMES = ['08:30', '12:00', '13:30', '18:00'];
export const AUTO_JITTER_MINUTES = 5;

export function attendanceOffsetMs(config, day, slot) {
  if (!config?.autoAttendance) return 0;
  const seed = config.autoJitterSeed ?? 0;
  let h = 2166136261;
  const input = `${seed}|${day}|${slot}`;
  for (let i = 0; i < input.length; i++) h = Math.imul(h ^ input.charCodeAt(i), 16777619);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  const span = AUTO_JITTER_MINUTES * 60;
  return (((h >>> 0) % (span * 2 + 1)) - span) * 1000;
}

export function attendanceDeadlines(config, day) {
  const dayStart = Date.parse(`${day}T00:00:00`);
  const dayEnd = Date.parse(`${day}T23:59:59`);
  const base = config.times.map((time) => Date.parse(`${day}T${time}:00`));
  return base.map((ts, slot) => {
    const min = slot === 0 ? dayStart : Math.ceil((base[slot - 1] + ts) / 2);
    const max = slot === base.length - 1 ? dayEnd : Math.floor((ts + base[slot + 1]) / 2) - 1000;
    return Math.min(max, Math.max(min, ts + attendanceOffsetMs(config, day, slot)));
  });
}

export function validateOdooConfig(input) {
  const address = String(input.url || '').trim();
  if (!address) throw new Error('Enter your Odoo server URL.');
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['/', '/web', '/web/'].includes(url.pathname)) {
    throw new Error('Use the HTTPS Odoo server URL, without query parameters.');
  }
  const times = input.times || ODOO_TIMES;
  if (!Array.isArray(times) || times.length !== 4 || times.some((time, i) =>
    typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || (i > 0 && time <= times[i - 1]))) {
    throw new Error('Enter four attendance reminder times in chronological order.');
  }
  return {url: url.origin, enabled: true, reminders: input.reminders === true, autoAttendance: input.autoAttendance === true, times};
}

export function formatHoursMinutes(hours) {
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) return '—';
  const minutes = Math.round(hours * 60);
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

export function parseAttendance(data, now = new Date()) {
  if (!data?.id) throw new Error('no_employee');
  if (!['checked_in', 'checked_out'].includes(data.attendance_state)) throw new Error('unavailable');
  const timestamps = {};
  for (const field of ['last_check_in', 'last_check_out']) {
    timestamps[field] = null;
    if (!data[field]) continue;
    // Odoo serializes Datetime values in UTC, without a timezone suffix.
    const value = data[field];
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)) throw new Error('unavailable');
    parseDay(value.slice(0, 10));
    const parsed = new Date(value.replace(' ', 'T') + 'Z');
    if (!Number.isFinite(parsed.getTime()) || parsed.getTime() > now.getTime()) throw new Error('unavailable');
    timestamps[field] = parsed.toISOString();
  }
  const {last_check_in: lastCheckIn, last_check_out: lastCheckOut} = timestamps;
  if (data.attendance_state === 'checked_in' && !lastCheckIn) throw new Error('unavailable');
  const workedToday = lastCheckIn && today(new Date(lastCheckIn)) === today(now);
  return {
    employeeId: data.id, lastCheckIn, lastCheckOut,
    hoursToday: typeof data.hours_today === 'number' && Number.isFinite(data.hours_today) && data.hours_today >= 0 ? data.hours_today : null,
    state: data.attendance_state === 'checked_in' ? 'checked_in' : workedToday ? 'checked_out' : 'not_today',
    checkedAt: now.toISOString(), error: null,
  };
}

export function nextAttendanceReminder(config, now = new Date(), completedSlots = []) {
  if (!config.enabled || (!config.reminders && !config.autoAttendance)) return null;
  for (let offset = 0; offset < 8; offset++) {
    const day = addDays(today(now), offset), weekday = parseDay(day).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const checks = attendanceDeadlines(config, day).flatMap((start, slot) => {
      if (offset === 0 && completedSlots.includes(slot)) return [];
      return [0, 10, 20, 30].map((minutes) => start + minutes * 60000);
    }).sort((a, b) => a - b);
    for (const when of checks) {
      if (when > now.getTime()) return when;
    }
  }
  return null;
}

async function attendanceRequest(config, route, now, request) {
  const started = Date.now();
  const response = await request(`${config.url}/hr_attendance/${route}`, {
    method: 'POST', credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', method: 'call', params: {}, id: 1}),
  });
  if ([401, 403].includes(response.status)) throw new Error('login_required');
  if (!response.ok) throw new Error('unavailable');
  const payload = await response.json();
  if (payload.error) {
    const name = String(payload.error.data?.name || '');
    throw new Error(/SessionExpired|AccessDenied/.test(name) || payload.error.code === 100 ? 'login_required' : 'unavailable');
  }
  const result = payload.result;
  let data = parseAttendance({...result, last_check_out: result?.last_check_out || result?.attendance?.check_out}, new Date(now.getTime() + Date.now() - started));
  if (data.state === 'checked_out' && !data.lastCheckOut) {
    try {
      // Odoo 17's user data omits checkout; read the matching attendance record.
      const checkoutResponse = await request(`${config.url}/web/dataset/call_kw/hr.attendance/search_read`, {
        method: 'POST', credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', method: 'call', params: {
          model: 'hr.attendance', method: 'search_read', args: [],
          kwargs: {domain: [['employee_id', '=', data.employeeId], ['check_in', '=', result.last_check_in]], fields: ['check_out'], limit: 1},
        }, id: 1}),
      });
      if (checkoutResponse.ok) {
        const checkout = await checkoutResponse.json();
        if (!checkout.error && checkout.result?.[0]?.check_out) {
          data = parseAttendance({...result, last_check_out: checkout.result[0].check_out}, new Date(now.getTime() + Date.now() - started));
        }
      }
    } catch {
      // Keep attendance available when the account cannot read attendance records.
    }
  }
  return data;
}

export function readAttendance(config, now = new Date(), request = fetch) {
  return attendanceRequest(config, 'attendance_user_data', now, request);
}

export function changeAttendance(config, now = new Date(), request = fetch) {
  return attendanceRequest(config, 'systray_check_in_out', now, request);
}

// Include the entire +30 minute mark so alarm and network delays do not drop the final reminder.
export function attendanceWindow(config, now = new Date()) {
  if (!config.enabled || (!config.reminders && !config.autoAttendance)) return null;
  const day = today(now), weekday = parseDay(day).getUTCDay();
  if (weekday === 0 || weekday === 6) return null;
  const deadlines = attendanceDeadlines(config, day);
  let slot = -1;
  deadlines.forEach((deadline, index) => {if (now.getTime() >= deadline) slot = index;});
  return slot < 0 || now.getTime() >= deadlines[slot] + 31 * 60000 ? null : slot;
}

export function attendanceReminder(config, data, now = new Date()) {
  if (data.error || !data.employeeId || today(new Date(data.checkedAt)) !== today(now)) return null;
  const slot = attendanceWindow(config, now);
  if (slot === null) return null;
  if (slot % 2 === 1) return data.state === 'checked_in' ? slot : null;
  const day = today(now);
  const deadlines = attendanceDeadlines(config, day);
  const windowStart = slot === 0 ? Date.parse(`${day}T00:00:00`) : deadlines[slot - 1];
  return data.lastCheckIn && Date.parse(data.lastCheckIn) >= windowStart ? null : slot;
}

export async function verifyAttendanceCode(text) {
  if (typeof text !== 'string' || text.length !== ENTRY_SIZE) return false;
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(text), 'PBKDF2', false, ['deriveBits']);
  const seed = Uint8Array.from(C0.match(/../g), byte => parseInt(byte, 16));
  const result = await crypto.subtle.deriveBits({name: 'PBKDF2', hash: 'SHA-256', salt: seed, iterations: 600000}, material, 256);
  const reference = Uint8Array.from(C1.match(/../g), byte => parseInt(byte, 16));
  let mismatch = 0;
  new Uint8Array(result).forEach((byte, i) => {mismatch |= byte ^ reference[i];});
  return mismatch === 0;
}
