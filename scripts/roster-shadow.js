import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { getClient } from '../src/db/connection.js';
import { getSheets, fetchSuspensionData } from '../src/services/sheetsService.js';
import { fetchProgressFromCache } from '../src/services/cacheService.js';
import { calculateStudentLessonStats } from '../src/services/lessonReportService.js';
import { readDirectFields, directExtensions } from '../src/services/directRosterSources.js';
import { planRoster, mergeFields } from '../src/services/directRoster.js';
import { fetchInternalCustomers, fetchInternalTutors } from '../src/services/internalRoster.js';
import { readStudentHolds, readTrainingTutors } from '../src/services/rosterHolds.js';
import { calendarRoster, compareRosters } from '../src/services/rosterComparison.js';
import { installRosterExport } from '../src/integrations/rosterExport.js';

const env = process.env;
const app = new Hono();
const cache = env.GOOGLE_CACHE_SHEET_ID;
const files = {
  legacy: [cache,'生徒データ!A2:Y','Tutorデータ!A2:I'],
  progress: ['1dwqi8NvrbDDkrwIryYJrOJ2AAg4oBu6v0-CEdR2HrzE',"'24_12_30_フォームの回答 2'!A2:A3"],
  contacts: ['1iqrAhNjW8jTvobkur5N_9r9uUWFHCKqrhxM72X5z-iM',"'❶RAW_生徒様情報'!B2:B3","'RAW_支払い状況'!C14:C15"],
  evaluations: ['1t571fqZJtUjNL7_gH6G2dSNBCmS98LTnDrWEtt7J92k',"'評価結果_2026-11'!B2:B3"],
  suspension: ['17ys2PZpDpffG3j4EQrXiLlwGbFxiNosBqMivL2quVEA',"'フォームの回答 1'!H2:H3"],
  extension: ['1m7P2nsX-M9BGP2RHIj3CjAZiDPs2K9gu1Y_md7xiazQ',"'フォームの回答 1'!E2:E3"],
  satisfaction: ['1z31cWw9dUOXc_nBb9LLdcT6eu0WjSXtoCRiZHWGNmXo',"'フォームの回答 1'!E2:E3"],
  bookings: [env.GOOGLE_SHEET_ID,'レッスン予約データ!A2:A3']
};
const active = () => Date.now() < Date.parse(env.SHADOW_UNTIL);
let running = false, links = [], count = 0;

async function snapshot(fn) {
  const client = await getClient();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='15s'");
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').finally(()=>client.release(true));
  }
}

async function cycle() {
  if (running || !active() || count >= 20) return;
  running = true;
  let phase = 'sheets';
  const record = { run:++count, time:new Date().toISOString(), checks:{} };
  try {
    const raw = env.GOOGLE_CREDENTIALS_JSON.trim();
    const credential = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw,'base64').toString());
    if (credential.client_email !== 'wannav-calendar-service@student-management-487812.iam.gserviceaccount.com')
      throw Error('Unexpected service account');
    record.serviceAccount = true;
    const sheets = getSheets();
    const data = {};
    await Promise.all(Object.entries(files).map(async ([key,[spreadsheetId,...ranges]])=>{
      try {
        const response = await sheets.spreadsheets.values.batchGet({spreadsheetId,ranges});
        data[key] = response.data.valueRanges.map(r=>r.values || []);
        record.checks[key] = 200;
      } catch(e) { record.checks[key] = Number(e.response?.status) || -1; }
    }));
    phase = 'holds';
    const holds = readStudentHolds(['学籍番号',...JSON.parse(env.STUDENT_IDS)].join('\n'));
    const training = readTrainingTutors(['従業員ID,現行ステータス,社内資料ステータス,',
      ...JSON.parse(env.TRAINING_IDS).map(id=>id+',,研修中')].join('\n'));
    const origin = env.ROSTER_CUSTOMER_ORIGIN;
    phase = 'customers';
    const customers = await fetchInternalCustomers(origin,env.WANNAV_CUSTOMER_READ_TOKEN);
    phase = 'staff';
    const staff = await fetchInternalTutors(env.ROSTER_DOCS_ORIGIN,env.WANNAV_TUTOR_READ_TOKEN);
    phase = 'auxiliary';
    const aux = {};
    for (const [name,read] of Object.entries({
      direct:()=>readDirectFields(sheets), extension:()=>directExtensions(sheets),
      progress:()=>fetchProgressFromCache(cache), suspension:()=>fetchSuspensionData()
    })) {
      try { aux[name] = await read(); } catch { record[name] = 'unavailable'; }
    }
    phase = 'compare';
    await snapshot(async client=>{
      const { rows } = await client.query('SELECT *,left(lesson_start_date::text,10) AS start_month FROM students');
      const { rows:tutors } = await client.query('SELECT employee_id, email, status, job_type FROM tutors');
      const plan = planRoster(rows,{holds,origin,customers},links);
      const calendar = calendarRoster(tutors,staff,training);
      const compare = await compareRosters(client,customers,staff,origin,new Date(),holds);
      record.students = rows.length;
      record.eligible = plan.updates.length;
      record.holds = holds.size;
      record.otherHeld = rows.length - plan.updates.length - holds.size;
      record.newOnly = plan.summary.sourceOnly;
      record.guard = plan.updates.every(s=>!holds.has(s.student_id));
      record.rawConflicts = plan.summary.conflicts;
      record.missing = plan.summary.currentOnly;
      record.calendars = calendar.emails.length;
      record.recipients = Object.fromEntries(Object.entries(compare.booking).map(([key,v])=>
        [key,[v.withHolds.before,v.withHolds.added,v.withHolds.missing,v.withHolds.changed]]));
      if (data.legacy) {
        const [students,staffRows] = data.legacy;
        const emails = new Set(staffRows.map(r=>r[4]?.trim().toLowerCase()).filter(Boolean));
        record.calendarDiff = calendar.emails.filter(e=>!emails.delete(e)).length+emails.size;
        const index = new Map(rows.map(s=>[s.student_id,s]));
        const valid = students.filter(r=>r[1]);
        record.legacy = valid.length;
        record.legacyChanges = valid.filter(r=>['student_id','name','status','contract_plan','character_name','homeroom_tutor']
          .some((key,i)=>(index.get(r[1])?.[key]||'')!==(r[i+1]||''))).length;
        if (aux.extension) record.extensionDiff = valid.filter(r=>(aux.extension[r[1]]||'')!==(r[22]||'')).length;
      }
      if (aux.direct && aux.progress && aux.suspension?.length) {
        const suspensions = Object.create(null);
        for (const {studentId,suspensionMonths} of aux.suspension)
          if (suspensionMonths>0) suspensions[studentId]=(suspensions[studentId]||0)+suspensionMonths;
        const stats = await calculateStudentLessonStats(client.query.bind(client));
        record.fieldDiff = {};
        record.scores = aux.direct.scoresAvailable;
        for (const row of plan.updates) {
          const next = mergeFields(row,{...aux.direct,progress:aux.progress,suspensions},stats[row.student_id]);
          for (const [k,value] of Object.entries(next))
            if (value!==row[k]) record.fieldDiff[k]=(record.fieldDiff[k]||0)+1;
        }
      }
      const map = new Map(links.map(r=>[r.student_id,r]));
      for (const r of plan.records) map.set(r.student_id,r);
      links = [...map.values()];
    });
    record.completed = Object.values(record.checks).every(code=>code===200)
      && !!record.fieldDiff && record.scores && record.extensionDiff !== undefined;
  } catch { record.failed = phase; }
  finally { console.log('SHADOW',JSON.stringify(record)); running=false; }
}

app.get('/health', c=>c.text('OK'));
app.use('*',async(c,next)=>active()?next():c.body(null,404));
installRosterExport(app,{db:(sql,params)=>snapshot(client=>client.query(sql,params)),
  env:{ROSTER_CALENDAR_SHA256:env.GAS_DIGEST, ROSTER_ASSIGNMENTS_SHA256:env.GAS_DIGEST,
    ROSTER_CALENDAR_UNTIL:env.SHADOW_UNTIL, ROSTER_ASSIGNMENTS_UNTIL:env.SHADOW_UNTIL}});
serve({fetch:app.fetch,port:Number(env.PORT||10000),hostname:'0.0.0.0'});
void cycle();
setInterval(cycle, 120000);
