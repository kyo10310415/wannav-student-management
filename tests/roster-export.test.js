import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { installRosterExport, buildRosterExport } from '../src/integrations/rosterExport.js';

test('roster export requires a dedicated live bearer, never returns upstream errors', async () => {
  const token = randomBytes(32).toString('base64url');
  const env = { ROSTER_EXPORT_SHA256: createHash('sha256').update(token).digest('hex') };
  let calls = 0;
  const app = new Hono();
  installRosterExport(app, { env, read: async () => {
    if (++calls > 1) throw Error('private');
    return { version: 1 };
  } });
  const path = '/integrations/roster/v1/cache';
  const headers = { Authorization: 'Bearer ' + token };
  assert.equal((await app.request(path,{headers})).status,404);
  env.ROSTER_EXPORT_UNTIL = new Date(Date.now()+60000).toISOString();
  assert.equal((await app.request(path)).status,401);
  assert.equal((await app.request(path,{method:'POST',headers})).status,404);
  assert.equal(calls,0);
  const ok = await app.request(path,{headers});
  assert.equal(ok.status,200);
  assert.match(ok.headers.get('cache-control'),/no-store/);
  const failure = await app.request(path,{headers});
  assert.equal(failure.status,503);
  assert.equal(await failure.text(),'');
});

test('protected export retains missing students and training tutors, excludes private columns', () => {
  const current = ['A','B'].map(student_id=>({student_id,name:'Example',contract_plan:'Plan',discord_url:'private'}));
  const tutors = ['X','Y'].map(employee_id=>({employee_id,status:'アクティブ',job_type:'Tutor',
    name:'Tutor',email:employee_id+'@example.test'}));
  const data=buildRosterExport(current,tutors,[{...current[0],customer_id:randomUUID()}],
    [tutors[0]],'https://example.test',new Set(['B']),new Set(['Y']));
  assert.equal(data.studentCount,2);
  assert.equal(data.tutorCount,2);
  assert.equal(data.held,1);
  assert.ok(!JSON.stringify(data).includes('private'));
});

for (const path of ['gas-notion-cache-sync.js','docs/gas-cache-full-modified.gs']) {
  const code=readFileSync(new URL('../'+path,import.meta.url),'utf8');
  function fixture() {
    const data={version:1,held:357,training:3,studentCount:357,tutorCount:3,
      students:Array.from({length:357},(_,i)=>({student_id:'S'+i,name:'Example'})),
      tutors:Array.from({length:3},(_,i)=>({employee_id:'T'+i,name:'Tutor',status:'アクティブ',
        job_type:'Tutor',email:i+'@example.test'}))};
    const calls=[];
    const sheet={getLastRow:()=>360,getMaxRows:()=>360,getRange:(...range)=>({
      setValues:rows=>calls.push({range,rows}),clearContent:()=>calls.push({range}),setFontWeight(){}
    })};
    const ctx=vm.createContext({Logger:{log(){}},SpreadsheetApp:{openById:()=>({getSheetByName:()=>sheet})},
      PropertiesService:{getScriptProperties:()=>({getProperty:()=> 'x'.repeat(43)})},
      UrlFetchApp:{fetch:(url,options)=>{
        assert.ok(url.endsWith('/integrations/roster/v1/cache'));
        assert.equal(options.followRedirects,false);
        return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(data)};
      }}});
    vm.runInContext(code,ctx);
    return {ctx,calls,data};
  }
  test(path+' stops before any sheet writes on incomplete or ambiguous rosters',()=>{
    assert.doesNotMatch(code,/api\.notion\.com|NOTION_.*TOKEN/);
    for(const change of [d=>d.students.pop(), d=>d.training=0, d=>d.tutors[0].email='',
      d=>d.tutors[0].employee_id='T1', d=>d.students[1].student_id='S0']) {
      const {ctx,calls,data}=fixture();
      change(data);
      assert.throws(()=>ctx.readProtectedRoster_());
      assert.equal(calls.length,0);
    }
  });
  test(path+' preserves legacy lookup columns and clears trailing data only after writes',()=>{
    const {ctx,calls,data}=fixture();
    data.students[0].name='=TEST()';
    ctx.syncStudentsToSheet({S0:{url:'synthetic'}},{},{},{},{},{},{S0:'outcome'});
    ctx.syncTutorsToSheet();
    const students=calls.find(c=>c.range[2]===357).rows;
    assert.equal(students[0].length,26);
    assert.equal(students[0][2],"'=TEST()");
    assert.equal(students[0][8],'synthetic');
    assert.equal(students[0][22],'outcome');
    assert.equal(calls.find(c=>c.range[2]===3).rows[0][4],'0@example.test');
    assert.deepEqual(calls[2].range,[359,1,2,26]);
  });
}
