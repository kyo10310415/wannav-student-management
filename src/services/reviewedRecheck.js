import { fetchInternalCustomers } from './internalRoster.js';
import { protectedStudents } from './rosterComparison.js';
import { readLearningActivity } from './actionPointSources.js';
import { actionPeriods, summarizeActionPoints, videoAssessment } from './actionPointRules.js';

// Run only for explicitly reviewed IDs. Never clear proposal holds or recalculate other criteria.
export async function recheckReviewed(db, env, now = new Date(), readCustomers = fetchInternalCustomers, readActivity = readLearningActivity) {
  const {month, fourteen} = actionPeriods(now);
  const [mode, period, roster, video, extra] = env.ROSTER_INSTALL.split(':');
  if (mode !== 'recheck' || period !== month || extra !== undefined) throw Error('Invalid recheck period');
  const links = roster.split(','), ids = video.split(',');
  const all = [...links,...ids];
  if (links.length !== 3 || ids.length !== 7 || new Set(all).size !== 10 ||
      all.some(id => !/^[A-Z0-9]+-[A-Z0-9]+$/.test(id))) throw Error('Invalid scope');
  const [customers, activity] = await Promise.all([
    readCustomers(env.ROSTER_CUSTOMER_ORIGIN, env.WANNAV_CUSTOMER_READ_TOKEN),
    readActivity()
  ]);
  if (!activity) throw Error('Missing activity');
  await db('BEGIN');
  try {
    await db("SET LOCAL lock_timeout='4s'");
    await db("SELECT pg_advisory_xact_lock(hashtext('direct-roster'))");
    const students = await db(`SELECT s.student_id,name,status,contract_plan,character_name,homeroom_tutor,
      youtube_channel_id,x_account_id,notion_page_id,left(lesson_start_date::text,10) AS start_month,
      l.review_reason,l.customer_id AS previous_id FROM students s JOIN roster_student_links l USING(student_id)
      WHERE s.student_id=ANY($1::text[]) FOR UPDATE`,[links]);
    const checked = protectedStudents(students.rows,customers,env.ROSTER_CUSTOMER_ORIGIN,new Set());
    if (checked.summary.matched !== links.length) throw Error('Roster mismatch');
    let released = 0;
    for (const row of checked.rows) {
      if (!row.customer_id || (row.previous_id && row.previous_id !== row.customer_id))
        throw Error('Changed identity');
      if (!row.review_reason) continue;
      const change = await db(`UPDATE roster_student_links SET customer_id=$2,review_reason=NULL
        WHERE student_id=$1 AND review_reason IN ('missing','conflict')`,[row.student_id,row.customer_id]);
      if (change.rowCount !== 1) throw Error('Not reviewed');
      released++;
    }
    const results = await db(`SELECT a.student_id,s.contract_plan,s.lesson_start_date,a.payload
      FROM action_point_results a JOIN students s USING(student_id)
      WHERE a.year_month=$1 AND s.status='アクティブ' AND a.student_id=ANY($2::text[]) FOR UPDATE`,[month,ids]);
    if (results.rows.length !== ids.length) throw Error('Missing results');
    let refreshed = 0;
    for (const row of results.rows) {
      const items = row.payload.items.filter(item=>item.key==='video');
      if (items.length !== 1) throw Error('Invalid criteria');
      if (items[0].status !== 'unknown') continue;
      const video = videoAssessment(row,activity.find(a=>a.student_id===row.student_id),fourteen);
      if (!video) throw Error('Missing learning account');
      Object.assign(items[0],video);
      const updated = {...row.payload,...summarizeActionPoints(row.payload.items)};
      const change = await db(`WITH saved AS (
        UPDATE action_point_results SET payload=$3::jsonb,updated_at=now()
        WHERE student_id=$1 AND year_month=$2 RETURNING student_id)
        UPDATE red_list SET total_score=$4,rank=$5,updated_at=now()
        WHERE year_month=$2 AND student_id IN (SELECT student_id FROM saved)`,
        [row.student_id,month,updated,updated.total,updated.rank]);
      if (change.rowCount !== 1) throw Error('Missing score');
      refreshed++;
    }
    await db('COMMIT');
    return {released,refreshed};
  } catch (error) {
    await db('ROLLBACK');
    throw error;
  }
}
