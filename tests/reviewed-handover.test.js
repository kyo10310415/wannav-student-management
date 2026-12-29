import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolveTutorIds, reviewedHandover } from '../src/services/reviewedHandover.js';

function fixture() {
  const person = randomUUID(), page = randomUUID(), target = randomUUID();
  const customers = [{student_id:'S',page,people:[person]}];
  const employees = [{nick:'Old',people:[person],active:false},
    {nick:'New',page:randomUUID(),people:[],active:false},
    {nick:'New',page:target,people:[],active:true}];
  const students = [{student_id:'S',name:'A B',notion_page_id:page,status:'アクティブ',contract_plan:'Plan'}];
  const transfers = [{name:'AB',page:page.replaceAll('-',''),from:'Old',to:'New'}];
  const tutors = [{employee_id:'E',notion_page_id:target,tutor_name:'New',notion_name:'Label',
    email:'new@example.test',status:'アクティブ',job_type:'Tutor',user_id:1}];
  return {month:'2027-01',directory:resolveTutorIds(customers,employees),customers,employees,students,transfers,tutors};
}

test('match historical person ID and unique active recipient, without changing the current roster',()=>{
  const input = fixture(), plan = reviewedHandover(input);
  assert.equal(plan.studentsFor('2027-01')[0].homeroom_tutor,'Label');
  assert.equal(plan.studentsFor('2026-12')[0].homeroom_tutor,undefined);
  assert.equal(input.students[0].homeroom_tutor,undefined);
  assert.equal(plan.migrationRows()[0].employee_id,'E');
  assert.equal(plan.migrationRows()[0].email,undefined);
  const get = lesson_date => plan.calendarFor({student_id:'S',lesson_date});
  assert.equal(get('2027/01/01').email,'new@example.test');
  assert.equal(get('2026-12-31T15:00:00Z').handover,true);
  for (const d of ['2026-12-31','2027-01-31T15:00:00Z','2027-02-01','2027/01/32',null])
    assert.equal(get(d),undefined);
  assert.equal(plan.calendarFor({student_id:'other',lesson_date:'2027-01-01'}),undefined);
});

test('reject conflicting IDs, duplicate transfers, ambiguous accounts or inactive targets',()=>{
  for (const mutate of [
    x=>x.transfers[0].student_id='other',x=>x.transfers[0].name='other',
    x=>x.transfers.push(x.transfers[0]),x=>x.employees[1].active=true,
    x=>x.tutors[0].status='退職',x=>x.tutors[0].job_title='契約解除',
    x=>x.tutors.push({...x.tutors[0],notion_page_id:randomUUID()}),
    x=>x.students[0].notion_page_id=randomUUID()
  ]) {
    const x = fixture();
    mutate(x);
    assert.throws(()=>reviewedHandover(x));
  }
  const {customers,employees} = fixture();
  assert.throws(()=>resolveTutorIds(customers,[...employees,employees[0]]));
  assert.throws(()=>resolveTutorIds(customers,[]));
});
