import { query } from '../db/connection.js';
import { TUTOR_MONTHLY_SNAPSHOT_SCHEMA } from '../db/tutor-monthly-snapshot-schema.js';
import { getHistoricalTutorDenominators } from './tutorSatisfactionHistoryService.js';
import { fetchSatisfactionFromCache } from './cacheService.js';
import { getCompletedStudentIdsForMonth } from './lessonCompletionService.js';
import { fetchAllWanamiUsageCounts } from './sheetsService.js';
import { getTutorMonthlyActivity } from './tutorMonthlyActivityService.js';
import { getBookingMonth } from './bookingNotificationService.js';
import {
  aggregateSatisfactionByTutorMonth, calculateSatisfactionMetricVariants,
  getActiveStudentsForTutor, getJstDateParts, getTutorSatisfactionMonthData, normalizeStudentId
} from './tutorSatisfactionService.js';

function summarizeProgress(students, now) {
  const today = getJstDateParts(now);
  let normal = 0, slow = 0, verySlow = 0;
  for (const student of students) {
    const start = new Date(student.lesson_start_date);
    if (!student.lesson_start_date || !student.lesson_progress || Number.isNaN(start.getTime())) continue;
    const date = getJstDateParts(start);
    const months = (today.year - date.year) * 12 + today.month - date.month
      + (today.day >= date.day ? 1 : 0) - (student.suspension_months || 0);
    if (months <= 0) continue;
    const rate = student.lesson_progress / (months * 2);
    if (rate >= 0.7) normal++;
    else if (rate >= 0.4) slow++;
    else verySlow++;
  }
  const count = students.length;
  if (!count) return { count: 0 };
  const slowRate = slow / count * 100;
  const verySlowRate = verySlow / count * 100;
  const combinedRate = (slow + verySlow) / count * 100;
  const color = slowRate >= 70 || verySlowRate >= 50 || combinedRate >= 80 ? 'bg-red-500'
    : slowRate >= 50 || verySlowRate >= 20 || combinedRate >= 50 ? 'bg-yellow-500' : 'bg-blue-500';
  return { count, color, normal, slow, verySlow, slowRate: slowRate.toFixed(1), verySlowRate: verySlowRate.toFixed(1) };
}

export function buildTutorMonthSnapshot({ tutors, students, satisfaction, completed, activity, usage = null, historyByMonth = {}, year, month, now }) {
  const monthKey = `${year}/${month}`;
  const byTutor = Object.create(null);
  const roster = [];
  const studentNames = new Map(students.map(student => [normalizeStudentId(student.student_id), student.name]));
  const chartMonths = Object.keys(historyByMonth).sort((left, right) => {
    const [ly, lm] = left.split('/').map(Number);
    const [ry, rm] = right.split('/').map(Number);
    return ly - ry || lm - rm;
  });
  for (const tutor of tutors) {
    const hidden = tutor.tutor_name === 'きょうへい先生';
    const monthData = hidden ? null : getTutorSatisfactionMonthData(satisfaction, tutor, monthKey);
    const variants = calculateSatisfactionMetricVariants({
      monthData, students, tutor, year, month, completedStudentIds: completed, referenceDate: now
    });
    const { lessonAdjusted: lesson, legacy: all } = variants;
    const activeStudents = getActiveStudentsForTutor(students, tutor);
    const bookingStudents = tutor.notion_name ? activeStudents : [];
    const unreserved = bookingStudents.flatMap(student => {
      const count = student.reservation_count ?? 0;
      return count < 2 ? [{ name: student.name || student.student_id, count }] : [];
    });
    roster.push({
      employee_id: tutor.employee_id,
      tutor_name: tutor.tutor_name,
      notion_name: tutor.notion_name,
      team: tutor.team,
      responsible_section: tutor.responsible_section,
      student_capacity: tutor.student_capacity
    });
    const responses = (monthData?.responses ?? []).map(response => {
      const studentId = normalizeStudentId(response.studentId);
      return {
        studentId,
        studentName: studentNames.get(studentId) || response.studentName || studentId || '生徒情報なし',
        timestamp: response.timestamp,
        score: response.score,
        reason: response.reason,
        empathy: response.empathy,
        advice: response.advice,
        clarity: response.clarity,
        approachability: response.approachability
      };
    });
    const chart = chartMonths.flatMap(key => {
      const history = historyByMonth[key];
      if (history?.source === 'closed-month') {
        const saved = Object.hasOwn(history.byTutor, tutor.employee_id) ? history.byTutor[tutor.employee_id] : null;
        const point = saved?.chart?.find(point => point.month === key);
        if (point) return [point];
        return saved?.average == null ? [] : [{
          month: key, satisfactionValue: saved.average * 10, count: saved.count,
          satisfactionScore: saved.lessonSatisfactionScore, allSatisfactionScore: saved.allSatisfactionScore
        }];
      }
      const monthData = getTutorSatisfactionMonthData(satisfaction, tutor, key);
      const sheet = history?.archivedByName?.[tutor.tutor_name];
      const satisfactionValue = sheet?.satisfactionValue ?? (monthData ? monthData.average * 10 : null);
      if (satisfactionValue === null) return [];
      const count = monthData?.count ?? null;
      const denominators = history?.byTutor?.[tutor.notion_name];
      const scoreFor = denominator => denominator == null || count == null ? null
        : denominator > 0 ? satisfactionValue * count / denominator : 0;
      return [{
        month: key, satisfactionValue, count,
        satisfactionScore: sheet?.lessonSatisfactionScore ?? scoreFor(denominators?.lesson),
        allSatisfactionScore: scoreFor(denominators?.overall)
      }];
    });
    if (monthData) chart.push({
      month: monthKey, satisfactionValue: lesson.satisfactionValue, count: lesson.satisfactionCount,
      satisfactionScore: lesson.satisfactionScore ?? (lesson.denominator === 0 ? 0 : null),
      allSatisfactionScore: all.satisfactionScore ?? (all.denominator === 0 ? 0 : null)
    });
    byTutor[tutor.employee_id] = {
      lesson: lesson.denominator,
      overall: all.denominator,
      average: monthData?.average ?? null,
      count: lesson.satisfactionCount,
      criteriaAverages: monthData?.criteriaAverages ?? null,
      responses,
      chart,
      lessonCollectionRate: lesson.collectionRate,
      lessonSatisfactionScore: lesson.satisfactionScore,
      allCollectionRate: all.collectionRate,
      allSatisfactionScore: all.satisfactionScore,
      booking: { total: bookingStudents.length, unreserved },
      progress: summarizeProgress(activeStudents, now),
      wanamiUsage: usage === null ? null : activeStudents.reduce((sum, student) =>
        sum + (Object.hasOwn(usage, student.student_id) ? usage[student.student_id] : 0), 0)
    };
  }

  function summarize(group) {
    const sectionCounts = { Pro: 0, A: 0, B: 0, C: 0, unset: 0 };
    const sectionStudents = { ...sectionCounts };
    const surveyed = [];
    for (const tutor of group) {
      const section = Object.hasOwn(sectionCounts, tutor.responsible_section) ? tutor.responsible_section : 'unset';
      const record = byTutor[tutor.employee_id];
      sectionCounts[section]++;
      sectionStudents[section] += record.overall;
      if (record.average !== null && (record.lesson > 0 || record.overall > 0)) surveyed.push(record);
    }
    const formatted = (sum, count) => count > 0 ? (sum / count).toFixed(2) : '-';
    const rates = (denominator, score) => {
      const records = surveyed.filter(record => record[denominator] > 0);
      return [
        formatted(records.reduce((sum, record) => sum + record.count * 100, 0),
          records.reduce((sum, record) => sum + record[denominator], 0)),
        formatted(records.reduce((sum, record) => sum + record[score], 0), records.length)
      ];
    };
    const [lessonCollectionRate, lessonSatisfactionScore] = rates('lesson', 'lessonSatisfactionScore');
    const [allCollectionRate, allSatisfactionScore] = rates('overall', 'allSatisfactionScore');
    return {
      tutorCount: group.length, sectionCounts, sectionStudents,
      satisfaction: formatted(surveyed.reduce((sum, record) => sum + record.average * 10, 0), surveyed.length),
      lessonCollectionRate, lessonSatisfactionScore, allCollectionRate, allSatisfactionScore,
      wanamiUsage: usage === null ? null : group.reduce((sum, tutor) => sum + byTutor[tutor.employee_id].wanamiUsage, 0)
    };
  }

  const teams = [...new Set(roster.map(tutor => tutor.team || '未所属'))].sort();
  return {
    source: 'closed-month', byTutor, roster, activity,
    statistics: {
      overall: summarize(roster),
      teams: Object.fromEntries(teams.map(team => [team, summarize(roster.filter(tutor => (tutor.team || '未所属') === team))]))
    }
  };
}

export async function captureTutorMonthSnapshot(now = new Date()) {
  const { year, month, day } = getJstDateParts(now);
  if (day !== new Date(Date.UTC(year, month, 0)).getUTCDate()) return false;
  const key = `${year}-${String(month).padStart(2, '0')}`;
  await query(TUTOR_MONTHLY_SNAPSHOT_SCHEMA);
  const existing = await query('SELECT 1 FROM tutor_monthly_snapshots WHERE year_month = $1', [key]);
  if (existing.rows.length) return false;

  const cacheId = process.env.GOOGLE_CACHE_SHEET_ID || process.env.GOOGLE_SHEET_ID;
  const { startDate, endDate } = getBookingMonth(year, month, 0);
  const [{ rows: [roster] }, satisfactionRaw, lessons, activity, usage] = await Promise.all([
    query(`WITH reservation_counts AS (
      SELECT student_id, COUNT(*)::int AS reservation_count
      FROM lessons
      WHERE lesson_date >= $1::date AND lesson_date < $2::date
      GROUP BY student_id
    )
    SELECT
      (SELECT COALESCE(json_agg(t), '[]') FROM (
        SELECT employee_id, tutor_name, notion_name, team, responsible_section, student_capacity
        FROM tutors WHERE status = 'アクティブ' AND LOWER(job_type) LIKE '%tutor%' ORDER BY name ASC
      ) t) AS tutors,
      (SELECT COALESCE(json_agg(s), '[]') FROM (
        SELECT s.student_id, s.name, s.homeroom_tutor, s.status, s.contract_plan,
          s.lesson_start_date, s.lesson_progress, s.suspension_months,
          COALESCE(r.reservation_count, 0) AS reservation_count
        FROM students s LEFT JOIN reservation_counts r ON r.student_id = s.student_id
      ) s) AS students`, [startDate, endDate]),
    fetchSatisfactionFromCache(cacheId),
    getCompletedStudentIdsForMonth(key, { includeUnscheduledReports: true }),
    getTutorMonthlyActivity(year, month),
    fetchAllWanamiUsageCounts(year, month, { fresh: true, throwOnError: true }).catch(() => null)
  ]);
  const completed = new Set(lessons.completedStudentIds);
  const satisfaction = aggregateSatisfactionByTutorMonth(satisfactionRaw);
  const older = await query('SELECT year_month FROM tutor_monthly_snapshots WHERE year_month < $1', [key]);
  const knownMonths = new Set(older.rows.map(row =>
    row.year_month.replace(/^(\d{4})-0?(\d{1,2})$/, '$1/$2')));
  for (const months of Object.values(satisfaction)) {
    for (const monthKey of Object.keys(months)) {
      const [y, m] = monthKey.split('/').map(Number);
      if (y * 12 + m < year * 12 + month) knownMonths.add(monthKey);
    }
  }
  const historyByMonth = Object.fromEntries(await Promise.all([...knownMonths].map(async monthKey => {
    const [y, m] = monthKey.split('/').map(Number);
    try {
      return [monthKey, await getHistoricalTutorDenominators(y, m)];
    } catch {
      console.warn('[Tutor Monthly Snapshot] Older chart metrics unavailable');
      return [monthKey, null];
    }
  })));
  const payload = buildTutorMonthSnapshot({
    ...roster, satisfaction, completed, activity, usage, historyByMonth, year, month, now
  });
  const result = await query(`INSERT INTO tutor_monthly_snapshots (year_month, captured_at, payload)
    VALUES ($1, $2, $3) ON CONFLICT (year_month) DO NOTHING`, [key, now, payload]);
  return result.rowCount === 1;
}
