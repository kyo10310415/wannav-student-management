import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {previewChanges,reviewChange} from '../scripts/preview-roster-changes.js';
import {planRoster} from '../src/services/directRoster.js';

const customers = ['A','B','C'].map(student_id => ({student_id, customer_id:randomUUID(),
  notion_page_id:randomUUID(), name:'Example', status:'アクティブ', contract_plan:'PROプラン',
  start_month:'2027-03-01',tutors:[{name:'Teacher',id:randomUUID()}]}));
const sources = {origin:'https://example.org',customers,holds:new Set()};
const current = [{...customers[0],start_month:null,lesson_start_date:null,other:1}, {...customers[2],homeroom_tutor:'Teacher'}];
const links = planRoster(current,sources,[]).records;
const review = id => reviewChange(current,sources,links,id);

test('only approved changes are linked, new and existing reviews are independent',()=>{
  const first = previewChanges(current,sources,links,[review('A')]);
  assert.equal(first.current.length,2);
  assert.equal(first.current[0].lesson_start_date,'2027-03-01');
  assert.equal(first.current[0].other,1);
  assert.equal(first.links.find(x=>x.student_id==='B').review_reason,'unregistered');
  assert.equal(current[0].lesson_start_date,null);
  const second = previewChanges(first.current,sources,first.links,[review('B')]);
  assert.equal(second.current.length,3);
  assert.equal(second.current[2].homeroom_tutor,'Teacher');
  const plan = planRoster(second.current,sources,second.links);
  assert.equal(plan.updates.length,3);
  assert.deepEqual(plan.records,[]);
  assert.throws(()=>previewChanges(second.current,sources,second.links,[review('B')]));
});

test('reject changed snapshots, duplicate approvals and independent holds',()=>{
  const a = review('A');
  const changed = patch => ({...sources,customers:[{...customers[0],...patch},...customers.slice(1)]});
  for(const patch of [{customer_id:randomUUID()},{name:'Other'},{tutors:[{name:'Teacher',id:randomUUID()}]}])
    assert.throws(()=>previewChanges(current,changed(patch),links,[a]));
  assert.throws(()=>previewChanges([{...current[0],status:'退会'}],sources,links,[a]));
  assert.throws(()=>previewChanges(current,sources,links,[a,a]));
  assert.throws(()=>previewChanges(current,{...sources,holds:new Set(['A'])},links,[a]));
  assert.throws(()=>previewChanges(current,sources,links,[a,{...review('B'),after:{}}]));
  assert.equal(links.find(x=>x.student_id==='A').review_reason,'conflict');
});

test('reject invalid dates, duplicate current records and normalized holds before approval',()=>{
  const invalid = {...customers[0],start_month:'2027-02-29'};
  assert.throws(()=>reviewChange(current,{...sources,customers:[invalid]},links,'A'));
  assert.throws(()=>previewChanges([...current,current[1]],sources,links,[review('A')]));
  assert.throws(()=>reviewChange(current,{...sources,holds:new Set([' a '])},links,'A'));
});

test('do not reassign identities across shared pages, normalized IDs or customer links',()=>{
  const other = {student_id:'D'};
  for (const patch of [{student_id:' b '},{notion_page_id:customers[1].notion_page_id},{customer_id:customers[1].customer_id}])
    assert.throws(()=>reviewChange(current,{...sources,customers:[...customers,{...other,...patch}]},links,'B'));
  assert.throws(()=>reviewChange([...current,{...other,notion_page_id:customers[1].notion_page_id}],sources,links,'B'));
  assert.throws(()=>reviewChange(current,sources,[...links,{...other,customer_id:customers[1].customer_id}],'B'));
});
