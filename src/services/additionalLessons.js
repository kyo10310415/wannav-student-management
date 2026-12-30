import { createHash } from 'node:crypto';
import { getClient } from '../db/connection.js';
import { getSheets } from './sheetsService.js';
import { normalizeStudentId } from './tutorSatisfactionService.js';

function sheetDate(value) {
  const parts = String(value ?? '').trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/);
  if (!parts) return null;
  const date = [parts[1], parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join('-');
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}

export function parseRequests(rows) {
  const seen = new Set();
  return rows.filter(row => row[0]).map(row => {
    const student = normalizeStudentId(row[3]);
    const date = sheetDate(row[0]);
    const time = String(row[0]).split(' ')[1]?.padStart(8, '0') || '00:00:00';
    const stamp = date ? date + ' ' + time : String(row[0]);
    const key = createHash('sha256').update(JSON.stringify([stamp, student])).digest('hex');
    if (seen.has(key)) throw new Error('Duplicate additional lesson request');
    seen.add(key);
    return {
      key, stamp, student, date, deadline: sheetDate(row[13]),
      details: [2,3,4,5].map(i => row[i] || ''),
      paidOn: row[12] || '', deadlineText: row[13] || '', contactedOn: row[15] || ''
    };
  }).sort((a,b) => a.stamp.localeCompare(b.stamp));
}

export function matchRequests(requests, lessons, states, reports) {
  const used = new Set(states.map(s => s.event_id).filter(Boolean));
  const previous = new Map(states.map(s => [s.request_key, s]));
  const keyOf = r => normalizeStudentId(r.student_id) + ':' + r.lesson_date + ':' + (r.calendar_event_id||'');
  const corrected = new Set(reports.filter(r=>r.calendar_event_id && r.lesson_result && r.lesson_result!=='実施済み').map(keyOf));
  const completed = new Set(reports.filter(r=>!r.lesson_result || r.lesson_result==='実施済み').map(keyOf));
  const events = lessons.filter(l => l.calendar_event_id && l.title?.includes('追加'))
    .map(l => ({ id: l.calendar_event_id, student: normalizeStudentId(l.student_id), date: sheetDate(l.lesson_date) }))
    .filter(l => l.student && l.date).sort((a,b) => a.date.localeCompare(b.date));
  const byId = new Map(events.map(e => [e.id, e]));

  return requests.map(r => {
    const old = previous.get(r.key);
    let event;
    if (r.student && r.date && r.deadline) {
      const eligible = e => e && e.student === r.student && r.date <= e.date && e.date <= r.deadline;
      if (old?.event_id) {
        const current = byId.get(old.event_id);
        if (eligible(current)) event = current;
      } else if (!old?.booked) {
        event = events.find(e => !used.has(e.id) && eligible(e));
        if (event) used.add(event.id);
      }
    }
    // Reports may arrive after the event disappears from the rolling sheet.
    const lesson_date = event?.date ?? old?.lesson_date ?? null;
    return {
      request_key: r.key, event_id: event?.id ?? old?.event_id ?? null, lesson_date,
      booked: Boolean(old?.booked || event),
      completed: Boolean((old?.completed && !corrected.has(r.student + ':' + old.lesson_date + ':' + old.event_id)) || (lesson_date && r.deadline && r.date &&
        r.date <= lesson_date && lesson_date <= r.deadline && (completed.has(r.student + ':' + lesson_date + ':') ||
         completed.has(r.student + ':' + lesson_date + ':' + (event?.id ?? old?.event_id)))))
    };
  });
}

export function buildAdditionalLessonItems(requests, matches, students) {
  const tutors = new Map(students.map(s => [normalizeStudentId(s.student_id), s.homeroom_tutor]));
  return requests.map((r, i) => {
    const { lesson_date, booked, completed } = matches[i];
    const cells = [
      r.date?.replaceAll('-', '/') || '日付不明', ...r.details,
      lesson_date?.replaceAll('-', '/') || '', r.paidOn, r.deadlineText,
      tutors.get(r.student) || '', r.contactedOn
    ];
    return { key: r.key, cells, booked, completed };
  }).reverse();
}

async function fetchAdditionalBookings() {
  // The booking sheet may have data in row 1. Only fetch event ID, student, date and title.
  const { data } = await getSheets().spreadsheets.values.batchGet({
    spreadsheetId: process.env.GOOGLE_SHEET_ID,
    ranges: ["'レッスン予約データ'!A1:B", "'レッスン予約データ'!E1:F"]
  });
  const [ids, details] = data.valueRanges;
  return (ids.values || []).map(([calendar_event_id, student_id], i) => {
    const [lesson_date, title] = details.values?.[i] || [];
    return { calendar_event_id, student_id, lesson_date, title };
  }).filter(l => l.title?.includes('追加'));
}

// A missing or ambiguous timestamp must never make a historical request eligible.
export function isNewRequest(request, startedAt, now) {
  return Boolean(request.student && request.date && startedAt && now &&
    /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(request.stamp) &&
    request.stamp > startedAt && request.stamp <= now);
}

export function paidRequests(requests, cutoff) {
  return requests.filter(r => sheetDate(r.paidOn) && isNewRequest(r, cutoff?.started_at, cutoff?.now))
    .map(r => ({ request_key: r.key, student_id: r.student }));
}

async function synchronize() {
  const sheet = await getSheets().spreadsheets.values.get({
    spreadsheetId: '1ePXR97ZUTVDschhqYu7aCHPxN5KNShymcLCo7irqXFQ',
    range: "'追加レッスン'!A1:P"
  });
  const [header, ...rows] = sheet.data.values || [];
  if (header?.[0] !== 'タイムスタンプ' || header[3] !== '学籍番号' || header[12] !== '振込完了日' || header[13] !== '追加レッスン期日') {
    throw new Error('Unexpected additional lesson columns');
  }
  const requests = parseRequests(rows);
  let lessons = [];
  let warning = '';
  try {
    if (!process.env.GOOGLE_SHEET_ID) throw new Error('Missing booking sheet');
    lessons = await fetchAdditionalBookings();
  } catch {
    warning = '予約シートを取得できませんでした。保存済みの予約状況を表示しています。';
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const studentIds = [...new Set(requests.map(r => r.student).filter(Boolean))];
    const { rows: students } = await client.query(
      'SELECT student_id, homeroom_tutor FROM students WHERE student_id = ANY($1::text[])', [studentIds]);
    await client.query('LOCK TABLE additional_lesson_status IN SHARE ROW EXCLUSIVE MODE');
    const { rows: states } = await client.query(`
      SELECT request_key, event_id, to_char(lesson_date, 'YYYY-MM-DD') AS lesson_date,
             booked, completed FROM additional_lesson_status`);
    const dates = [...new Set([...states.map(s => s.lesson_date),
      ...lessons.map(l => sheetDate(l.lesson_date))].filter(Boolean))];
    const { rows: reports } = await client.query(`
      SELECT student_id, to_char(lesson_date, 'YYYY-MM-DD') AS lesson_date
      ${process.env.TUTOR_PORTAL_ENABLED==='true' || process.env.TUTOR_PORTAL_SCHEMA_READY==='true'
        ? ',calendar_event_id,lesson_result FROM tutor_portal.lesson_reports WHERE'
        : "FROM lesson_reports WHERE lesson_result = '実施済み' AND"} lesson_date = ANY($1::date[])`, [dates]);
    const matches = matchRequests(requests, lessons, states, reports);
    const { rows: [cutoff] } = await client.query(`
      SELECT to_char(started_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI:SS') AS started_at,
             to_char(NOW() AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI:SS') AS now
      FROM additional_lesson_notice_start WHERE singleton`);
    // Set once on INSERT; paid date edits and later syncs never promote old rows.
    matches.forEach((match, i) => {
      match.notice_eligible = isNewRequest(requests[i], cutoff?.started_at, cutoff?.now);
    });
    await client.query(`
      INSERT INTO additional_lesson_status AS s (request_key, event_id, lesson_date, booked, completed, notice_eligible)
      SELECT request_key, event_id, lesson_date, booked, completed, notice_eligible
      FROM jsonb_populate_recordset(NULL::additional_lesson_status, $1::jsonb)
      ON CONFLICT (request_key) DO UPDATE SET event_id = EXCLUDED.event_id,
        lesson_date = EXCLUDED.lesson_date, booked = EXCLUDED.booked, completed = EXCLUDED.completed
      WHERE (s.event_id, s.lesson_date, s.booked, s.completed) IS DISTINCT FROM
        (EXCLUDED.event_id, EXCLUDED.lesson_date, EXCLUDED.booked, EXCLUDED.completed)`, [JSON.stringify(matches)]);
    await client.query('COMMIT');
    return { warning, items: buildAdditionalLessonItems(requests, matches, students), paid: paidRequests(requests, cutoff) };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

let pending;
export function syncAdditionalLessons() {
  pending ??= synchronize().finally(() => { pending = null; });
  return pending;
}
