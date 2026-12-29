import { getClient, query } from '../db/connection.js';
import { enabled, snapshot, reconcile, revision } from './rosterApprovalService.js';
import { loadRosterSources } from '../integrations/rosterExport.js';
import { prepareStudents } from './internalRoster.js';
import { calendarRoster, protectedStudents } from './rosterComparison.js';
import { directExtensions, readDirectFields } from './directRosterSources.js';
import { getSheets, fetchSuspensionMonthsMap, fetchSuspensionData } from './sheetsService.js';
import {checkStagedRoster,reviewedSuspensions} from './rosterCutover.js';
import { fetchProgressFromCache } from './cacheService.js';
import { calculateContinuedMonths } from './externalDbService.js';
import { calculateStudentLessonStats } from './lessonReportService.js';
import { normalizeStudentTextTypeStudentId as normalize } from './studentTextTypeService.js';

const fields = ['discord_url','text_type','payment_status_last_month','payment_status_current_month',
  'payment_year_month_last','payment_year_month_current','result_absence','result_late','result_mission',
  'result_payment','result_active_listening','result_understanding','result_overall','lesson_progress',
  'absence_count','continued_months','suspension_months'];

export function planRoster(current, sources, links) {
  const { customers, origin, holds } = sources;
  const safe = protectedStudents(current, customers, origin, holds);
  if (!safe.summary.matched) throw Error('Missing student data');
  const pending = new Map(links.map(link => [link.student_id, link]));
  const candidates = new Set(prepareStudents(customers, origin).students.map(s => s.student_id));
  const updates = [], records = [];
  for (const [i, row] of safe.rows.entries()) {
    const id = row.student_id;
    const found = candidates.delete(id);
    const previous = pending.get(id);
    if (previous?.review_reason) continue;
    let reason = null;
    if (holds.has(id)) reason = 'baseline';
    else if (!found) reason = 'missing';
    else if (row === current[i] || !row.customer_id) reason = 'conflict';
    else if (previous && previous.customer_id !== row.customer_id) reason = 'identity';
    if (!reason) updates.push(current[i]);
    if (!previous || reason) records.push({ student_id: id,
      customer_id: reason ? previous?.customer_id : row.customer_id, review_reason: reason });
  }
  for (const id of candidates) {
    if (!pending.get(id)?.review_reason) records.push({student_id: id, review_reason: 'unregistered'});
  }
  return { updates, records, summary: safe.summary };
}

export function mergeFields(row, { fields: extra, progress, suspensions }, stats) {
  const id = row.student_id;
  const next = { ...row, ...extra.get(normalize(id)) };
  next.lesson_progress = stats?.lesson_progress || progress[id] || row.lesson_progress;
  next.absence_count = stats?.absence_count ?? row.absence_count;
  if (suspensions && row.lesson_start_date) {
    next.suspension_months = suspensions[id] || 0;
    // Use the SQL date text to avoid driver Date conversion and timezone shifts.
    const start = row.start_month || row.lesson_start_date;
    next.continued_months = Math.max(0, calculateContinuedMonths(start) - next.suspension_months);
  }
  return Object.fromEntries(['student_id', ...fields].map(key => [key, next[key]]));
}

export async function applyDirectRoster(db, sources, aux, statsReader = calculateStudentLessonStats, inTransaction = false) {
  if (!inTransaction) await db('BEGIN');
  try {
    const lock = await db("SELECT pg_try_advisory_xact_lock(hashtext('direct-roster')) AS acquired");
    if (!lock.rows[0].acquired) {
      if (inTransaction) throw Error('Sync already running');
      await db('ROLLBACK');
      return { skipped: 'already-running' };
    }
    const { rows: tutors } = await db('SELECT employee_id, email, job_type, status FROM tutors');
    const calendar = calendarRoster(tutors, sources.staff, sources.training);
    // Import the directory separately. Training staff and historical aliases remain in tutors.
    await db(`INSERT INTO roster_tutor_sources AS t
      SELECT * FROM jsonb_populate_recordset(NULL::roster_tutor_sources,$1::jsonb)
      ON CONFLICT(employee_id) DO UPDATE SET name=excluded.name, tutor_name=excluded.tutor_name,
        email=excluded.email, team=excluded.team, notion_name=excluded.notion_name,
        job_type=excluded.job_type, status=excluded.status
      WHERE t IS DISTINCT FROM excluded`, [JSON.stringify(sources.staff)]);
    let reviewed;
    if (sources.approvalRevision !== undefined) {
      reviewed = await snapshot(db,sources.customers,true);
      await reconcile(db,reviewed,aux.history,sources.approvalRevision);
    }
    const { rows } = await db(`SELECT student_id, name, status, contract_plan, character_name, homeroom_tutor,
      youtube_channel_id, x_account_id, notion_page_id, lesson_start_date, ${fields.join(', ')},
      left(lesson_start_date::text,10) AS start_month FROM students FOR UPDATE`);
    const { rows: links } = await db('SELECT * FROM roster_student_links');
    checkStagedRoster(rows,sources.decisions);
    if (sources.decisions && links.some(l=>l.review_reason==='baseline' && !sources.holds.has(l.student_id)))
      throw Error('Unmigrated baseline links');
    const plan = reviewed ? {updates:rows,records:[],summary:{matched:reviewed.matched}} : planRoster(rows, sources, links);
    if (reviewed) {
      const held = new Set(reviewed.changes.filter(c=>c.kind==='held').map(c=>c.student_id));
      plan.updates = rows.filter(row=>!held.has(row.student_id));
    }
    const stats = await statsReader(db);
    let decisions = sources.decisions;
    if (reviewed && decisions) {
      const dates = await db(`SELECT DISTINCT student_id AS id FROM public.roster_changes
        WHERE state IN ('automatic','approved') AND proposal->'diff' ? 'start_month'`);
      decisions = {rows:[...decisions.rows,...dates.rows.map(({id})=>({id,afterStartOnly:true}))]};
    }
    const suspensions = decisions ? reviewedSuspensions(rows,aux.history,decisions) : aux.suspensions;
    const inputs = { ...aux, suspensions: Object.keys(suspensions).length ? suspensions : null };
    const patches = plan.updates.map(s => mergeFields(s, inputs, stats[s.student_id]));
    if (!reviewed) await db(`INSERT INTO roster_student_links
      SELECT * FROM jsonb_populate_recordset(NULL::roster_student_links,$1::jsonb)
      ON CONFLICT(student_id) DO UPDATE SET review_reason=excluded.review_reason
      WHERE roster_student_links.review_reason IS NULL`, [JSON.stringify(plan.records)]);
    const changed = await db(`UPDATE students s SET
      ${fields.map(k => k+' = p.'+k).join(', ')}, updated_at = CURRENT_TIMESTAMP
      FROM jsonb_populate_recordset(NULL::students,$1::jsonb) p
      WHERE s.student_id = p.student_id AND
      (${fields.map(k => 's.'+k+' IS DISTINCT FROM p.'+k).join(' OR ')}) RETURNING 1`, [JSON.stringify(patches)]);
    // This independent form is also used for held students. Never create roster entries from it.
    const results = rows.map(s => normalize(s.student_id))
      .filter(id => Object.hasOwn(aux.extensions, id))
      .map(student_id => ({student_id, result:aux.extensions[student_id]}));
    await db(`INSERT INTO roster_extension_results AS r
      SELECT * FROM jsonb_populate_recordset(NULL::roster_extension_results,$1::jsonb)
      ON CONFLICT(student_id) DO UPDATE SET result=excluded.result
      WHERE r.result IS DISTINCT FROM excluded.result`, [JSON.stringify(results)]);
    if (!inTransaction) await db('COMMIT');
    return { ...plan.summary, eligible: patches.length, changed: changed.rows.length,
      calendars: calendar.emails.length, scoresAvailable: aux.scoresAvailable };
  } catch (error) {
    if (!inTransaction) await db('ROLLBACK');
    throw error;
  }
}

export async function directInputs(env) {
  if (env.ROSTER_DIRECT_SYNC !== 'true') throw Error('Direct sync disabled');
  const [sources, aux, progress, suspensions, extensions] = await Promise.all([
    loadRosterSources(env), readDirectFields(getSheets()),
    fetchProgressFromCache(env.GOOGLE_CACHE_SHEET_ID || env.GOOGLE_SHEET_ID),
    env.ROSTER_CUTOVER_FILE ? fetchSuspensionData() : fetchSuspensionMonthsMap(), directExtensions(getSheets())
  ]);
  return {sources, aux:{ ...aux, progress, suspensions, history:suspensions, extensions }};
}

export async function syncDirectRoster(env = process.env) {
  const approvalRevision = enabled() ? await revision(query) : undefined;
  const {sources, aux} = await directInputs(env);
  sources.approvalRevision = approvalRevision;
  const client = await getClient();
  try {
    return await applyDirectRoster(client.query.bind(client), sources, aux);
  } finally { client.release(); }
}
