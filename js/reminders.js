// Reminders: pure scheduling logic. A reminder is the player's own nudge for a task (no consequence, unlike a deadline).
//   once   { kind:'once',   at:'2026-12-04T17:30:00.000Z' }       for Main / Milestone / Side quests
//   daily  { kind:'daily',  time:'07:30' }                         for Daily quests
//   weekly { kind:'weekly', day:1, time:'07:30' }  (0 = Sunday)    for Weekly quests
// All times are the device's local clock. Nothing here touches the DOM or the database.
import { periodKeyFor, RECURRING } from './gameLogic.js';

export const MINUTE = 60000, HOUR = 3600000, DAY = 86400000;
export const SNOOZE_MS = 10 * MINUTE;
export const CATCH_UP_MS = 12 * HOUR;          // a reminder older than this is dropped quietly instead of popping up late
const KIND_FOR_TYPE = { main: 'once', milestone: 'once', side: 'once', daily: 'daily', weekly: 'weekly' };
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const kindForType = (type) => KIND_FOR_TYPE[type] || null;

// Returns a clean reminder object (or null for "no reminder"); throws a readable Error for bad input.
export function validateReminder({ type, reminder, nowMs }) {
  if (reminder === null || reminder === undefined) return null;
  const kind = kindForType(type);
  if (!kind || reminder.kind !== kind) throw new Error('That reminder type does not fit this kind of quest.');
  const base = { setAt: new Date(nowMs).toISOString(), lastFiredAt: null, snoozedUntil: null };
  if (kind === 'once') {
    const t = Date.parse(reminder.at);
    if (Number.isNaN(t)) throw new Error('That reminder is not a valid date and time.');
    if (t < nowMs + MINUTE) throw new Error('Pick a reminder time that is at least a minute from now.');
    return { kind, at: new Date(t).toISOString(), ...base };
  }
  if (!TIME_RE.test(reminder.time || '')) throw new Error('Pick a reminder time like 07:30.');
  if (kind === 'daily') return { kind, time: reminder.time, ...base };
  if (!Number.isInteger(reminder.day) || reminder.day < 0 || reminder.day > 6) throw new Error('Pick a day of the week for the reminder.');
  return { kind, day: reminder.day, time: reminder.time, ...base };
}

const atTime = (date, time) => { const [h, m] = time.split(':').map(Number); const d = new Date(date); d.setHours(h, m, 0, 0); return d; };

// Latest occurrence at or before `nowMs` (null if none yet).
export function prevOccurrenceMs(r, nowMs) {
  if (r.kind === 'once') return Date.parse(r.at) <= nowMs ? Date.parse(r.at) : null;
  const now = new Date(nowMs);
  for (let back = 0; back <= 7; back++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    if (r.kind === 'weekly' && day.getDay() !== r.day) continue;
    const t = atTime(day, r.time).getTime();
    if (t <= nowMs) return t;
  }
  return null;
}

// Next occurrence strictly after `afterMs` (null when a one-time reminder has passed).
export function nextOccurrenceMs(r, afterMs) {
  if (r.kind === 'once') return Date.parse(r.at) > afterMs ? Date.parse(r.at) : null;
  const now = new Date(afterMs);
  for (let ahead = 0; ahead <= 8; ahead++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead);
    if (r.kind === 'weekly' && day.getDay() !== r.day) continue;
    const t = atTime(day, r.time).getTime();
    if (t > afterMs) return t;
  }
  return null;
}

// Which reminders need attention right now, and what to do with each:
//   fire  = show it (notification and in-app)    quiet = Rest mode: swallow it    stale = too old to be useful: drop it
export function dueReminders({ quests, completions, nowMs, mode }) {
  const out = [];
  for (const q of quests) {
    const r = q.reminder;
    if (!r || q.status !== 'active') continue;
    const fired = r.lastFiredAt ? Date.parse(r.lastFiredAt) : 0, setAt = Date.parse(r.setAt) || 0;
    let due = null;
    if (r.snoozedUntil && Date.parse(r.snoozedUntil) <= nowMs) due = Date.parse(r.snoozedUntil);       // a snooze that has run out
    else if (!r.snoozedUntil) { const prev = prevOccurrenceMs(r, nowMs); if (prev !== null && prev > fired && prev > setAt) due = prev; }
    if (due === null) continue;
    if (RECURRING.has(q.type) && completions.some((c) => c.questId === q.id && c.periodKey === periodKeyFor(q.type, new Date(due)))) { out.push({ questId: q.id, title: q.title, occurrenceMs: due, action: 'quiet', reason: 'done' }); continue; }
    const action = mode === 'rest' ? 'quiet' : nowMs - due > CATCH_UP_MS ? 'stale' : 'fire';
    out.push({ questId: q.id, title: q.title, occurrenceMs: due, action, reason: action === 'quiet' ? 'rest' : undefined });
  }
  return out;
}

const two = (n) => String(n).padStart(2, '0');
export function describeReminder(r) {
  if (!r) return '';
  if (r.kind === 'daily') return `Every day at ${r.time}`;
  if (r.kind === 'weekly') return `Every ${DAY_NAMES[r.day]} at ${r.time}`;
  const d = new Date(r.at);
  return `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} at ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// ---- phone alarm and calendar ---------------------------------------------------------------------------------
// Opens the Clock app on Android with the alarm pre-filled (a web page cannot ring on its own when closed).
export function alarmIntentUrl({ hour, minute, label }) {
  return `intent:#Intent;action=android.intent.action.SET_ALARM;i.android.intent.extra.alarm.HOUR=${hour};i.android.intent.extra.alarm.MINUTES=${minute};S.android.intent.extra.alarm.MESSAGE=${encodeURIComponent(label)};end`;
}

const icsEscape = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const RRULE_DAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

// A calendar file with an alert at the start time; works on Android and iPhone. Repeats for daily/weekly reminders.
export function icsFor(quest, nowMs, uidSuffix = '') {
  const r = quest.reminder, first = nextOccurrenceMs(r, nowMs);
  if (first === null) return null;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Life RPG//Reminders//EN', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:liferpg-${quest.id}${uidSuffix}@liferpg`, `DTSTAMP:${icsStamp(nowMs)}`, `DTSTART:${icsStamp(first)}`, `DTEND:${icsStamp(first + 15 * MINUTE)}`,
    `SUMMARY:${icsEscape('Life RPG: ' + quest.title)}`, `DESCRIPTION:${icsEscape(quest.finishCondition || 'Time for your quest.')}`];
  if (r.kind === 'daily') lines.push('RRULE:FREQ=DAILY');
  if (r.kind === 'weekly') lines.push(`RRULE:FREQ=WEEKLY;BYDAY=${RRULE_DAY[r.day]}`);
  lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(quest.title)}`, 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
