import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getClient } from '../db/connection.js';
import { BOOKING_HANDOVER_SCHEMA } from '../db/booking-handover-schema.js';
import { createActiveRoster } from '../db/activeRoster.js';
import { importReviewedBookingMonth } from './bookingHandoverImport.js';
import { stageRoster } from './rosterCutover.js';
import { applyDirectRoster, directInputs } from './directRoster.js';

export async function loadRelease(env) {
  const parts = Object.keys(env).filter(k => /^ROSTER_PART_\d+$/.test(k));
  const bytes = gunzipSync(Buffer.from(parts.map((_,i)=>env['ROSTER_PART_'+i]).join(''),'base64'),
    {maxOutputLength:1024*1024});
  if (createHash('sha256').update(bytes).digest('hex') !== env.ROSTER_RELEASE_SHA256)
    throw Error('Release checksum mismatch');
  const data = JSON.parse(bytes);
  const lessons = JSON.parse(data.lessons);
  if (data.holds.length !== 2 || new Set(data.holds).size !== 2 || data.transfers.length !== 7 ||
      lessons.length !== 35 || lessons.filter(l=>l.hold).length !== 1 ||
      lessons.filter(l=>l.reminderOnly).length !== 29 || lessons.filter(l=>l.to).length !== 5)
    throw Error('Incomplete release');
  const dir = await mkdtemp(join(tmpdir(),'roster-'));
  for (const [key,field] of Object.entries({ROSTER_STUDENT_HOLDS_CSV:'students',
    ROSTER_TUTOR_HOLDS_CSV:'training',ROSTER_CUTOVER_FILE:'decisions',REVIEWED_LESSONS_FILE:'lessons'})) {
    env[key] = join(dir,field);
    await writeFile(env[key],data[field],{mode:0o600, flag:'wx'});
  }
  env.BOOKING_NOTIFICATION_HOLDS = JSON.stringify(data.holds);
  return data.transfers;
}

// Only the reviewed pair may be supplied during the paused deployment. No roster-wide backfill.
export async function applyReviewedTutorPair(db, env) {
  if (!env.ROSTER_INSTALL?.startsWith('tutor-pair:')) return;
  const [, studentId, employeeId, extra] = env.ROSTER_INSTALL.split(':');
  if (env.BOOKING_DELIVERY_PAUSED !== 'true' || extra !== undefined ||
      !/^OL[A-Z]{2}\d{6}-[A-Z]{2}$/.test(studentId) || !/^TU[A-Z]{2}\d{4}-[A-Z]{2}$/.test(employeeId) ||
      JSON.parse(env.BOOKING_NOTIFICATION_HOLDS).includes(studentId)) throw Error('Invalid tutor pair');
  await db('BEGIN');
  await db("SET LOCAL lock_timeout='4s'");
  const tutor = await db(`UPDATE tutors SET notion_name='ごう', updated_at=now()
    WHERE employee_id=$1 AND tutor_name='ごう先生' AND status='アクティブ' AND job_type='Tutor'
      AND notion_name IS NULL AND NOT EXISTS (SELECT 1 FROM tutors WHERE notion_name='ごう')`, [employeeId]);
  const student = await db(`UPDATE students SET homeroom_tutor='かずは先生', updated_at=now()
    WHERE student_id=$1 AND status='アクティブ' AND contract_plan='エントリープラン'
      AND homeroom_tutor IS NULL AND NOT EXISTS (SELECT 1 FROM booking_handover_months WHERE student_id=$1)
      AND NOT EXISTS (SELECT 1 FROM handover_assignments WHERE student_id=$1 AND handover_tutor_name IS NOT NULL)`, [studentId]);
  const verified = await db(`SELECT 1 FROM tutors t, students s WHERE t.employee_id=$1 AND t.notion_name='ごう'
    AND t.tutor_name='ごう先生' AND s.student_id=$2 AND s.homeroom_tutor='かずは先生'
    AND s.contract_plan='エントリープラン'`, [employeeId, studentId]);
  if (verified.rowCount !== 1 || tutor.rowCount !== student.rowCount) throw Error('Review changed');
  await db('COMMIT');
  console.log('Reviewed tutor pair verified', tutor.rowCount);
}

// The first deployment is opt-in. A subsequent process must never replay initial corrections.
export async function startRosterRelease(env=process.env) {
  let client, phase='configuration';
  try {
    const transfers = await loadRelease(env);
    if (env.BOOKING_DELIVERY_PAUSED !== 'true' &&
        (env.BOOKING_HANDOVER_BY_MONTH !== 'true' || env.ROSTER_DIRECT_SYNC !== 'true')) {
      throw Error('Reviewed delivery requires roster and route checks');
    }
    console.log('Reviewed holds loaded: 2 students, 1 booking');
    client = await getClient();
    const db = client.query.bind(client);
    const state = async () => (await db(`SELECT max(version) AS version,
      to_regclass('wannav_active.students') IS NOT NULL AS ready FROM public.migration_history`)).rows[0];
    const initial = await state();
    if (initial.ready && initial.version >= 70) {
      phase='reviewed tutor assignments';
      await applyReviewedTutorPair(db, env);
      if (env.ROSTER_INSTALL?.startsWith('recheck:')) {
        phase='reviewed roster and video';
        const { recheckReviewed } = await import('./reviewedRecheck.js');
        console.log('Reviewed recheck complete', await recheckReviewed(db,env));
      }
      console.log('Reviewed roster active',env.BOOKING_DELIVERY_PAUSED === 'true' ? 'delivery paused' : 'delivery enabled');
      return;
    }
    if (initial.version !== 69 || initial.ready || env.BOOKING_DELIVERY_PAUSED !== 'true' ||
        env.BOOKING_HANDOVER_BY_MONTH !== 'true' || env.ROSTER_INSTALL !== 'approved-70')
      throw Error('Unexpected migration state');
    phase='sources';
    const {sources,aux} = await directInputs(env);
    phase='preflight';
    await db('BEGIN');
    await db("SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='60s'; SET LOCAL search_path=public");
    await db('LOCK TABLE migration_history,students,handover_assignments IN SHARE ROW EXCLUSIVE MODE');
    if ((await state()).version !== 69) throw Error('Concurrent change');
    const current = (await db('SELECT *,left(lesson_start_date::text,10) AS start_month FROM students')).rows;
    const staged = stageRoster(current,sources,sources.decisions);
    const reviewed = sources.decisions.rows.filter(r=>r.patch || r.action==='proposal');
    if (reviewed.length!==217 || staged.archived.length!==2) throw Error('Review count changed');
    phase='schema';
    await db(BOOKING_HANDOVER_SCHEMA);
    const unresolved = await db('SELECT 1 FROM booking_handover_routes WHERE user_id IS NULL');
    if (unresolved.rows.length) throw Error('Unresolved handover');
    await db(await readFile(new URL('../db/direct-roster.sql',import.meta.url),'utf8'));
    await importReviewedBookingMonth(client,transfers,'2027-01');
    phase='staging';
    const ids = new Set(reviewed.map(r=>r.id));
    await db(`CREATE TABLE roster_before_70 AS SELECT student_id,homeroom_tutor,lesson_start_date,
      status,contract_plan,continued_months,suspension_months FROM students WHERE student_id=ANY($1)`,[[...ids]]);
    const updates = staged.rows.filter(s=>ids.has(s.student_id)).map(s=>({
      student_id:s.student_id,homeroom_tutor:s.homeroom_tutor,lesson_start_date:s.start_month,
      status:s.status,contract_plan:s.contract_plan
    }));
    const result = await db(`UPDATE students s SET homeroom_tutor=p.homeroom_tutor,
      lesson_start_date=p.lesson_start_date,status=p.status,contract_plan=p.contract_plan
      FROM jsonb_to_recordset($1) AS p(student_id text,homeroom_tutor text,lesson_start_date date,status text,contract_plan text)
      WHERE s.student_id=p.student_id RETURNING 1`,[JSON.stringify(updates)]);
    if (result.rows.length!==217) throw Error('Unexpected changes');
    phase='views';
    await createActiveRoster(db,staged.archived);
    phase='initial sync';
    const report = await applyDirectRoster(db,sources,aux,undefined,true);
    await db("INSERT INTO public.migration_history(version,name) VALUES (70,'booking_handover_months')");
    await db('COMMIT');
    console.log('Reviewed roster installed, delivery paused',report);
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(()=>{});
    console.error('Roster release stopped',phase,/^[0-9A-Z]{5}$/.test(error.code) ? error.code : '');
    throw Error('Roster release unavailable');
  } finally { client?.release(); }
}
