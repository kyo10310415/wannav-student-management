import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {stageRoster,checkStagedRoster,remainingHolds,reviewedSuspensions} from '../src/services/rosterCutover.js';
import {reconcileOccurrences,reminderCandidates,migrateSeriesSlot} from '../src/services/lessonOccurrences.js';

const first={student_id:'A',name:'One',status:'active',notion_page_id:randomUUID(),contract_plan:'plan'};
const alias={...first,student_id:'B'};
const pending={...first,student_id:'C',name:'Other',notion_page_id:randomUUID()};
const customer={...first,customer_id:randomUUID(),start_month:'2026-08-01',tutors:[{name:'Teacher'}]};
const sources={customers:[customer],origin:'https://example.org'};
const current=[first,alias,pending];
const decisions={rows:current.map((r,i)=>({
  id:r.student_id,
  identity:createHash('sha256').update(JSON.stringify([r.student_id,r.notion_page_id.replaceAll('-',''),r.name])).digest('hex'),
  ...[{action:'link',customer:customer.customer_id,patch:{start:customer.start_month,tutor:'Teacher'}},
    {action:'archive',primary:'A'},
    {action:'proposal',status:'スクール提案辞退',beforeStatus:'active',beforePlan:'plan'}][i]
}))};
test('stage reviewed fields only, retain the alias and keep proposals held',()=>{
  const {rows,archived}=stageRoster(current,sources,decisions);
  assert.deepEqual(archived,[alias]);
  assert.equal(rows[0].homeroom_tutor,'Teacher');
  assert.equal(rows[0].lesson_start_date,'2026-08-01');
  assert.equal(rows[1].contract_plan,null);
  assert.deepEqual([...remainingHolds(decisions)],['C']);
  const baseline={student_id:'A',review_reason:'baseline'};
  const independent={student_id:'D',review_reason:'conflict'};
  assert.deepEqual(stageRoster(current,sources,decisions,[baseline,independent]).links,[independent]);
  assert.throws(()=>stageRoster(current,sources,decisions,[{...baseline,review_reason:'identity'}]));
  assert.equal(first.homeroom_tutor,undefined);
  assert.throws(()=>checkStagedRoster(current,decisions));
  checkStagedRoster(rows,decisions);
  assert.throws(()=>checkStagedRoster([rows[0],pending],decisions));
  assert.throws(()=>stageRoster([{...first,homeroom_tutor:'Other'},alias,pending],sources,decisions));
  assert.throws(()=>stageRoster(current,{...sources,customers:[{...customer,customer_id:randomUUID()}]},decisions));
  assert.throws(()=>stageRoster(current.concat(first),sources,decisions));
});
test('only approved students exclude pre-start months, including a spanning break',()=>{
  const rows=['A','B'].map(student_id=>({student_id,start_month:'2026-08-01'}));
  const history=rows.flatMap(r=>['2025/11/01','2026/07/01'].map(suspensionStartDate=>({
    studentId:r.student_id,suspensionMonths:3,suspensionStartDate})));
  const approved={rows:[{id:'A',afterStartOnly:true}]};
  assert.deepEqual({...reviewedSuspensions(rows,history,approved)},{A:2,B:6});
  assert.throws(()=>reviewedSuspensions(rows,[{...history[0],suspensionStartDate:'2026/02/30'}],approved));
});
const when=Date.parse('2027-01-05T10:00:00+09:00');
const slot={student_id:'S',lesson_date:'2027/01/05',lesson_time:'10:00',calendar_event_id:'A#'+when};
test('series keeps legacy cancellations and identity holds on the right booking',async()=>{
  const deleted=[{id:'A',day:'2027-01-05',slot:'10:00'}];
  assert.equal(reconcileOccurrences([slot],deleted).lessons.length,0);
  assert.equal(reconcileOccurrences([slot],[],[{event:'A',from:'S',hold:true}]).lessons.length,0);
  assert.equal(reconcileOccurrences([slot],[{...deleted[0],slot:'11:00'}]).lessons.length,1);
  const calls=[];
  const client={query:async(sql,args)=>calls.push(args)};
  await migrateSeriesSlot(client,slot);
  assert.deepEqual(calls,[[slot.calendar_event_id,'A','S','2027-01-05','10:00']]);
  await assert.rejects(migrateSeriesSlot(client,{...slot,lesson_time:'10:01'}));
});
test('meetings still count as bookings and do not produce reminders',()=>{
  for(const title of ['所属生面談 (レッスン)','所属生ＭＴＧ（PROプラン）']){
    const {lessons}=reconcileOccurrences([{...slot,title}],[]);
    assert.equal(lessons.length,1);
    assert.deepEqual(reminderCandidates(lessons,{calendarFor:()=>undefined},new Set()),[]);
  }
});
