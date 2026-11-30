import { query } from '../db/connection.js';
import { getArchivedTutorMetrics } from './tutorArchivedSheetService.js';
import { getCompletedStudentIdsForMonth } from './lessonCompletionService.js';
import { isSatisfactionEligibleStudent, normalizeStudentId } from './tutorSatisfactionService.js';

export async function getHistoricalTutorDenominators(year, month) {
  const yearMonth = `${year}-${String(month).padStart(2, '0')}`;
  const { rows: [schema] } = await query(`SELECT
    to_regclass('public.action_point_monthly_snapshots') IS NOT NULL AS has_month_end,
    to_regclass('public.tutor_monthly_snapshots') IS NOT NULL AS has_closed_month`);
  if (schema.has_closed_month) {
    const { rows: [closed] } = await query('SELECT payload FROM tutor_monthly_snapshots WHERE year_month = $1', [yearMonth]);
    if (closed) return closed.payload;
  }
  const students = schema.has_month_end
    ? (await query(`
      SELECT student_id, homeroom_tutor, status, contract_plan
      FROM action_point_monthly_snapshots
      WHERE year_month = $1
    `, [yearMonth])).rows
    : [];

  if (students.length === 0) {
    // 全体人数も保存している週次記録で、26日以降のレッスン実施考慮を確認できる。
    const { rows } = await query(`
      SELECT DISTINCT ON (tutor_notion_name) tutor_notion_name,
        CASE WHEN EXTRACT(DAY FROM snapshot_date) >= 26 AND overall_active_student_count IS NOT NULL
          THEN active_student_count END AS lesson_count,
        COALESCE(overall_active_student_count,
          CASE WHEN EXTRACT(DAY FROM snapshot_date) <= 25 THEN active_student_count END) AS overall_count
      FROM tutor_weekly_snapshots
      WHERE year_month = $1
      ORDER BY tutor_notion_name, snapshot_date DESC
    `, [`${year}/${month}`]);
    const archivedByName = await getArchivedTutorMetrics(year, month);
    return {
      ...(Object.keys(archivedByName).length ? { archivedByName } : {}),
      source: rows.length ? 'weekly' : null,
      byTutor: Object.fromEntries(rows.map(row => [row.tutor_notion_name, {
        lesson: row.lesson_count,
        overall: row.overall_count
      }]))
    };
  }

  let completed = null;
  try {
    const result = await getCompletedStudentIdsForMonth(yearMonth);
    completed = new Set(result.completedStudentIds);
  } catch {
    console.error('[Tutor Satisfaction] Historical lesson completion unavailable');
  }

  const byTutor = Object.create(null);
  for (const student of students) {
    if (!student.homeroom_tutor || !isSatisfactionEligibleStudent(student)) continue;
    const counts = byTutor[student.homeroom_tutor] ??= { overall: 0, lesson: completed ? 0 : null };
    counts.overall++;
    if (completed?.has(normalizeStudentId(student.student_id))) counts.lesson++;
  }
  return { source: 'month-end', lessonAvailable: completed !== null, byTutor };
}
