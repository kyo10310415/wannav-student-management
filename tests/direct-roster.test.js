import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Hono } from 'hono';
import { planRoster, mergeFields, applyDirectRoster, syncDirectRoster } from '../src/services/directRoster.js';
import { readDirectFields, directExtensions } from '../src/services/directRosterSources.js';
import { installRosterExport } from '../src/integrations/rosterExport.js';

test('existing holds, new conflicts, identity changes and unregistered students stay pending', () => {
  const rows = ['A','B','C','D','E'].map(student_id => ({student_id,contract_plan:'Plan',name:'Name'}));
  const customers = [...rows.slice(0,4), {...rows[0],student_id:'F'}].map(r=>({...r,customer_id:randomUUID()}));
  customers[2].name = 'Changed';
  const sources = { customers, origin:'https://example.test', holds:new Set(['B']) };
  const first = planRoster(rows,sources,[{student_id:'D',customer_id:randomUUID()}]);
  assert.deepEqual(first.updates,[rows[0]]);
  assert.deepEqual(first.records.map(r=>r.review_reason),[null,'baseline','conflict','identity','missing','unregistered']);
  customers[2].name = 'Name';
  const again = planRoster([...rows,{...rows[0],student_id:'F'}],sources,first.records);
  assert.deepEqual(again.updates,[rows[0]]);
  assert.deepEqual(again.records,[]);
});

function sheets(responses) {
  return { spreadsheets:{ values:{ batchGet: async ({ranges})=>{
    assert.ok(!ranges.some(r=>/生徒データ!|Tutorデータ!/.test(r)));
    return {data:{valueRanges:responses.shift().map(values=>({values}))}};
  }}}};
}

test('JST year rollover, payment columns, scores, progress and normalized extension results',async()=>{
  const input = sheets([
    [[[' A ']], [['chat']], [['キャラ選択']], [['2026/12','2027/01']]],
    [[['A']],[['済']], [['']]],
    [[['A','','1','2','3','4','5','6','7']]],
    [[['test－01'],[' TEST-01 ']], [['old'],['延長']]]
  ]);
  const data = await readDirectFields(input,new Date('2026-12-31T15:01:00Z'));
  const row = mergeFields({student_id:'A',status:'old',continued_months:7},
    {...data,progress:{A:'8'},suspensions:null},{lesson_progress:'9',absence_count:0});
  assert.equal(row.payment_year_month_current,'2027/1');
  assert.equal(row.payment_status_current_month,'未払い');
  assert.equal(row.payment_status_last_month,'済');
  assert.equal(row.result_overall,'7');
  assert.equal(row.text_type,'新');
  assert.equal(row.discord_url,'chat');
  assert.equal(row.lesson_progress,'9');
  assert.equal(row.continued_months,7);
  assert.ok(!('status' in row));
  assert.equal((await directExtensions(input))['TEST-01'],'延長');
});

test('continued months use the database calendar day when DATE is decoded as a Date', () => {
  const input = {fields:new Map(), progress:{}, suspensions:{A:1}};
  const row = {student_id:'A', lesson_start_date:new Date('2020-01-01T00:00:00+09:00'), start_month:'2020-01-01'};
  const result = mergeFields(row, input);
  assert.ok(result.continued_months > 0);
  assert.equal(result.continued_months, mergeFields({student_id:'A', lesson_start_date:'2020-01-01'}, input).continued_months);
});

test('invalid month or concurrent writer fails closed and direct sync defaults off',async()=>{
  await assert.rejects(syncDirectRoster({}),/disabled/);
  await assert.rejects(readDirectFields(sheets([[[['A']],[['chat']],[],[['wrong']]]])),/month/);
  const calls=[];
  const busy = async sql=>{calls.push(sql);return {rows:[{acquired:false}]}};
  assert.deepEqual(await applyDirectRoster(busy), { skipped: 'already-running' });
  assert.equal(calls.at(-1),'ROLLBACK');
  await assert.rejects(applyDirectRoster(busy, {}, {}, undefined, true), /already running/);
});

test('calendar and satisfaction feeds require separate credentials and return only necessary fields',async()=>{
  const app = new Hono(), env = {}, tokens = {};
  for (const key of ['CALENDAR','ASSIGNMENTS']) {
    tokens[key]=randomBytes(32).toString('base64url');
    env['ROSTER_'+key+'_SHA256']=createHash('sha256').update(tokens[key]).digest('hex');
    env['ROSTER_'+key+'_UNTIL']=new Date(Date.now()+60000).toISOString();
  }
  installRosterExport(app,{env,db:async()=>({rows:[{email:'T@example.test',student_id:'A',employee_id:'T'}]})});
  const get=(path,key)=>app.request('/integrations/roster/v1/'+path,{headers:{Authorization:'Bearer '+tokens[key]}});
  assert.equal((await get('calendar','ASSIGNMENTS')).status,401);
  assert.deepEqual(await (await get('assignments','ASSIGNMENTS')).json(),{version:1,employees:{A:'T'}});
  assert.deepEqual(await (await get('calendar','CALENDAR')).json(),{version:1,emails:['t@example.test']});
});

for (const file of ['docs/gas-cache-full-modified.gs','gas-notion-cache-sync.js']) {
  test(file+' scheduled job has no roster tab dependencies',()=>{
    const ctx={Logger:{log(){}}},calls=[];
    vm.runInNewContext(readFileSync(file,'utf8'),ctx);
    for(const key of ['syncProgressToSheet','syncSatisfactionData','updateSyncMetaSheet'])
      ctx[key]=()=>calls.push(key);
    ctx.syncAllData();
    assert.deepEqual(calls,['syncProgressToSheet','syncSatisfactionData','updateSyncMetaSheet']);
  });
}
