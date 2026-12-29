import test from 'node:test';
import assert from 'node:assert/strict';
import { excludeArchivedLessons, loadOccurrences, reconcileOccurrences, reminderCandidates } from '../src/services/lessonOccurrences.js';

test('sheet-only reminders exclude archived numbers, including reminder-only bookings', () => {
  const decisions = {rows:[{id:'OLD',action:'archive',primary:'NEW'}, {id:'NEW',action:'link'}]};
  const lessons = [{student_id:' old ',reminderTutor:'T'}, {student_id:'NEW'}];
  const routes = {calendarFor:()=>undefined};
  assert.equal(reminderCandidates(lessons,routes,new Set()).length,2);
  assert.deepEqual(reminderCandidates(excludeArchivedLessons(lessons,decisions),routes,new Set()),[lessons[1]]);
});
import { monthlyCalendars } from '../src/services/calendarHandover.js';
import { resolveReviewPage } from '../src/services/extensionReviewRules.js';

const row = { calendar_event_id:'A', lesson_date:'2027/1/27', lesson_time:'10:00',
  student_id:'S', tutor_email:'new@example.test', tutor_name:'old' };

test('history removes only the matching instance, including numeric Sheets dates and times', async () => {
  const sheets = { spreadsheets:{values:{batchGet:async () => ({ data:{ valueRanges:
    [['A'],[Date.UTC(2027,0,27)/86400000+25569],[10/24],['カレンダーから削除']].map(a=>({values:a.map(v=>[v])})) } })}}};
  const later = {...row, lesson_time:'11:00'};
  const output = await loadOccurrences(sheets,'test',[row,later, later],async()=>({rows:[]}));
  assert.deepEqual(output.lessons,[later]);
  assert.deepEqual(reconcileOccurrences([row],[{id:'A',day:'2027-01-20',slot:'10:00'}]).lessons,[row]);
  assert.deepEqual(reconcileOccurrences([row],output.cancellations).lessons,[]);
});

test('never resolve conflicting old rows by order, retain distinct series occurrences', () => {
  const next = {...row,lesson_date:'2027/1/28'};
  assert.equal(reconcileOccurrences([row,next],[]).lessons.length,0);
  assert.equal(reconcileOccurrences([next,row],[]).ambiguous.size,1);
  assert.equal(reconcileOccurrences([row,{...next,calendar_event_id:'A#2'}],[]).lessons.length,2);
});

test('reviewed student number applies only to the approved event and owner', () => {
  const fix = {event:'A',date:'2027-01-27',time:'10:00',from:'S',to:'S1',employee:'X'};
  const tutors = [{employee_id:'X',email:row.tutor_email}];
  const other = {...row,calendar_event_id:'B'};
  assert.deepEqual(reconcileOccurrences([row,other],[],[fix],tutors).lessons.map(x=>x.student_id),['S1','S']);
  assert.throws(()=>reconcileOccurrences([row],[],[fix],[]));
  const original = { ...other, student_id:'S1' };
  for (const input of [[row,original],[original,row]]) {
    assert.deepEqual(reconcileOccurrences(input,[],[fix],tutors).lessons,[original]);
  }
});

test('observer copies are excluded without dropping the formal booking', () => {
  const observer = {...row,calendar_event_id:'B',tutor_email:'observer@example.test',
    title:'仮）先生同席　WannaVレッスン予約'};
  const formal = {...row,title:'WannaVレッスン予約'};
  assert.deepEqual(reconcileOccurrences([observer,formal],[]).lessons,[formal]);
  assert.deepEqual(reconcileOccurrences([observer],[]).lessons,[]);
});

test('an identity hold excludes the same booking after rescheduling but leaves other bookings intact', () => {
  const rule = {event:'A', from:'S', hold:true};
  const other = {...row,calendar_event_id:'B'};
  const {lessons} = reconcileOccurrences([row,{...row,lesson_time:'15:00'},other],[],[rule]);
  assert.deepEqual(lessons,[other]);
  assert.deepEqual(reminderCandidates(lessons,monthlyCalendars([]),new Set()),[other]);
});

test('reviewed reminder-only slot uses its calendar owner and never overrides a hold', () => {
  const rule = {event:'A',date:'2027-01-27',time:'10:00',from:'S',employee:'T',reminderOnly:true};
  const owner = {employee_id:'T',email:row.tutor_email,tutor_name:'actual'};
  const other = {...row,calendar_event_id:'B',lesson_time:'11:00'};
  const {lessons} = reconcileOccurrences([row,other],[],[rule],[owner]);
  assert.deepEqual(lessons.filter(x=>!x.reminderTutor),[other]);
  assert.deepEqual(reminderCandidates(lessons,monthlyCalendars([]),new Set()).map(x=>x.tutor_name),['actual','old']);
  assert.deepEqual(reminderCandidates(lessons,monthlyCalendars([]),new Set(['S'])),[]);
  assert.throws(()=>reconcileOccurrences([row],[],[rule],[{...owner,email:'other@example.test'}]));
});

test('day-before reminder uses the effective Tutor and respects holds, wrong calendars and next month', () => {
  const routes = monthlyCalendars([{student_id:'S',month:'2027-01',email:row.tutor_email,tutor_name:'new',confirmed:false}]);
  const run = r => reminderCandidates([r],routes,new Set());
  assert.equal(run(row)[0].tutor_name,'new');
  assert.equal(run({...row,lesson_date:'2026/12/31'})[0].tutor_name,'old');
  assert.deepEqual(run({...row,lesson_date:'2027/02/01'}),[]);
  assert.deepEqual(run({...row,tutor_email:'other'}),[]);
  assert.deepEqual(reminderCandidates([row],routes,new Set(['S'])),[]);
});

test('internal review resolves the student number locally and rejects ambiguous or missing links', async () => {
  const item={notion_page_id:'1'.repeat(32)};
  const db=async(sql,args)=>{assert.deepEqual(args,['S-1']);return {rows:[item]}};
  assert.equal(await resolveReviewPage(db,'s-1',true),'11111111-1111-1111-1111-111111111111');
  for(const rows of [[],[item,item],[{notion_page_id:null}]])
    await assert.rejects(resolveReviewPage(async()=>({rows}),'S-1',true));
  await assert.rejects(resolveReviewPage(db,'https://example.test',true));
});
