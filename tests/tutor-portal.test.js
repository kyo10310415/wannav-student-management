import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { calculateStudentLessonStats } from '../src/services/lessonReportService.js';
import { Hono } from 'hono';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { portalRoutes, correctionRoutes } from '../src/routes/tutorPortal.js';
import { transaction, validateSubmission, saveManual, manualOptions } from '../src/services/tutorPortalReports.js';
import { unsubmittedSlots } from '../src/services/portalReminders.js';
import { fetchAutoReportTranscript } from '../src/services/driveService.js';
import * as reference from '../src/services/lessonReferenceService.js';
import reports from '../src/routes/lessonReports.js';

const env = {CENTRAL_API_TOKEN:randomBytes(32).toString('hex'),TUTOR_PORTAL_ENABLED:'true'};
const headers = {authorization:'Bearer '+env.CENTRAL_API_TOKEN,'content-type':'application/json'};
const post = (body,extra={})=>({method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
const fixture = {
  report_id:randomUUID(), reservation_id:randomUUID(),calendar_event_id:'a',student_id:'0001',
  lesson_date:'2026-12-20',lesson_time:'12:30',tutor_id:'T1',confirmed_by:'fixture@oneloopinc.net',
  confirmed_at:'2026-12-20T05:00:00.000Z',lesson_result:'実施済み',lesson_number:'1',mission_submission:'提出済み'
};

test('dedicated credential, browser exclusion, size limits, disabled-by-default, admin checks',async()=>{
  let calls = 0;
  const run = async()=>{ calls++; return {success:true}; };
  const app = portalRoutes(env,run);
  for(const extra of [{origin:'https://example.invalid'},{cookie:'x=y'},{authorization:'Bearer '+randomUUID()}]) {
    assert.equal((await app.request('/lesson-reports',post(fixture,extra))).status,401);
  }
  assert.equal((await app.request('/lesson-reports',post('a'.repeat(17000)))).status,413);
  assert.equal((await portalRoutes({},run).request('/lesson-reports',post(fixture))).status,404);
  const admin = new Hono();
  admin.use('*',async(c,next)=>{c.set('authenticatedUser',{role:'leader'});return next();});
  admin.route('/manage',correctionRoutes(env,run));
  assert.equal((await admin.request('/manage',post({}))).status,403);
  assert.equal(calls,0);
  assert.equal((await app.request('/lesson-reports',post(fixture))).status,200);
  assert.equal(calls,1);
});

test('manual reports pause during migration and deletion stays closed after switch',async t=>{
  const before = process.env.TUTOR_PORTAL_ENABLED;
  const ready = process.env.TUTOR_PORTAL_SCHEMA_READY;
  process.env.TUTOR_PORTAL_SCHEMA_READY='true';
  process.env.TUTOR_PORTAL_ENABLED='false';
  t.after(()=>{if (ready===undefined) delete process.env.TUTOR_PORTAL_SCHEMA_READY; else process.env.TUTOR_PORTAL_SCHEMA_READY=ready;});
  assert.equal((await reports.request('/',post(fixture))).status,503);
  process.env.TUTOR_PORTAL_ENABLED='true';
  t.after(()=>{if (before===undefined) delete process.env.TUTOR_PORTAL_ENABLED; else process.env.TUTOR_PORTAL_ENABLED=before;});
  assert.equal((await reports.request('/1',{method:'DELETE'})).status,403);
});

test('validates server identities, dates, results, PRO and planned material before saving',()=>{
  validateSubmission(fixture);
  validateSubmission({...fixture,lesson_number:'PROプラン',pro_curriculum:'バズコンテンツ量産術',pro_text_number:'3'});
  for (const invalid of [{lesson_date:'2026-02-30'},{confirmed_by:'a@example.net'},{lesson_time:'09:90'},
    {lesson_number:'未確認'},{lesson_number:'PROプラン'},{lesson_number:'29'},{tutor_name:'forged'},
    {lesson_result:'Tutor都合でリスケ',lesson_number:null},{lesson_result:'審査のみ'}]) {
    assert.throws(()=>validateSubmission({...fixture,...invalid}));
  }
});

test('accepts zero as a material number while rejecting missing and invalid numbers',()=>{
  const pro = {...fixture,lesson_number:'PROプラン',pro_curriculum:'バズコンテンツ量産術',pro_text_number:'0'};
  validateSubmission({...fixture,lesson_number:'0'});
  validateSubmission(pro);
  assert.equal(reference.resolveLessonReference({lesson_number:'0'}).nextLessonKey,'1');
  assert.equal(reference.resolveLessonReference(pro).lessonKey,'Pro_バズ_0');
  assert.equal(reference.resolveLessonReference(pro).nextLessonKey,'Pro_バズ_1');
  for (const num of ['',null,'00','-1','0.5']) {
    assert.throws(()=>validateSubmission({...fixture,lesson_number:num}));
    assert.throws(()=>validateSubmission({...pro,pro_text_number:num}));
  }
  assert.throws(()=>validateSubmission({...pro,pro_text_number:'13'}));
});

test('rollback on write error; never leak database messages',async()=>{
  const calls=[];
  const run=work=>transaction(work,async()=>({
    query:async sql=>{calls.push(sql);if (sql.startsWith('SELECT')) throw Error('private test exception');},
    release:()=>calls.push('released')
  }));
  const response = await portalRoutes(env,run).request('/lesson-reports',post(fixture));
  assert.equal(response.status,503);
  assert.doesNotMatch(await response.text(),/private test/);
  assert.deepEqual(calls.slice(-2),['ROLLBACK','released']);
});

test('remote submissions suppress only their own reminders, invalid status never triggers a notice',async()=>{
  const options={...env,TUTOR_PORTAL_URL:'https://portal.invalid',PORTAL_STATUS_TOKEN:randomBytes(32).toString('hex')};
  const second={...fixture,slot_id:randomUUID(),lesson_time:'16:30',calendar_event_id:'b'};
  const db=async()=>({rows:[{...fixture,slot_id:fixture.reservation_id},second]});
  const request=async(url,init)=>{
    assert.equal(url.searchParams.get('date'),fixture.lesson_date);
    assert.equal(init.headers.Authorization,'Bearer '+options.PORTAL_STATUS_TOKEN);
    return Response.json({submissions:[fixture]});
  };
  assert.deepEqual(await unsubmittedSlots(fixture.lesson_date,db,options,request),[second]);
  for (const invalid of [new Response(null,{status:503}),Response.json({submissions:[{}]})]) {
    await assert.rejects(unsubmittedSlots(fixture.lesson_date,db,options,async()=>invalid));
  }
});

test('multi-slot transcript lookup requires an exact date, JST time, folder and single file',async()=>{
  const files=['12:30','16:30'].map(id=>({id,name:fixture.lesson_date+' '+id+' JST'}));
  const drive={files:{list:async({pageSize})=>({data:{files:pageSize===100?[{id:'folder'}]:files}})}};
  const docs={documents:{get:async({documentId})=>({data:{tabs:[{tabProperties:{title:'文字起こし'},
    documentTab:{body:{content:[{paragraph:{elements:[{textRun:{content:documentId}}]}}]}}}]}})}};
  const get=time=>fetchAutoReportTranscript(fixture.student_id,fixture.lesson_date,{drive,docs},time);
  assert.equal((await get('12:30')).transcript,'12:30');
  assert.equal(await get('13:00'),null);
  files.push(files[0]);
  assert.equal(await get('12:30'),null);
});

async function moduleWithFixtures(relative,db,bindings) {
  const source=(await readFile(new URL(relative,import.meta.url),'utf8')).replace(/^import[\s\S]*?;\r?\n/gm,'');
  globalThis.portalFixture={query:db.query.bind(db),process:{env},...bindings};
  try {
    const code='const {'+Object.keys(globalThis.portalFixture).join(',')+'}=globalThis.portalFixture;\n'+source;
    return await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  } finally { delete globalThis.portalFixture; }
}

const PGlite = process.env.PGLITE_TEST_MODULE && createRequire(import.meta.url)(process.env.PGLITE_TEST_MODULE).PGlite;
test('isolated PostgreSQL migration, reschedules, handoff, two reports/day, idempotence and audited corrections',
  {skip:!PGlite},async t=>{
  const db = new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE students(student_id text PRIMARY KEY,name text,homeroom_tutor text);
    CREATE TABLE lessons(id serial PRIMARY KEY,calendar_event_id text UNIQUE,student_id text,lesson_date timestamp,lesson_time text,tutor_name text,title text,description text,meet_link text,updated_at timestamp);
    CREATE TABLE lesson_reports(id serial PRIMARY KEY,student_id text,lesson_date date,lesson_result text,
      lesson_number text,pro_curriculum text,pro_text_number text,mission_submission text,reported_by text,
      tutor_name text,reported_at timestamp,updated_at timestamp,report_origin text,auto_evidence_file_id text, UNIQUE(student_id,lesson_date));
    CREATE TABLE minutes(id serial PRIMARY KEY,student_id text,lesson_date date,lesson_number text,drive_file_id text,
      generated_text text,updated_at timestamp,created_at timestamp,student_name text,drive_file_name text,
      transcript text,template_id integer,tutor_name text,tutor_employee_id text,quality_evaluation jsonb);
    CREATE TABLE minutes_templates(id integer,template_text text);
    CREATE TABLE lesson_contents(lesson_number text,title text,content text);
    CREATE UNIQUE INDEX idx_minutes_student_date ON minutes(student_id,lesson_date);
    CREATE TABLE tutors(employee_id text,name text,team text);
    CREATE TABLE booking_tutor_accounts(employee_id text,tutor_name text,notion_name text,email text);
    CREATE TABLE helper_requests(student_id text,lesson_date date,lesson_time text,status text,accepted_by_tutor_id text,accepted_at timestamptz);
    CREATE SCHEMA wannav_active;
    CREATE VIEW wannav_active.lessons AS SELECT * FROM public.lessons WHERE student_id<>'archived' WITH LOCAL CHECK OPTION;
    CREATE VIEW wannav_active.students AS SELECT * FROM public.students WHERE student_id<>'archived' WITH LOCAL CHECK OPTION;
    INSERT INTO students VALUES ('0001','Test','T');
    INSERT INTO tutors VALUES ('T1','Test'),('T2','Helper');
    INSERT INTO booking_tutor_accounts VALUES ('T1','Test','T','fixture@oneloopinc.net'),('T2','Helper','H','helper@oneloopinc.net');
    INSERT INTO lessons(calendar_event_id,student_id,lesson_date,lesson_time,tutor_name)
      VALUES ('a','0001','2026-12-20','12:30','T'),('b','0001','2026-12-20','16:30','T');
    INSERT INTO lesson_reports(student_id,lesson_date,lesson_result,lesson_number) VALUES ('0001','2026-11-10','実施済み','3');
  `);
  await db.exec(await readFile(new URL('../src/db/tutor-portal.sql',import.meta.url),'utf8'));
  await db.exec(`
    CREATE VIEW tutor_portal.accounts AS SELECT employee_id,email,'crew' AS role FROM booking_tutor_accounts;
    CREATE TABLE tutor_portal.roster(student_id text,owner text,restricted boolean);
    INSERT INTO tutor_portal.roster VALUES ('0001','T1',true);
  `);
  const run = work => transaction(work,async()=>({query:db.query.bind(db),release(){}}));
  const app = portalRoutes(env,run);
  const admin = new Hono();
  admin.use('*',async(c,next)=>{c.set('authenticatedUser',{role:'admin',email:'admin@example.test'});return next();});
  admin.route('/manage',correctionRoutes(env,run));
  const slots = async()=>(await db.query('SELECT * FROM tutor_portal.slot_owners ORDER BY lesson_time')).rows;
  assert.equal((await slots())[0].employee_id,null);
  const {matchCalendars}=await import('../src/services/portalCalendars.js');
  const sheetRow={calendar_event_id:'a',lesson_date:'2026-12-20',lesson_time:'12:30',
    student_id:'0001',tutor_email:'fixture@oneloopinc.net'};
  const match=rows=>matchCalendars(db.query.bind(db),rows,new Map([['0001',{email:sheetRow.tutor_email}]]));
  await match([{...sheetRow,tutor_email:'helper@oneloopinc.net'},{...sheetRow,lesson_time:'14:00'}]);
  assert.equal((await slots())[0].employee_id,null);
  await match([sheetRow]);
  assert.equal((await slots())[0].employee_id,'T1');
  assert.equal((await slots())[1].employee_id,null);
  const sync = (event,time) => db.query(`SELECT tutor_portal.sync_lesson($1,'0001','T','2026-12-20',NULL,NULL,NULL,$2,$3)`,
    [event,time,fixture.confirmed_by.toUpperCase()]);
  await sync('a','12:30');
  await sync('b','16:30');
  const [a,b] = await slots();
  const first={...fixture,reservation_id:a.slot_id};
  const second={...fixture,report_id:randomUUID(),reservation_id:b.slot_id,calendar_event_id:'b',lesson_time:'16:30'};
  const submit = async body=>(await app.request('/lesson-reports',post(body))).status;
  assert.equal(await submit(first),409);
  await db.exec('UPDATE tutor_portal.roster SET restricted=false');
  assert.equal(await submit({...first,tutor_id:'T2'}),409);
  assert.equal(await submit(first),200);
  assert.equal(await submit(first),200);
  assert.equal(await submit({...first,lesson_number:'2'}),409);
  assert.equal(await submit({...first,report_id:randomUUID()}),409);
  const pending=await unsubmittedSlots(first.lesson_date,db.query.bind(db),{
    ...env,TUTOR_PORTAL_URL:'https://portal.invalid',PORTAL_STATUS_TOKEN:randomBytes(32).toString('hex')
  },async()=>Response.json({submissions:[]}));
  assert.deepEqual(pending.map(slot=>slot.slot_id),[b.slot_id]);
  await db.exec("INSERT INTO helper_requests VALUES ('0001','2026-12-20','16:30','accepted','T2','2026-12-19T01:00Z')");
  assert.equal(await submit(second),409);
  assert.equal(await submit({...second,tutor_id:'T2',confirmed_by:'helper@oneloopinc.net'}),200);
  assert.equal((await db.query("SELECT count(*)::int n FROM tutor_portal.lesson_reports WHERE lesson_date='2026-12-20'")).rows[0].n,2);
  assert.equal((await calculateStudentLessonStats(db.query.bind(db)))['0001'].completed_count,3);
  const minutes=await moduleWithFixtures('../src/jobs/minutesAutoGenerate.js',db,{
    ...reference,fetchAutoReportTranscript:async(_student,_day,_deps,time)=>({fileId:time,fileName:time,transcript:time}),
    isVerifiedMinutesQualityEvaluation:q=>q?.verified,getPreviousMinutesContext:async()=>null,
    buildMinutesResult:async input=>({generatedText:input.transcript,qualityEvaluation:{verified:true}})
  });
  const range={startDate:first.lesson_date,endDate:first.lesson_date};
  assert.equal((await minutes.minutesAutoGenerate(range)).generated,2);
  assert.equal((await minutes.minutesAutoGenerate(range)).generated,0);
  assert.deepEqual((await db.query('SELECT generated_text,tutor_employee_id FROM minutes ORDER BY generated_text')).rows,[
    {generated_text:'12:30',tutor_employee_id:'T1'},{generated_text:'16:30',tutor_employee_id:'T2'}
  ]);
  const request = {request_id:randomUUID(),report_id:first.report_id,reason:'誤り',requested_by:first.confirmed_by,changes:{lesson_number:'2'}};
  assert.equal((await app.request('/corrections',post(request))).status,200);
  assert.equal((await app.request('/corrections',post(request))).status,200);
  assert.equal((await (await admin.request('/manage')).json()).requests.length,1);
  const decision = {request_id:request.request_id,action:'approve',reason:'確認済み'};
  assert.equal((await admin.request('/manage',post(decision))).status,200);
  assert.equal((await admin.request('/manage',post(decision))).status,409);
  assert.equal(await submit(first),200);
  const state = await (await app.request('/reports/'+first.report_id,{headers})).json();
  assert.equal(state.report.lesson_number,'2');
  assert.equal(state.report.mission_submission,'提出済み');
  assert.equal(state.correction_status,'approved');
  const rejected = {...request,request_id:randomUUID(),changes:{lesson_number:'4'}};
  assert.equal((await app.request('/corrections',post(rejected))).status,200);
  assert.equal((await admin.request('/manage',post({...decision,request_id:rejected.request_id,action:'reject'}))).status,200);
  assert.equal((await db.query('SELECT count(*)::int n FROM tutor_portal.corrections WHERE decided_by IS NOT NULL')).rows[0].n,2);
  const [original]=(await db.query('SELECT * FROM lesson_reports WHERE portal_reservation_id=$1',[a.slot_id])).rows;
  const direct={action:'correct',reason:'確認',expected:original,id:original.id,changes:{lesson_result:'無断キャンセル'}};
  assert.equal((await admin.request('/manage',post(direct))).status,200);
  assert.equal((await admin.request('/manage',post(direct))).status,409);
  const completion=await moduleWithFixtures('../src/services/lessonCompletionService.js',db,{});
  const checks=await completion.resolveLessonCompletionItems(['a','b','c',undefined].map(calendarEventId=>({
    studentId:first.student_id,lessonDate:first.lesson_date,calendarEventId
  })));
  assert.deepEqual(checks.map(row=>row.completed),[false,true,false,true]);
  await sync('a','13:30');
  await db.exec("UPDATE lessons SET tutor_name='Test' WHERE calendar_event_id='a'");
  assert.equal((await slots()).length,3);
  const moved = (await slots())[1];
  assert.notEqual(moved.slot_id,a.slot_id);
  const review = {...first,reservation_id:moved.slot_id,report_id:randomUUID(),lesson_time:'13:30',lesson_result:'審査のみ'};
  delete review.lesson_number; delete review.mission_submission;
  assert.equal(await submit(review),200);
  assert.equal((await db.query('SELECT count(*)::int n FROM lesson_reports')).rows[0].n,3);
  await sync('c','9:00');
  await db.exec("DELETE FROM lessons WHERE calendar_event_id='c'");
  const cancelled = {...first,calendar_event_id:'c',lesson_time:'09:00',reservation_id:(await slots())[0].slot_id,report_id:randomUUID()};
  assert.equal(await submit(cancelled),409);
  assert.equal(await submit({...cancelled,lesson_result:'Tutor都合でリスケ'}),200);
  assert.deepEqual((await calculateStudentLessonStats(db.query.bind(db)))['0001'],{
    lesson_progress:'3',absence_count:1,completed_count:2,total_reports:4
  });

  const crew={email:fixture.confirmed_by,role:'crew',notion_name:'T',tutor_name:'Test'};
  const manual=r=>run(q=>saveManual(q,r,crew));
  assert.equal((await manualOptions(db.query.bind(db),'0001',first.lesson_date,crew)).slots.length,4);
  await assert.rejects(run(q=>saveManual(q,second,{...crew,notion_name:'not-assigned'})),{status:403});
  await assert.rejects(manual({...second,reservation_id:null}),{status:409});
  await assert.rejects(manual({...second,reservation_id:randomUUID()}),{status:409});
  const row=await manual({...second,lesson_number:'7'});
  assert.equal(row.report_origin,'manual');
  assert.equal((await manual({...second,lesson_number:'8'})).id,row.id);
  const receipt=(await db.query('SELECT submitted FROM tutor_portal.receipts WHERE reservation_id=$1',[b.slot_id])).rows[0];
  assert.equal(receipt.submitted.lesson_number,'1');
  assert.equal(await submit(receipt.submitted),200);
  assert.equal((await db.query('SELECT lesson_number FROM lesson_reports WHERE id=$1',[row.id])).rows[0].lesson_number,'8');
  assert.equal((await db.query('SELECT lesson_number FROM minutes WHERE portal_reservation_id=$1',[b.slot_id])).rows[0].lesson_number,'8');
  assert.equal((await db.query('SELECT count(*)::int n FROM lesson_reports')).rows[0].n,4);
  await sync('manual-first','18:30');
  const last=(await slots()).at(-1);
  const late={...first,calendar_event_id:'manual-first',lesson_time:'18:30',report_id:randomUUID(),reservation_id:last.slot_id};
  const entered=await manual({...late,lesson_number:'0'});
  assert.equal((await db.query('SELECT reservation_id FROM tutor_portal.lesson_reports WHERE id=$1',[entered.id])).rows[0].reservation_id,last.slot_id);
  assert.equal(await submit(late),200);
  assert.equal(await submit(late),200);
  assert.equal((await (await app.request('/reports/'+late.report_id,{headers})).json()).report.lesson_number,'0');
  assert.equal((await db.query('SELECT count(*)::int n FROM lesson_reports')).rows[0].n,5);
  const daily={...first,lesson_date:'2026-12-19',reservation_id:null};
  const saved=await manual(daily);
  assert.equal((await manual({...daily,lesson_number:'5'})).id,saved.id);
  await db.query("SELECT tutor_portal.sync_lesson('late','0001','T','2026-12-19',NULL,NULL,NULL,'12:30',$1)",[fixture.confirmed_by]);
  const newSlot=(await slots()).find(s=>s.calendar_event_id==='late');
  await assert.rejects(manual({...daily,reservation_id:newSlot.slot_id}),{status:409});
  assert.equal(await submit({...daily,report_id:randomUUID(),reservation_id:newSlot.slot_id,calendar_event_id:'late'}),409);
});
