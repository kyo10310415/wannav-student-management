import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const events = await readFile(new URL('../public/tutor-read-events.js', import.meta.url), 'utf8');
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

function fixture() {
  const requests = [], dialogs = [];
  const tutors = [
    { employee_id: 'A', notion_name: 'Tutor A', tutor_name: '<Tutor A>' },
    { employee_id: 'B', notion_name: 'Tutor B', tutor_name: 'Tutor B' },
    { employee_id: 'C', notion_name: 'Tutor C', tutor_name: 'Tutor C' }
  ];
  const students = [
    { student_id: 'zero', name: '<生徒 0>', homeroom_tutor: 'Tutor A' },
    { student_id: 'one', name: '生徒 1', homeroom_tutor: 'Tutor A' },
    { student_id: 'two', name: '生徒 2', homeroom_tutor: 'Tutor A' },
    { student_id: 'three', name: '生徒 3', homeroom_tutor: 'Tutor B' },
    { student_id: 'permanent', contract_plan: '永久会員', homeroom_tutor: 'Tutor A' },
    { student_id: 'enrolled', contract_plan: '在籍プラン', homeroom_tutor: 'Tutor A' },
    { student_id: 'entry', contract_plan: 'エントリープラン', homeroom_tutor: 'Tutor A' },
    { student_id: 'inactive', status: '休止中', homeroom_tutor: 'Tutor A' }
  ].map(s => ({ status: 'アクティブ', contract_plan: '通常', ...s }));
  const cells = tutors.map(({ employee_id }) => {
    const button = { dataset: { tutorReadAction: 'booking-rate' }, closest: () => button };
    return { dataset: { tutorBookingId: employee_id }, firstElementChild: button, textContent: '読込中' };
  });
  const root = { append: dialog => dialogs.push(dialog), contains: button => cells.some(cell => cell.firstElementChild === button) };
  const elements = { content: root, 'tutor-booking-rate-table': { querySelectorAll: () => cells } };
  const c = {
    tutors, students, currentPage: 'tutors', selectedTutorYear: 2026, selectedTutorMonth: 12,
    satisfactionLessonCompletionByMonth: {},
    isPastTutorMonth: (year, month) => year * 12 + month < 2026 * 12 + 12,
    sessionToken: 'fixture', currentUser: { id: 1, role: 'crew' }, API_BASE: '',
    studentDisplayText: value => String(value).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    document: {
      getElementById: id => elements[id],
      addEventListener() {},
      createElement(tag) {
        assert.equal(tag, 'dialog');
        return {
          setAttribute(name, value) { this[name] = value; },
          addEventListener(name, callback) { this[name] = callback; },
          showModal() { this.open = true; },
          remove() { this.removed = true; }
        };
      }
    },
    axios: { get: url => new Promise((resolve, reject) => requests.push({ url, resolve, reject })) }
  };
  vm.createContext(c);
  vm.runInContext([
    section('function isRegularLessonStudent(', 'function canViewOverallSatisfactionMetrics('),
    section('const tutorMonthReadStates =', 'async function loadTutorMonthlyStats('),
    section('const tutorBookingRateDetails =', 'function getTutorNpsTrend('),
    events
  ].join('\n'), c);
  return { c, cells, requests, dialogs, elements };
}

const stats = (one = 1) => ({ data: { success: true, data: [
  { student_id: 'one', lesson_count: String(one) },
  { student_id: 'two', lesson_count: '2' },
  { student_id: 'three', lesson_count: '3' }
] } });

test('each Tutor uses the displayed month and the active roster, with a drill-down for counts 0 and 1', async () => {
  const f = fixture();
  const pending = f.c.loadTutorBookingRates();
  assert.equal(f.requests[0].url, '/api/lessons/stats/2026/12');
  f.requests[0].resolve(stats());
  await pending;
  assert.match(f.cells[0].innerHTML, /33\.3%/);
  assert.match(f.cells[0].innerHTML, /1 \/ 3名/);
  assert.match(f.cells[1].innerHTML, /100%/);
  assert.equal(f.cells[2].textContent, '対象なし');
  f.c.handleTutorReadClick({ target: f.cells[0].firstElementChild });
  assert.equal(f.dialogs[0].open, true);
  assert.match(f.dialogs[0].innerHTML, /&lt;Tutor A&gt;.*[\s\S]*2026年12月に予約が2回未満の生徒様（2名）/);
  assert.match(f.dialogs[0].innerHTML, /&lt;生徒 0&gt;.*0回/);
  assert.match(f.dialogs[0].innerHTML, /生徒 1.*1回/);
  assert.doesNotMatch(f.dialogs[0].innerHTML, /生徒 [23]/);
  f.dialogs[0].close();
  assert.equal(f.dialogs[0].removed, true);
  f.c.handleTutorReadClick({ target: f.cells[1].firstElementChild });
  assert.match(f.dialogs[1].innerHTML, /予約が2回未満の生徒様はいません/);
});

test('a slow response cannot overwrite the new month, a replaced table or a different session', async () => {
  const f = fixture();
  const old = f.c.loadTutorBookingRates();
  f.c.selectedTutorYear = 2027;
  f.c.selectedTutorMonth = 1;
  const current = f.c.loadTutorBookingRates();
  assert.equal(f.requests[1].url, '/api/lessons/stats/2027/1');
  f.requests[1].resolve(stats(2));
  await current;
  f.requests[0].resolve(stats());
  await old;
  assert.match(f.cells[0].innerHTML, /66\.7%/);
  f.c.sessionToken = 'another session';
  f.c.handleTutorReadClick({ target: f.cells[0].firstElementChild });
  assert.equal(f.dialogs.length, 0);
  const obsolete = f.c.loadTutorBookingRates();
  f.elements['tutor-booking-rate-table'] = {};
  f.requests[2].reject(new Error('provider failed'));
  await obsolete;
  assert.equal(f.cells[0].textContent, '読込中');
});

test('a failed booking read displays an error instead of recording all students as unreserved', async () => {
  const f = fixture();
  const pending = f.c.loadTutorBookingRates();
  f.requests[0].reject(new Error('provider failed'));
  await pending;
  assert.ok(f.cells.every(cell => cell.textContent === '取得失敗'));
  f.c.handleTutorReadClick({ target: f.cells[0].firstElementChild });
  assert.equal(f.dialogs.length, 0);
});

test('past months show saved names, roster and counts with no lookup of present bookings', async () => {
  const f = fixture();
  f.c.selectedTutorMonth = 11;
  f.c.satisfactionLessonCompletionByMonth['2026/11'] = { history: {
    source: 'closed-month',
    roster: [{ employee_id: 'A', tutor_name: '月末Tutor名' }, { employee_id: 'B' }],
    byTutor: { A: { booking: { total: 2, unreserved: [{ name: '月末生徒名', count: 1 }] } }, B: { overall: 2 } }
  } };
  f.c.tutors = [];
  f.c.students = [];
  await f.c.loadTutorBookingRates();
  assert.equal(f.requests.length, 0);
  assert.match(f.cells[0].innerHTML, /50%/);
  assert.equal(f.cells[1].textContent, '未保存');
  assert.equal(f.cells[2].textContent, '未保存');
  f.c.handleTutorReadClick({ target: f.cells[0].firstElementChild });
  assert.match(f.dialogs[0].innerHTML, /月末Tutor名/);
  assert.match(f.dialogs[0].innerHTML, /2026年11月/);
  assert.match(f.dialogs[0].innerHTML, /月末生徒名.*1回/);
});
