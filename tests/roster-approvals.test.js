import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {rosterChanges} from '../src/services/rosterChanges.js';
import {schema,snapshot,decide,reconcile,revision} from '../src/services/rosterApprovalService.js';

const old={student_id:'A1',name:'Old',contract_plan:'Basic',status:'Active',start_month:'2025-01-01',homeroom_tutor:'A'};
const link={student_id:'A1',customer_id:'11111111-1111-1111-1111-111111111111'};
const incoming={...old,...link,name:'New',character_name:'C',youtube_channel_id:'Y',x_account_id:'X',
  start_month:'2025-02-01',contract_plan:'Pro',status:'Paused',tutors:[{name:'B'}]};
const fresh={...incoming,student_id:'A2',customer_id:'22222222-2222-2222-2222-222222222222'};

test('non-empty profile changes are independent from the grouped contract decision',()=>{
  const {changes}=rosterChanges([old],[incoming,fresh],[link]);
  assert.deepEqual(changes.map(c=>c.kind),['auto','update','new']);
  assert.deepEqual(Object.keys(changes[0].diff),['name','character_name','youtube_channel_id','x_account_id','start_month']);
  assert.deepEqual(Object.keys(changes[1].diff),['contract_plan','status','homeroom_tutor']);
  assert.equal(changes[2].diff.name.after,'New');
  for(const field of ['name','student_id','contract_plan','status'])
    assert.ok(!rosterChanges([],[{...fresh,[field]:''}],[]).changes.some(c=>c.kind==='new'));
});

test('duplicate, reassigned, missing, uncertain and archived identities stay held',()=>{
  for(const rows of [[incoming,incoming],[{...incoming,name:' '}],[{...incoming,customer_id:fresh.customer_id}],
    [{...incoming,notion_page_id:'changed'}],[{...incoming,student_id:'A2'}],[],[{...incoming,tutors:[{unresolved:true}]}]]) {
    assert.deepEqual([...new Set(rosterChanges([old],rows,[link]).changes.map(c=>c.kind))],['held']);
  }
  assert.equal(rosterChanges([old],[incoming],[{...link,review_reason:'baseline'}]).changes[0].kind,'held');
  assert.equal(rosterChanges([],[fresh],[],new Set(['A2'])).changes[0].kind,'held');
});

test('database approval, stale decision, deletion, rejection and reappearance',{skip:!process.env.PGLITE_TEST_MODULE},async t=>{
  const {PGlite}=createRequire(import.meta.url)(process.env.PGLITE_TEST_MODULE);
  const pg=new PGlite();
  t.after(()=>pg.close());
  const db=async(q,args)=>{const r=await pg.query(q,args);return {...r,rowCount:r.affectedRows}};
  await pg.exec(schema);
  await pg.exec(`CREATE TABLE students (student_id text primary key, name text not null, status text,contract_plan text,character_name text,homeroom_tutor text, youtube_channel_id text,x_account_id text,notion_page_id text,lesson_start_date text,updated_at timestamptz,suspension_months int, continued_months int);
    CREATE TABLE roster_student_links (student_id text primary key,customer_id uuid unique, review_reason text);`);
  await db("INSERT INTO students(student_id,name,contract_plan,status,lesson_start_date) VALUES ('A1','Old','Basic','Active','2025-01-01')");
  await db("INSERT INTO roster_student_links VALUES('A1',$1,NULL)",[link.customer_id]);
  const history=[{studentId:'A1',suspensionMonths:3,suspensionStartDate:'2025/01/01'}];
  const sync=async rows=>reconcile(db,await snapshot(db,rows,true),history,await revision(db));
  const student=async()=> (await db("SELECT * FROM students WHERE student_id='A1'")).rows[0];
  const pending=async()=> (await db("SELECT * FROM roster_changes WHERE state='pending' ORDER BY student_id")).rows;
  const rows=[incoming,fresh];
  await sync(rows);
  assert.equal((await student()).name,'New');
  assert.equal((await student()).suspension_months,2);
  assert.equal((await student()).contract_plan,'Basic');
  const [a,b]=await pending();
  assert.equal(await decide(db,a.id,'approve',1,[{...incoming,status:'Other'}],history),false);
  assert.equal(await decide(db,a.id,'reject',1,rows,history),true);
  assert.equal(await decide(db,b.id,'approve',1,rows,history),true);
  assert.equal(await decide(db,b.id,'approve',1,rows,history),false);
  assert.equal((await db('SELECT * FROM roster_student_links')).rows.length,2);
  await sync([{...incoming,contract_plan:'Basic',status:'Active',tutors:[]},fresh]);
  await sync([{...incoming,name:'Another'},fresh]);
  assert.equal((await pending()).length,0);
  const cleared=[{...incoming,start_month:null,x_account_id:''},fresh];
  await sync(cleared);
  assert.equal((await student()).x_account_id,'X');
  assert.equal(await decide(db,(await pending())[0].id,'approve',1,cleared,history),true);
  const result=await student();
  assert.equal(result.continued_months,0);
  assert.equal(result.lesson_start_date,null);
  assert.equal(result.x_account_id,null);
  assert.equal(result.contract_plan,'Pro');
  assert.equal(result.homeroom_tutor,'B');
  await assert.rejects(reconcile(db,await snapshot(db,rows),history,0),/Stale/);
});
