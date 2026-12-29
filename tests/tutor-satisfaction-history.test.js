import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { isSatisfactionEligibleStudent, normalizeStudentId } from '../src/services/tutorSatisfactionService.js';

const serviceSource = await readFile(new URL('../src/services/tutorSatisfactionHistoryService.js', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const extract = name => {
  const start = appSource.indexOf(`function ${name}(`);
  return appSource.slice(start, appSource.indexOf('\n}', start) + 2);
};
const student = (student_id, homeroom_tutor, status = 'アクティブ', contract_plan = '通常') =>
  ({ student_id, homeroom_tutor, status, contract_plan });

async function fixture({ roster = [], weekly = [], completed = [], completionFails = false, hasMonthEnd = true } = {}) {
  const calls = [];
  const logs = [];
  const { getHistoricalTutorDenominators } = vm.runInNewContext(
    serviceSource.replace(/^import .*;$/gm, '').replace('export async', 'async') +
      '\n({ getHistoricalTutorDenominators })',
    {
      query: async (sql, params) => {
        if (sql.includes('to_regclass')) return { rows: [{ has_month_end: hasMonthEnd }] };
        if (sql.includes('FROM action_point_monthly_snapshots')) {
          calls.push(['month-end', params[0]]);
          return { rows: roster };
        }
        assert.match(sql, /FROM tutor_weekly_snapshots/);
        calls.push(['weekly', params[0]]);
        return { rows: weekly };
      },
      getCompletedStudentIdsForMonth: async month => {
        calls.push(['completion', month]);
        if (completionFails) throw new Error('synthetic private error');
        return { completedStudentIds: completed };
      },
      getArchivedTutorMetrics: async () => ({}),
      isSatisfactionEligibleStudent,
      normalizeStudentId,
      console: { error: log => logs.push(log) }
    }
  );
  const result = await getHistoricalTutorDenominators(2026, 9);
  return { result, calls, logs };
}

test('month-end assignments and status feed historical totals after transfer and withdrawal', async () => {
  const roster = [
    student(' s－01 ', 'A'),
    student('S-02', 'A'),
    student('S-03', 'B'),
    student('S-04', 'B', '退会'),
    student('S-05', 'A', 'アクティブ', '永久会員'),
    student('S-06', 'B', 'アクティブ', '在籍プラン')
  ];
  const { result, calls } = await fixture({ roster, completed: ['S-01', 'S-02', 'S-04', 'S-05', 'S-06'] });
  assert.deepEqual(calls, [['month-end', '2026-09'], ['completion', '2026-09']]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    source: 'month-end', lessonAvailable: true, byTutor: { A: { overall: 2, lesson: 2 }, B: { overall: 1, lesson: 0 } }
  });

  const app = {
    satisfactionLessonCompletionByMonth: { '2026/9': { history: result } },
    getJstDateParts: () => ({ year: 2026, month: 10, day: 10 }),
    escapeHtml: String,
    studentDisplayAttribute: String,
    selectedTutorYear: 2026,
    selectedTutorMonth: 9,
    Chart: function () {},
    npsByMonth: { '2026/10': { score: -12.5, count: 8 }, '2026/11': { score: 0, count: 1 } },
    canViewOverallSatisfactionMetrics: () => true,
    getTutorSatisfactionData: () => ({ '2026/9': { count: 1, average: 9 } }),
    tutors: ['A', 'B'].map(notion_name => ({
      notion_name, team: notion_name, status: 'アクティブ', job_type: 'Tutor', responsible_section: 'A'
    })),
    students: roster.map(row => ({ ...row }))
  };
  vm.createContext(app);
  vm.runInContext([
    'isPastTutorMonth', 'getHistoricalSatisfactionDenominator', 'isRegularLessonStudent', 'getSatisfactionActiveStudents',
    'getOverallSatisfactionDenominator', 'getSatisfactionDenominator', 'isLessonCompletionFilterActive',
    'renderTutorStatistics'
  ].map(extract).join('\n'), app);

  const tutorA = { notion_name: 'A' };
  const tutorB = { notion_name: 'B' };
  const historicalStats = app.renderTutorStatistics();
  assert.match(historicalStats, /月別NPSの推移[\s\S]*?月別NPSのデータがありません/);
  assert.match(app.renderTutorStatistics([{ score: -12.5 }]), /月別NPSの推移[\s\S]*?<canvas id="tutor-nps-trend"/);
  assert.match(historicalStats, /WannaV推奨度（NPS）[\s\S]*?有効回答なし/);
  assert.match(historicalStats, /50\.00%/);
  assert.match(historicalStats, /66\.67%/);
  assert.equal(app.getOverallSatisfactionDenominator(tutorA, 2026, 10), 2);
  app.students[0].homeroom_tutor = 'B';
  app.students[1].status = '退会';
  assert.equal(app.getOverallSatisfactionDenominator(tutorA, 2026, 10), 0);
  assert.equal(app.getSatisfactionDenominator(tutorB, 2026, 10), 2);
  assert.equal(app.getOverallSatisfactionDenominator(tutorA, 2026, 9), 2);
  assert.equal(app.getSatisfactionDenominator(tutorA, 2026, 9), 2);
  assert.equal(app.getOverallSatisfactionDenominator(tutorB, 2026, 9), 1);
  assert.equal(app.getSatisfactionDenominator(tutorB, 2026, 9), 0);
  assert.equal(app.getOverallSatisfactionDenominator({ notion_name: 'New' }, 2026, 9), 0);
  assert.equal(app.getSatisfactionDenominator(tutorA, 2026, 8), null);
  assert.equal(app.renderTutorStatistics(), historicalStats);
  app.selectedTutorMonth = 10;
  assert.match(app.renderTutorStatistics(), /WannaV推奨度（NPS）[\s\S]*?>-12\.5<[\s\S]*?有効回答 8件/);
  app.selectedTutorMonth = 11;
  assert.match(app.renderTutorStatistics(), /WannaV推奨度（NPS）[\s\S]*?>0\.0<[\s\S]*?有効回答 1件/);
});

test('NPS trend preserves time order, gaps, zero scores and answer counts', () => {
  const attributes = {};
  const canvas = { setAttribute: (name, value) => { attributes[name] = value; } };
  let chart, destroyed = 0;
  const app = vm.createContext({
    document: { getElementById: id => id === 'tutor-nps-trend' ? canvas : null },
    Chart: function (element, config) {
      assert.equal(element, canvas);
      chart = config;
      this.destroy = () => { destroyed++; };
    }
  });
  vm.runInContext('let tutorNpsChart = null;\n' + [
    'getTutorNpsTrend', 'renderTutorNpsChart', 'destroyTutorNpsChart'
  ].map(extract).join('\n'), app);

  const trend = app.getTutorNpsTrend({
    '2027/1': { score: -25.5, count: 8 },
    '2026/12': { score: 0, count: 1 },
    '2026/10': { score: 57.9, count: 152 }
  });
  assert.equal(app.getTutorNpsTrend({}).length, 0);
  app.renderTutorNpsChart(trend);
  assert.deepEqual(Array.from(chart.data.labels), ['2026/10', '2026/11', '2026/12', '2027/01']);
  assert.deepEqual(Array.from(chart.data.datasets[0].data), [57.9, null, 0, -25.5]);
  assert.equal(chart.data.datasets[0].spanGaps, false);
  assert.equal(chart.options.animation, false);
  assert.equal(chart.options.scales.x.offset, true);
  assert.equal(chart.options.plugins.tooltip.callbacks.label({ parsed: { y: 0 } }), 'NPS 0.0');
  assert.equal(chart.options.plugins.tooltip.callbacks.afterLabel({ dataIndex: 0 }), '有効回答 152件');
  assert.match(attributes['aria-label'], /2026\/11 有効回答なし、2026\/12 NPS 0\.0（有効回答 1件）/);
  app.destroyTutorNpsChart();
  app.destroyTutorNpsChart();
  assert.equal(destroyed, 1);
});

test('months without a roster use weekly counts, preserving zero and missing values', async () => {
  const { result, calls } = await fixture({
    weekly: [{ tutor_notion_name: 'A', lesson_count: 0, overall_count: 1 },
      { tutor_notion_name: 'B', lesson_count: null, overall_count: 2 }]
  });
  assert.deepEqual(calls, [['month-end', '2026-09'], ['weekly', '2026/9']]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    source: 'weekly', byTutor: { A: { lesson: 0, overall: 1 }, B: { lesson: null, overall: 2 } }
  });
  const empty = await fixture();
  assert.equal(empty.result.source, null);
  assert.equal(Object.keys(empty.result.byTutor).length, 0);
  const missingTable = await fixture({ hasMonthEnd: false });
  assert.deepEqual(missingTable.calls, [['weekly', '2026/9']]);
});

test('historical lesson lookup failures retain month-end overall counts', async () => {
  const { result, logs } = await fixture({ roster: [student('S-01', 'A')], completionFails: true });
  assert.equal(result.lessonAvailable, false);
  assert.equal(result.byTutor.A.overall, 1);
  assert.equal(result.byTutor.A.lesson, null);
  assert.deepEqual(logs, ['[Tutor Satisfaction] Historical lesson completion unavailable']);
});
