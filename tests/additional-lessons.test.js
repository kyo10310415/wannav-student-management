import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequests, matchRequests, buildAdditionalLessonItems } from '../src/services/additionalLessons.js';
import routes from '../src/routes/additionalLessons.js';

function request(day, deadline = '2026/12/31') {
  const row = ['2026/12/' + day + ' 9:30:00', 'private', '生徒', ' abc－1 ', '内容', '希望', '日付'];
  row.splice(7, 0, 'hidden', '', '', '', '', '振込', deadline, '担当', '連絡');
  return row;
}
const event = (date, id = 'event') => ({ calendar_event_id: id, student_id: 'ABC-1',
  title: '予約（追加レッスン）', lesson_date: '2026/12/' + date + ' 12:00:00' });
const report = { student_id: 'ABC-1', lesson_date: '2026-12-20' };
const requests = parseRequests([request(16), request(10)]);

test('only requested columns are displayed, sorted by timestamp with stable keys', () => {
  const matches = matchRequests(requests, [event(20)], [], []);
  const students = [{ student_id: 'ABC-1', homeroom_tutor: '現在の担当' }];
  const [unmatched, matched] = buildAdditionalLessonItems(requests, matches, students);
  assert.deepEqual(matched.cells, ['2026/12/10','生徒',' abc－1 ','内容','希望','2026/12/20','振込','2026/12/31','現在の担当','連絡']);
  assert.equal(unmatched.cells[5], '');
  assert.equal(unmatched.cells[8], '現在の担当');
  const saved = matchRequests(requests, [], matches, []);
  const [, previous] = buildAdditionalLessonItems(requests, saved, []);
  assert.equal(previous.cells[5], '2026/12/20');
  assert.equal(previous.cells[8], '');
  assert.equal(requests[0].key, parseRequests([request(10, '')])[0].key);
});
test('one additional event maps once to oldest eligible request, inclusive of both boundaries', () => {
  const events = [event(20),event(20),event(9,'before'),{...event(18,'normal'),title:'通常'},
    {...event(15,'other'),student_id:'other'}];
  const states = matchRequests(requests,events,[],[report]);
  assert.deepEqual(states.map(s => [s.booked,s.completed]), [[true,true],[false,false]]);
  assert.deepEqual(matchRequests(requests,events,states,[]),states);
  assert.deepEqual(matchRequests(requests,[event(31,'late'),event(10)],[],[]).map(s=>s.event_id),['event','late']);
});
test('missing, invalid and expired dates require manual checks', () => {
  for (const end of ['', '30', '#VALUE!', '2026/02/30','2026/12/19']) {
    const [s] = matchRequests(parseRequests([request(10,end)]),[event(20)],[],[report]);
    assert.equal(s.booked || s.completed, false);
  }
});
test('maintains flags after disappearance and matches a late report by student and day', () => {
  const initial = matchRequests(requests,[event(20)],[],[{...report,student_id:'other'},{...report,lesson_date:'2026-12-19'}]);
  assert.equal(initial[0].completed,false);
  const late = matchRequests(requests,[],initial,[report]);
  assert.ok(late[0].booked && late[0].completed);
  assert.deepEqual(matchRequests(requests,[],late,[]),late);
  const off = [{...late[0], booked:false, completed:false}];
  assert.deepEqual(matchRequests(requests,[event(20)],off,[report]),late);
  assert.equal(matchRequests(requests,[],off,[])[0].booked,false);
});
test('manual booking is retained and skipped for new allocation', () => {
  const previous = [{request_key:requests[0].key,booked:true}];
  const states = matchRequests(requests,[event(20)],previous,[report]);
  assert.equal(states[0].booked,true);
  assert.equal(states[0].completed,false);
  assert.equal(states[1].completed,true);
});
test('rejects invalid status updates before using the DB', async () => {
  for (const path of ['bad/booked/true',requests[0].key+'/event_id/false',requests[0].key+'/completed/1']) {
    assert.equal((await routes.request('/'+path,{method:'PATCH'})).status,400);
  }
});
