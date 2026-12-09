import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { buildTutorMonthSnapshot } from '../src/services/tutorMonthSnapshotService.js';
import { readArchivedTutorMetrics } from '../src/services/tutorArchivedSheetService.js';
import * as satisfactionService from '../src/services/tutorSatisfactionService.js';
import { getBookingMonth } from '../src/services/bookingNotificationService.js';

const tutor = (id, team = 'A') => ({
  employee_id: id, tutor_name: id, notion_name: id, team,
  responsible_section: 'Pro', student_capacity: 12
});
const student = (id, tutorId, status = 'アクティブ', plan = '通常') =>
  ({ student_id: id, homeroom_tutor: tutorId, status, contract_plan: plan });
const monthEnd = new Date('2026-11-30T14:59:00Z');
const roster = {
  tutors: [tutor('T1'), tutor('T2', 'B')],
  students: [
    student('S1', 'T1'), student('S2', 'T1'), student('S3', 'T2'),
    student('S4', 'T2', '退会'), student('S5', 'T1', 'アクティブ', '永久会員'),
    student('S6', 'T2', 'アクティブ', '在籍プラン')
  ]
};

test('month-end snapshot stores worksheet values, weighted totals, assignments and activity', () => {
  const records = {
    T1: { '2026/11': { average: 9, count: 1, criteriaAverages: { empathy: 9 },
      responses: [{ studentId: 'S1', studentName: 'Synthetic form name', score: 9, reason: 'Synthetic comment', timestamp: '2026-11-02' }] } },
    T2: { '2026/11': { average: 8, count: 1 } }
  };
  const snapshot = buildTutorMonthSnapshot({
    ...roster, students: roster.students.map(student => ({
      ...student, name: 'Synthetic month-end name', reservation_count: student.student_id === 'S2' ? 2 : 1
    })),
    satisfaction: records, completed: new Set(['S1', 'S2', 'S3', 'S4', 'S5', 'S6']),
    historyByMonth: { '2026/10': { archivedByName: { T1: { satisfactionValue: 92, lessonSatisfactionScore: 61 } } } },
    activity: { byEmployeeId: { T1: { helperAcceptedCount: 2 } }, rescheduleByName: {} },
    year: 2026, month: 11, now: monthEnd
  });
  assert.equal(snapshot.byTutor.T1.lessonCollectionRate, 50);
  assert.equal(snapshot.byTutor.T1.lessonSatisfactionScore, 45);
  assert.equal(snapshot.byTutor.T1.criteriaAverages.empathy, 9);
  assert.equal(snapshot.byTutor.T1.responses[0].studentName, 'Synthetic month-end name');
  assert.equal(snapshot.byTutor.T1.responses[0].reason, 'Synthetic comment');
  assert.equal(snapshot.byTutor.T1.responses[0].timestamp, '2026-11-02');
  assert.deepEqual(snapshot.byTutor.T1.chart.map(point => [point.month, point.satisfactionScore]), [['2026/10', 61], ['2026/11', 45]]);
  records.T1['2026/11'].responses[0].reason = 'Synthetic later edit';
  assert.equal(snapshot.byTutor.T1.responses[0].reason, 'Synthetic comment');
  assert.equal(snapshot.byTutor.T2.lesson, 1);
  assert.equal(snapshot.statistics.overall.lessonCollectionRate, '66.67');
  assert.equal(snapshot.statistics.overall.lessonSatisfactionScore, '62.50');
  assert.equal(snapshot.statistics.teams.A.lessonCollectionRate, '50.00');
  assert.equal(snapshot.statistics.teams.B.sectionStudents.Pro, 1);
  assert.equal(snapshot.roster[0].student_capacity, 12);
  assert.deepEqual(snapshot.byTutor.T1.booking, {
    total: 2, unreserved: [{ name: 'Synthetic month-end name', count: 1 }]
  });
  assert.equal(snapshot.byTutor.T2.booking.total, 1);
  assert.equal(snapshot.activity.byEmployeeId.T1.helperAcceptedCount, 2);
  assert.ok(!JSON.stringify(snapshot).includes('student_id'));
});

test('closing job uses completed reports without reservations and keeps the first saved month', async () => {
  const source = (await readFile(new URL('../src/services/tutorMonthSnapshotService.js', import.meta.url), 'utf8'))
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/export (async function|function)/g, '$1');
  let stored;
  let writes = 0;
  const calls = [];
  const capture = runInNewContext(source + '\ncaptureTutorMonthSnapshot', {
    ...satisfactionService,
    getBookingMonth,
    Set,
    TUTOR_MONTHLY_SNAPSHOT_SCHEMA: 'CREATE SNAPSHOTS',
    process: { env: { GOOGLE_CACHE_SHEET_ID: 'synthetic' } },
    query: async (sql, params) => {
      calls.push(sql);
      if (sql.includes('SELECT 1')) return { rows: stored ? [{}] : [] };
      if (sql.includes('json_agg')) {
        assert.match(sql, /lesson_date >= \$1::date AND lesson_date < \$2::date/);
        assert.deepEqual(Array.from(params), ['2026-11-01', '2026-12-01']);
        return { rows: [roster] };
      }
      if (sql.startsWith('INSERT')) {
        assert.match(sql, /ON CONFLICT \(year_month\) DO NOTHING/);
        writes++;
        stored = params[2];
        return { rowCount: 1 };
      }
      return { rows: [] };
    },
    fetchSatisfactionFromCache: async () => [
      { year_month: '2026/11', student_id: 'S1', tutor_employee_id: 'T1', satisfaction_score: 9 }
    ],
    getCompletedStudentIdsForMonth: async (month, options) => {
      assert.equal(month, '2026-11');
      assert.equal(options.includeUnscheduledReports, true);
      return { completedStudentIds: ['S1'] };
    },
    getTutorMonthlyActivity: async () => ({ byEmployeeId: {}, rescheduleByName: {} }),
    fetchAllWanamiUsageCounts: async () => ({ S1: 2 })
  });
  assert.equal(await capture(new Date('2026-11-30T15:00:00Z')), false);
  assert.equal(calls.length, 0);
  assert.equal(await capture(monthEnd), true);
  assert.equal(stored.byTutor.T1.lesson, 1);
  assert.equal(stored.byTutor.T1.lessonCollectionRate, 100);
  assert.equal(stored.byTutor.T1.wanamiUsage, 2);
  assert.equal(stored.statistics.overall.wanamiUsage, 2);
  assert.equal(await capture(monthEnd), false);
  assert.equal(writes, 1);
});

test('legacy sheet parses the requested column, retaining zeroes and skipping absent figures', () => {
  const rows = [
    ['Tutor名', '項目', '2026/9', '2026/10'],
    ['T1', '満足度', 90, 95],
    ['', '回収率', 50, 0],
    ['', '満足度スコア', 45, ''],
    ['全体', '回収率', 51, ''],
    ['', '満足度スコア', 46]
  ];
  assert.deepEqual({ ...readArchivedTutorMetrics(rows, 2026, 10) }, {
    T1: { satisfactionValue: 95, lessonCollectionRate: 0 }
  });
  assert.deepEqual(readArchivedTutorMetrics(rows, 2026, 11), {});
});
