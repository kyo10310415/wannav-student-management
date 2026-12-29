import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { addHandoverCalendars } from '../src/services/calendarHandover.js';
import { calendarRoster } from '../src/services/rosterComparison.js';
import { createMigrationReviewReader } from '../src/services/migrationReview.js';
import { compareCalendarRuns, replay } from '../scripts/calendar-replay.js';

test('calendar migration retains training contacts and stops on missing or duplicate calendars', () => {
  const current = ['A','B'].map(employee_id => ({ employee_id, email: employee_id+'@example.test',
    job_type: 'Tutor', status: 'アクティブ' }));
  const training = new Set(['B']);
  assert.deepEqual(calendarRoster(current, [current[0]], training).emails, ['a@example.test','b@example.test']);
  assert.throws(() => calendarRoster(current, [current[1]], training));
  assert.throws(() => calendarRoster([current[0],{ ...current[1], email: 'a@example.test' }], [current[0]], training));
  assert.throws(() => calendarRoster([current[0]], [current[0]], training));
});

test('fallback ignores holds, unknown students, conflicting assignments and existing tutors', () => {
  const current = new Map([['A',{email:'old@example.test'}]]);
  const students = ['A','B','C','D'].map(student_id => ({student_id}));
  const rows = [...students, {student_id:'D'}, {student_id:'unknown'}].map(s => ({...s,email:'new@example.test'}));
  addHandoverCalendars(current, students, rows, new Set(['B']));
  assert.deepEqual([...current.keys()], ['A','C']);
  assert.equal(current.get('A').email,'old@example.test');
  assert.equal(current.get('C').handover,true);
});

test('review does not contact customer service for ambiguous, held or unmatched pages', async () => {
  const page = randomUUID();
  const student = { student_id:'S1', notion_page_id:page, customer_id:randomUUID() };
  let calls = 0;
  for (const students of [[student,student],[student],[{...student,customer_id:null}]]) {
    const read = createMigrationReviewReader({students,origin:'https://example.test',token:'x'.repeat(43),
      holds:new Set(students.length===1 && students[0].customer_id ? ['S1'] : []), request:()=>calls++});
    await assert.rejects(read(page));
  }
  assert.equal(calls,0);
});

const gas = readFileSync(new URL('../gas-calendar-sync-FINAL.js', import.meta.url),'utf8');
test('GAS keeps separate occurrences, removes copies and updates before rows shift', () => {
  const events = ['03','03','10'].map(day => ({
    key:'series', email:'a', recurring:true, title:'Lesson', description:'学籍番号: TEST-1',
    start:'2027-01-'+day+'T11:00:00+09:00'
  }));
  const result = replay({source:gas,events,accessible:['a'],emails:['a'],preview:true,now:'2027-01-01T12:00:00+09:00'});
  assert.equal(result.length,2);
  assert.notEqual(result[0][0],result[1][0]);
  const ctx={Logger:{log(){}}};
  runInNewContext(gas,ctx);
  const rows=['header','remove','old','next'];
  ctx.applyBatchUpdates({getLastRow:()=>rows.length,deleteRows:(i,n)=>rows.splice(i-1,n),
    getRange:i=>({setValues:values=>{rows[i-1]=values[0][0]}})},[{rowNumber:3,data:['updated']}],[],[2]);
  assert.deepEqual(rows,['header','updated','next']);
});
test('preview rejects production, partial access and reused targets', () => {
  const ctx = { Logger:{log(){}},CalendarApp:{getAllCalendars:()=>[{getId:()=> 'a'}]},
    SpreadsheetApp:{openById:()=>({getId:()=> 'test',getSheetByName:()=>({})})} };
  runInNewContext(gas+'\nthis.prod=SPREADSHEET_ID;',ctx);
  assert.throws(()=>ctx.previewCalendarRoster_(['a'],ctx.prod),/出力先/);
  assert.throws(()=>ctx.previewCalendarRoster_(['a','b'],'test'),/不足/);
  assert.throws(()=>ctx.previewCalendarRoster_(['a'],'test'),/未使用/);
});

test('isolated GAS comparison detects an omitted calendar at the end of the 40 day window', async () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ='Asia/Tokyo';
    const args = { baseline:gas, accessible:['a','b'], current:['a','b'], proposed:['a','b'],
      now:'2026-12-27T22:00:00+09:00', events:['05','06'].map(day=>({key:day,email:'b',
        start:'2027-02-'+day+'T23:30:00+09:00', title:'Lesson', description:'学籍番号: TEST-1'})) };
    assert.deepEqual(await compareCalendarRuns(args),{before:1,after:1,identical:true});
    assert.deepEqual(await compareCalendarRuns({...args,proposed:['a']}),{before:1,after:0,identical:false});
  } finally {
    if (previous===undefined) delete process.env.TZ; else process.env.TZ=previous;
  }
});
