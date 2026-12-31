import { isDeepStrictEqual } from 'node:util';
import { getClient } from '../db/connection.js';
import { resolveLessonReference, formatLessonLabel } from './lessonReferenceService.js';

const outcomes = ['実施済み', '生徒様都合でリスケ', 'Tutor都合でリスケ', '無断キャンセル'];
const fields = ['lesson_result', 'lesson_number', 'pro_curriculum', 'pro_text_number', 'mission_submission'];
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const validText = (v, size) => typeof v === 'string' && v.trim() && v.length <= size && !/[\u0000-\u001f]/.test(v);
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);

export class ReportError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
function check(value, status = 400, code = 'invalid_input') {
  if (!value) throw new ReportError(status, code);
}
function conflict(ok) { check(ok, 409, 'needs_review'); }
function validateFields(r) {
  check(outcomes.includes(r.lesson_result));
  if (r.mission_submission != null) check(['提出済み','未提出','ミッションなし'].includes(r.mission_submission));
  if (r.lesson_number === 'PROプラン') {
    check(validText(r.pro_curriculum, 150) && validText(r.pro_text_number,2) && /^(?:[0-9]|1[0-2])$/.test(String(r.pro_text_number)));
  } else {
    check(r.pro_curriculum == null && r.pro_text_number == null);
    check(validText(r.lesson_number, 100) && /^(?:[0-9]|1[0-9]|2[0-8]|Pro_.+_(?:[0-9]|1[0-2])(?:_[B-E])?)$/.test(r.lesson_number));
  }
  check(resolveLessonReference(r));
}
export function validateSubmission(r) {
  check(isObject(r) && uuid(r.report_id) && uuid(r.reservation_id));
  const identity = ['report_id','reservation_id','calendar_event_id','student_id','lesson_date',
    'lesson_time','tutor_id','confirmed_by','confirmed_at'];
  check(Object.keys(r).every(k => identity.includes(k) || fields.includes(k)));
  check(validText(r.calendar_event_id,255) && validText(r.student_id,50) && validText(r.tutor_id,50));
  check(validText(r.confirmed_by,255) && /^[^\s@]+@oneloopinc\.net$/i.test(r.confirmed_by));
  check(validText(r.lesson_date,10) && /^\d{4}-\d\d-\d\d$/.test(r.lesson_date)
    && Number.isFinite(Date.parse(r.lesson_date)) && new Date(r.lesson_date).toISOString().startsWith(r.lesson_date));
  check(validText(r.lesson_time,5) && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.lesson_time));
  check(validText(r.confirmed_at,40) && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(r.confirmed_at)
    && Number.isFinite(Date.parse(r.confirmed_at)) && Date.parse(r.confirmed_at) <= Date.now()+60000);
  if (r.lesson_result === '審査のみ') check(fields.slice(1).every(k => r[k] == null));
  else validateFields(r);
}

export async function transaction(work, acquire = getClient) {
  const client = await acquire();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='4s'");
    const result = await work(client.query.bind(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') throw new ReportError(409,'needs_review');
    throw error;
  } finally { client.release(); }
}

// Serialize both intake paths, including a day-only report with no slot to lock.
async function lockDay(db,r) {
  await db('SELECT pg_advisory_xact_lock(7319,hashtext($1))',[JSON.stringify([r.student_id,r.lesson_date])]);
}

export async function manualOptions(db,student,day,actor) {
  check(validText(actor?.email,255) && ['crew','leader','admin'].includes(actor.role),403);
  const owned = await db(`SELECT student_id FROM students WHERE student_id=$1
    AND ($2::boolean OR homeroom_tutor=$3)`,[student,actor.role!=='crew',actor.notion_name || null]);
  check(owned.rows.length===1,403);
  const slots = await db(`SELECT slot_id,lesson_time,closed_at IS NOT NULL AS closed
    FROM public.tutor_portal_slots WHERE student_id=$1 AND lesson_date=$2
    ORDER BY lesson_time,closed_at NULLS FIRST,slot_id`,[student,day]);
  const reports = await db(`SELECT portal_reservation_id,lesson_result,lesson_number,
    pro_curriculum,pro_text_number,mission_submission,report_origin FROM public.lesson_reports
    WHERE student_id=$1 AND lesson_date=$2`,[student,day]);
  return {slots:slots.rows,reports:reports.rows};
}

export async function saveManual(db,r,actor) {
  validateFields(r);
  await lockDay(db,r);
  const {slots,reports}=await manualOptions(db,r.student_id,r.lesson_date,actor);
  const id = r.reservation_id ?? null;
  if (slots.length) {
    conflict(uuid(id) && slots.some(s=>s.slot_id===id));
    const {rows:[slot]}=await db(`SELECT closed_at FROM public.tutor_portal_slots
      WHERE slot_id=$1 AND student_id=$2 AND lesson_date=$3 FOR UPDATE`,[id,r.student_id,r.lesson_date]);
    conflict(slot && (!slot.closed_at || outcomes.slice(1,3).includes(r.lesson_result)));
    // Never guess which reservation an earlier day-only submission belonged to.
    conflict(!reports.some(x=>x.portal_reservation_id===null));
    conflict(!(await db(`SELECT 1 FROM tutor_portal.receipts WHERE reservation_id=$1
      AND lesson_report_id IS NULL`,[id])).rows.length);
  } else conflict(id===null);
  const values = [r.student_id,r.lesson_date,r.lesson_result,r.lesson_number,r.pro_curriculum??null,
    r.pro_text_number??null,actor.email,actor.role==='crew'?actor.tutor_name:r.tutor_name||null,
    r.mission_submission??null,id,r.mission_submission!==undefined];
  const target=id ? '(portal_reservation_id)' : '(student_id,lesson_date) WHERE portal_reservation_id IS NULL';
  const {rows:[row]}=await db(`INSERT INTO public.lesson_reports AS old
    (student_id,lesson_date,lesson_result,lesson_number,pro_curriculum,pro_text_number,
     reported_by,tutor_name,mission_submission,portal_reservation_id,report_origin,reported_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual',now(),now())
    ON CONFLICT ${target} DO UPDATE SET
      lesson_result=excluded.lesson_result,lesson_number=excluded.lesson_number,
      pro_curriculum=excluded.pro_curriculum,pro_text_number=excluded.pro_text_number,
      reported_by=excluded.reported_by,tutor_name=excluded.tutor_name,
      mission_submission=CASE WHEN $11 THEN excluded.mission_submission ELSE old.mission_submission END,
      report_origin='manual',reported_at=now(),updated_at=now()
    RETURNING *`,values);
  if (row.lesson_result==='実施済み') await updateMinutes(db,row);
  return row;
}

export async function submit(db,r) {
  validateSubmission(r);
  await db('SELECT pg_advisory_xact_lock(hashtext($1))',[r.report_id]);
  const prior = (await db('SELECT submitted FROM tutor_portal.receipts WHERE report_id=$1',[r.report_id])).rows[0];
  const ack = { success:true, report_id:r.report_id };
  if (prior) {
    conflict(isDeepStrictEqual(prior.submitted,r));
    return ack;
  }
  // Lock the slot before checking its assigned tutor and whether it was rescheduled.
  await lockDay(db,r);
  const locked = await db('SELECT slot_id FROM public.tutor_portal_slots WHERE slot_id=$1 FOR UPDATE',[r.reservation_id]);
  conflict(locked.rows.length === 1);
  const {rows:[slot]} = await db(`SELECT s.* FROM tutor_portal.slot_owners s
    JOIN tutor_portal.roster a USING(student_id)
    JOIN tutor_portal.accounts u ON u.email=s.email AND u.employee_id=s.employee_id
    WHERE (u.role IN ('admin','leader') OR
       (NOT a.restricted AND (s.accepted_at IS NOT NULL OR a.owner=s.employee_id)))
      AND s.slot_id=$1 AND s.calendar_event_id=$2 AND s.student_id=$3 AND s.lesson_date=$4 AND s.lesson_time=$5
      AND s.employee_id=$6 AND lower(s.email)=lower($7)
      AND ($9::boolean OR s.lesson_date<=($8::timestamptz AT TIME ZONE 'Asia/Tokyo')::date)
      AND (s.accepted_at IS NULL OR ($8::timestamptz >= s.accepted_at
        AND ($8::timestamptz AT TIME ZONE 'Asia/Tokyo')::date <= s.lesson_date+1))`,
    [r.reservation_id,r.calendar_event_id,r.student_id,r.lesson_date,r.lesson_time,r.tutor_id,r.confirmed_by,r.confirmed_at,r.lesson_result.includes('リスケ')]);
  conflict(slot && (!slot.closed_at || outcomes.slice(1,3).includes(r.lesson_result)));
  let id = null;
  if (r.lesson_result !== '審査のみ') {
    // A legacy submission lacks a reservation key. Do not guess its slot or double-count it.
    const legacy = await db(`SELECT id FROM public.lesson_reports
      WHERE student_id=$1 AND lesson_date=$2 AND portal_reservation_id IS NULL`, [r.student_id,r.lesson_date]);
    conflict(!legacy.rows.length);
    const {rows:[manual]} = await db(`SELECT id FROM public.lesson_reports
      WHERE portal_reservation_id=$1 AND report_origin='manual' AND student_id=$2 AND lesson_date=$3
      FOR UPDATE`,[r.reservation_id,r.student_id,r.lesson_date]);
    if (manual) id=manual.id;
    else {
      const stored = await db(`INSERT INTO public.lesson_reports
      (student_id,lesson_date,lesson_result,lesson_number,pro_curriculum,pro_text_number,mission_submission,
       reported_by,tutor_name,reported_at,portal_reservation_id,report_origin)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,'portal') RETURNING id`,
      [r.student_id,r.lesson_date,r.lesson_result,r.lesson_number,r.pro_curriculum??null,r.pro_text_number??null,
       r.mission_submission??null,slot.email,slot.owner_name,r.confirmed_at,r.reservation_id]);
      id = stored.rows[0].id;
    }
  } else {
    conflict(!(await db('SELECT 1 FROM public.lesson_reports WHERE portal_reservation_id=$1',[r.reservation_id])).rows.length);
  }
  await db(`INSERT INTO tutor_portal.receipts(report_id,reservation_id,lesson_report_id,tutor_id,submitted)
    VALUES ($1,$2,$3,$4,$5)`,[r.report_id,r.reservation_id,id,r.tutor_id,JSON.stringify(r)]);
  return ack;
}

export async function status(db,id) {
  check(uuid(id));
  const {rows:[row]} = await db(`SELECT x.submitted,r.lesson_result,r.lesson_number,r.pro_curriculum,
      r.pro_text_number,r.mission_submission,
      (SELECT status FROM tutor_portal.corrections WHERE lesson_report_id=x.lesson_report_id
       ORDER BY requested_at DESC LIMIT 1) AS correction_status
    FROM tutor_portal.receipts x LEFT JOIN public.lesson_reports r ON r.id=x.lesson_report_id
    WHERE x.report_id=$1`,[id]);
  check(row,404,'not_found');
  const { submitted,correction_status,...current } = row;
  return {report:current.lesson_result ? {...submitted,...current} : submitted, correction_status};
}

function applyChanges(row,changes) {
  check(isObject(changes) && Object.keys(changes).length && Object.keys(changes).every(k => fields.includes(k)));
  const next = {...row,...changes};
  if (changes.lesson_number && changes.lesson_number !== 'PROプラン') {
    next.pro_curriculum = next.pro_text_number = null;
  }
  if (changes.mission_submission == null) next.mission_submission = row.mission_submission;
  validateFields(next);
  return next;
}

async function lockReport(db,id) {
  const {rows:[row]} = await db(`SELECT r.id,r.student_id,r.lesson_date::text,r.portal_reservation_id,
      r.lesson_result,r.lesson_number,r.pro_curriculum,r.pro_text_number,r.mission_submission,r.reported_by
    FROM public.lesson_reports r JOIN tutor_portal.active_students a USING(student_id)
    WHERE r.id=$1 FOR UPDATE OF r`,[id]);
  check(row,404,'not_found');
  return row;
}

export async function requestCorrection(db, body) {
  check(isObject(body) && uuid(body.request_id) && uuid(body.report_id)
    && validText(body.requested_by,255) && validText(body.reason,1000));
  await db('SELECT pg_advisory_xact_lock(hashtext($1))',[body.request_id]);
  const {rows:[receipt]} = await db(`SELECT lesson_report_id FROM tutor_portal.receipts
    WHERE report_id=$1 AND lower(submitted->>'confirmed_by')=lower($2)`,[body.report_id,body.requested_by]);
  conflict(receipt?.lesson_report_id);
  const row = await lockReport(db,receipt.lesson_report_id);
  const {rows:[prior]} = await db('SELECT * FROM tutor_portal.corrections WHERE request_id=$1',[body.request_id]);
  if (prior) {
    conflict(prior.lesson_report_id===row.id && prior.reason===body.reason &&
      prior.requested_by===body.requested_by && isDeepStrictEqual(prior.changes,body.changes));
  } else {
    applyChanges(row,body.changes);
    await db(`INSERT INTO tutor_portal.corrections
      (request_id,lesson_report_id,requested_by,reason,changes,before_value) VALUES ($1,$2,$3,$4,$5,$6)`,
      [body.request_id,row.id,body.requested_by,body.reason,JSON.stringify(body.changes),JSON.stringify(row)]);
  }
  return { success:true, request_id:body.request_id };
}

async function updateMinutes(db,row) {
  const key = resolveLessonReference(row).lessonKey;
  await db(`UPDATE public.minutes SET lesson_number=$1,updated_at=now(),
    generated_text=replace(
      replace(generated_text,'- レッスン番号: （未確認）回目','- レッスン番号: '||$2),
      '- レッスン番号: （未確認）','- レッスン番号: '||$2)
    WHERE student_id=$3 AND lesson_date=$4 AND portal_reservation_id IS NOT DISTINCT FROM $5::uuid`,
    [key,formatLessonLabel(key),row.student_id,row.lesson_date,row.portal_reservation_id]);
}

export async function decide(db,actor,body) {
  check(isObject(body) && validText(body.reason,1000));
  const direct = body.action==='correct';
  let request;
  if (direct) {
    check(Number.isSafeInteger(body.id) && body.id>0);
  } else {
    check(['approve','reject'].includes(body.action) && uuid(body.request_id));
    request = (await db('SELECT * FROM tutor_portal.corrections WHERE request_id=$1 FOR UPDATE',[body.request_id])).rows[0];
    conflict(request?.status==='pending');
  }
  const row = await lockReport(db,direct ? body.id : request.lesson_report_id);
  const reject = body.action==='reject';
  let next = row;
  if (!reject) {
    if (!direct) conflict(isDeepStrictEqual(request.before_value,row));
    else {
      check(isObject(body.expected));
      conflict(fields.every(k => body.expected[k] === row[k]));
      conflict(!(await db("SELECT 1 FROM tutor_portal.corrections WHERE lesson_report_id=$1 AND status='pending'", [row.id])).rows.length);
    }
    next = applyChanges(row,direct ? body.changes : request.changes);
    await db(`UPDATE public.lesson_reports SET lesson_result=$2,lesson_number=$3,pro_curriculum=$4,
      pro_text_number=$5,mission_submission=$6,updated_at=now() WHERE id=$1`,
      [row.id,...fields.map(k => next[k])]);
    if (next.lesson_result==='実施済み') await updateMinutes(db,next);
  }
  if (direct) {
    await db(`INSERT INTO tutor_portal.corrections
      (request_id,lesson_report_id,requested_by,reason,changes,before_value,after_value,status,decided_by,decided_at,decision_reason)
      VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6,'approved',$2,now(),$3)`,
      [row.id,actor,body.reason,JSON.stringify(body.changes),JSON.stringify(row),JSON.stringify(next)]);
  } else {
    await db(`UPDATE tutor_portal.corrections SET status=$2,decided_by=$3,decided_at=now(),decision_reason=$4,
      after_value=$5 WHERE request_id=$1`, [request.request_id,reject?'rejected':'approved',actor,body.reason,JSON.stringify(next)]);
  }
  return {success:true};
}
