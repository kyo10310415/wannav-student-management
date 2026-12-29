import { readFile } from 'node:fs/promises';
import { readStudentHolds } from './rosterHolds.js';
import { lessonMonth } from './reviewedHandover.js';

export function monthlyCalendars(rows) {
  const byStudent = new Map();
  for (const row of rows) {
    if (!byStudent.has(row.student_id)) byStudent.set(row.student_id, []);
    byStudent.get(row.student_id).push(row);
  }
  for (const history of byStudent.values()) history.sort((a,b) => b.month.localeCompare(a.month));
  return {
    calendarFor(lesson) {
      const history = byStudent.get(lesson.student_id);
      if (!history) return;
      const month = lessonMonth(lesson.lesson_date);
      if (!month) return null;
      const target = history.find(row => row.month <= month);
      if (!target) return;
      // null blocks an ambiguous destination. Only undefined permits the normal calendar.
      if (!target.email || (target.month !== month && !target.confirmed)) return null;
      return { email: target.email, tutor_name: target.tutor_name, handover: true };
    }
  };
}

// Only an unambiguous active Tutor with a unique calendar can supply a fallback.
export const handoverCalendarsSql = `
  WITH candidates AS (
    SELECT t.*, COUNT(*) OVER (PARTITION BY t.tutor_name) AS names,
      COUNT(*) OVER (PARTITION BY LOWER(TRIM(t.email))) AS calendars
    FROM tutors t
  )
  SELECT h.student_id, t.email
  FROM handover_assignments h
  JOIN candidates t ON t.tutor_name = h.handover_tutor_name
  WHERE TRIM(h.handover_tutor_name) <> '' AND TRIM(t.email) <> ''
    AND t.names = 1 AND t.calendars = 1 AND t.status = 'アクティブ'
    AND t.job_type LIKE '%Tutor%'
    AND EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER(t.email)
      AND COALESCE(u.job_title, '') <> '契約解除')`;

export function addHandoverCalendars(current, students, assignments, holds) {
  const known = new Set(students.map(s => s.student_id));
  const unique = new Map();
  for (const { student_id: id, email } of assignments) {
    if (!id || !known.has(id) || current.has(id) || holds.has(id.trim().toUpperCase())) continue;
    unique.set(id, unique.has(id) ? null : email?.trim().toLowerCase());
  }
  for (const [id, email] of unique) {
    if (email) current.set(id, { email, handover: true });
  }
}

export async function loadHandoverCalendars(query, current, students, env) {
  if (env.BOOKING_HANDOVER_BY_MONTH === 'true') {
    const { rows } = await query(`
      SELECT r.student_id, to_char(r.effective_month, 'YYYY-MM') AS month,
             r.email, r.tutor_name, (r.notion_name = s.homeroom_tutor) AS confirmed
      FROM booking_handover_routes r JOIN students s ON s.student_id = r.student_id`);
    return monthlyCalendars(rows);
  }
  const holds = readStudentHolds(await readFile(env.ROSTER_STUDENT_HOLDS_CSV, 'utf8'));
  if (env.ROSTER_DIRECT_SYNC === 'true') {
    const verified = await query('SELECT student_id FROM roster_student_links WHERE review_reason IS NULL');
    const ids = new Set(verified.rows.map(s => s.student_id));
    students = students.filter(s => ids.has(s.student_id));
  }
  const { rows } = await query(handoverCalendarsSql);
  addHandoverCalendars(current, students, rows, holds);
}
