import { readFile } from 'node:fs/promises';
import { lessonMonth } from './reviewedHandover.js';
import { notificationHolds } from './bookingNotificationService.js';
import { readStudentHolds } from './rosterHolds.js';
import { readCutover } from './rosterCutover.js';

export function lessonDay(value) {
  const month = lessonMonth(value);
  if (!month) return null;
  if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return new Date(Date.parse(value) + 9 * 3600000).toISOString().slice(0,10);
  return month + '-' + value.split(/[-/ T]/)[2].padStart(2,'0');
}

function slot(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(Math.round((value % 1) * 86400000)).toISOString().slice(11,16);
  }
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value);
  return match ? match[1].padStart(2,'0') + ':' + match[2] : null;
}

// A series UID can survive in the database after GAS starts suffixing each instance.
// Only migrate the same student's exact slot, preserving its lesson row and references.
export async function migrateSeriesSlot(client, lesson) {
  const match = /^(.+)#(\d{13})$/.exec(lesson.calendar_event_id);
  if (!match) return;
  const day = lessonDay(lesson.lesson_date), time = slot(lesson.lesson_time);
  if (!day || !time || Date.parse(day + 'T' + time + ':00+09:00') !== Number(match[2]))
    throw Error('Inconsistent occurrence timestamp');
  await client.query(`UPDATE lessons SET calendar_event_id=$1
    WHERE calendar_event_id=$2 AND student_id=$3
      AND lesson_date::date=$4::date AND left(lesson_time::text,5)=$5`,
    [lesson.calendar_event_id,match[1],lesson.student_id,day,time]);
}

// Old sheets used one Google UID for the whole series, including reschedules.
export function reconcileOccurrences(rows, cancellations, corrections = [], tutors = [], existing = new Set()) {
  const removed = new Map();
  for (const c of cancellations) {
    const key = c.id + '/' + c.day;
    if (!removed.has(key)) removed.set(key, new Set());
    removed.get(key).add(c.slot);
  }
  const accepted = new Map(), ambiguous = new Set(), corrected = new Set();
  for (const row of rows) {
    // An observer's calendar can have a different UID from the actual booking.
    const title = String(row.title ?? '').normalize('NFKC').trim();
    if (/^仮\s*[)】\]]/.test(title) && title.includes('同席')) continue;
    const id = row.calendar_event_id, day = lessonDay(row.lesson_date);
    if (!id || !day) continue;
    // A reschedule must not release a booking awaiting identity confirmation.
    const series = id.replace(/#\d{13}$/, '');
    if (corrections.some(c => c.hold === true && (c.event === id || c.event === series) &&
        c.from === row.student_id)) continue;
    const cancelled = removed.get(id + '/' + day);
    const legacy = series !== id && removed.get(series + '/' + day);
    const time = slot(row.lesson_time);
    if (legacy && (!time || legacy.has(null) || legacy.has(time))) continue;
    if (cancelled && (!time || cancelled.has(null) || cancelled.has(time))) continue;
    const matches = corrections.filter(c => c.event === id && c.date === day &&
      c.time === time && c.from === row.student_id);
    let lesson = row;
    if (matches.length) {
      const c = matches[0];
      const owners = tutors.filter(t => t.employee_id === c.employee && t.email &&
        t.email.toLowerCase() === row.tutor_email?.toLowerCase());
      if (matches.length !== 1 || owners.length !== 1) throw Error('Invalid reviewed lesson');
      if (c.reminderOnly === true) {
        if (c.to || !owners[0].tutor_name?.trim()) throw Error('Invalid reminder assignment');
        lesson = { ...row, reminderTutor:owners[0].tutor_name.trim() };
      } else {
        if (!c.to) throw Error('Invalid reviewed lesson');
        lesson = { ...row, student_id:c.to };
        corrected.add(id);
      }
    }
    const previous = accepted.get(id);
    if (previous && (previous.student_id !== lesson.student_id ||
        previous.tutor_email !== lesson.tutor_email || lessonDay(previous.lesson_date) !== day ||
        previous.lesson_time !== lesson.lesson_time)) ambiguous.add(id);
    else accepted.set(id, lesson);
  }
  // Conflicting legacy rows need a fresh calendar sync. Never select by row order.
  for (const id of ambiguous) accepted.delete(id);
  // A booking can exist twice with different UIDs. Prefer the original student
  // number, then the already imported UID so a replay keeps the same database key.
  const slots = new Map();
  const priority = id => (corrected.has(id) ? 2 : 0) + (existing.has(id) ? 0 : 1);
  for (const [id, row] of accepted) {
    const time = slot(row.lesson_time);
    const key = time && row.tutor_email
      ? JSON.stringify([row.student_id, row.tutor_email.toLowerCase(), lessonDay(row.lesson_date), time])
      : id;
    const previous = slots.get(key)?.calendar_event_id;
    if (!previous || priority(id) < priority(previous) ||
        (priority(id) === priority(previous) && id < previous)) slots.set(key, row);
  }
  return { lessons:[...slots.values()], ambiguous, corrected };
}

export async function loadOccurrences(sheets, spreadsheetId, lessons, query) {
  const tab = "'削除されたレッスンデータ'!";
  const { data } = await sheets.spreadsheets.values.batchGet({
    spreadsheetId, valueRenderOption:'UNFORMATTED_VALUE', ranges:['A2:A','E2:E','J2:J','L2:L'].map(r => tab+r)
  });
  if (data.valueRanges?.length !== 4) throw Error('Incomplete cancellation history');
  const [ids, dates, times, reasons] = data.valueRanges.map(r => r.values ?? []);
  const cancellations = [];
  for (const [i, row] of reasons.entries()) {
    if (row[0]?.trim() !== 'カレンダーから削除') continue;
    const id = ids[i]?.[0]?.trim(), date = dates[i]?.[0];
    const day = typeof date === 'number'
      ? new Date((Math.floor(date)-25569)*86400000).toISOString().slice(0,10)
      : lessonDay(date);
    if (!id || !day || id.length > 255 || id.includes('\0')) throw Error('Invalid cancellation');
    cancellations.push({ id, day, slot:slot(times[i]?.[0]) });
  }
  const file = process.env.REVIEWED_LESSONS_FILE;
  const corrections = file ? JSON.parse(await readFile(file,'utf8')) : [];
  const tutors = corrections.length ? (await query('SELECT employee_id,email,tutor_name FROM tutors')).rows : [];
  const existing = new Set((await query(
    'SELECT calendar_event_id FROM lessons WHERE calendar_event_id = ANY($1::text[])',
    [lessons.map(x => x.calendar_event_id)]
  )).rows.map(x => x.calendar_event_id));
  const result = reconcileOccurrences(lessons,cancellations,corrections,tutors,existing);
  // Sheet-based reminders can resolve a Discord address without loading the student from SQL.
  if (process.env.ROSTER_CUTOVER_FILE || process.env.ROSTER_CUTOVER_SHA256) {
    const baseline = readStudentHolds(await readFile(process.env.ROSTER_STUDENT_HOLDS_CSV, 'utf8'));
    const decisions = await readCutover(process.env, baseline);
    result.lessons = excludeArchivedLessons(result.lessons, decisions);
  }
  return { ...result, cancellations };
}

export function excludeArchivedLessons(lessons, decisions) {
  const archived = new Set(decisions.rows.filter(r => r.action === 'archive').map(r => r.id));
  return lessons.filter(row => !archived.has(String(row.student_id ?? '').trim().toUpperCase()));
}

export function reminderCandidates(lessons, routes, holds = notificationHolds()) {
  return lessons.flatMap(lesson => {
    if (/^所属生(?:面談|MTG)(?:\s|\(|$)/i.test(String(lesson.title ?? '').normalize('NFKC').trim())) return [];
    if (holds.has(lesson.student_id.trim().toUpperCase())) return [];
    const assigned = routes.calendarFor(lesson);
    if (lesson.reminderTutor && assigned === undefined)
      return [{ ...lesson, tutor_name:lesson.reminderTutor }];
    if (assigned === undefined) return [lesson];
    if (!assigned?.tutor_name || assigned.email.toLowerCase() !== lesson.tutor_email?.toLowerCase()) return [];
    return [{ ...lesson, tutor_name:assigned.tutor_name }];
  });
}
