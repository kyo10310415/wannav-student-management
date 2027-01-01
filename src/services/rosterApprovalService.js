import { isDeepStrictEqual } from 'node:util';
import { getClient } from '../db/connection.js';
import { rosterChanges, rosterFields, syncIncludingClears } from './rosterChanges.js';
import { fetchInternalCustomers } from './internalRoster.js';
import { calculateContinuedMonths } from './externalDbService.js';
import { reviewedSuspensions } from './rosterCutover.js';
import { fetchSuspensionData } from './sheetsService.js';

export const schema = `
  CREATE TABLE IF NOT EXISTS public.roster_changes (
    id bigserial PRIMARY KEY, student_id text NOT NULL, proposal jsonb NOT NULL,
    state text NOT NULL, active boolean NOT NULL, detected_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz, decided_by integer
  );
  CREATE UNIQUE INDEX IF NOT EXISTS roster_changes_open ON public.roster_changes(student_id) WHERE active;
  CREATE TABLE IF NOT EXISTS public.roster_check (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), checked_at timestamptz, revision integer NOT NULL DEFAULT 0
  );
  INSERT INTO public.roster_check(singleton) VALUES(true) ON CONFLICT DO NOTHING;`;

export const enabled = () => process.env.ROSTER_DIRECT_SYNC==='true' && process.env.ROSTER_APPROVAL_MODE==='on';
export const revision = async db => (await db('SELECT revision FROM public.roster_check')).rows[0].revision;

export async function snapshot(db, customers, lock=false) {
  const current = (await db(`SELECT student_id,name,contract_plan,status,homeroom_tutor,character_name,
    youtube_channel_id,x_account_id,notion_page_id,left(lesson_start_date::text,10) AS start_month
    FROM students${lock?' FOR UPDATE':''}`)).rows;
  const links = (await db('SELECT * FROM roster_student_links')).rows;
  const archived = (await db('SELECT student_id FROM public.students EXCEPT SELECT student_id FROM students')).rows;
  return rosterChanges(current,customers,links,new Set(archived.map(r=>r.student_id)));
}

function duration(id, start, history) {
  if (!start) return [0,0];
  const totals = reviewedSuspensions([{student_id:id,start_month:start}],history,
    {rows:[{id,afterStartOnly:true}]});
  const suspended = totals[id] || 0;
  return [suspended,Math.max(0,calculateContinuedMonths(start)-suspended)];
}

async function writeChange(db, change, history) {
  const {student_id:id, diff} = change;
  const patch = {};
  for (const field of rosterFields) {
    if (!Object.hasOwn(diff,field)) continue;
    if (field==='start_month') {
      patch.lesson_start_date = diff[field].after;
      [patch.suspension_months,patch.continued_months] = duration(id,patch.lesson_start_date,history);
    } else patch[field]=diff[field].after;
  }
  const insert = change.kind==='new';
  if (insert) patch.notion_page_id=change.notion_page_id;
  const keys = Object.keys(patch);
  const binds = keys.map((_,i)=>'$'+(i+2));
  const values = [id,...Object.values(patch)];
  const saved = await db(insert
    ? `INSERT INTO students(student_id,${keys.join(',')}) VALUES($1,${binds.join(',')})`
    : `UPDATE students SET ${keys.map((k,i)=>k+'='+binds[i]).join(',')},updated_at=now() WHERE student_id=$1`,values);
  if (saved.rowCount!==1) throw Error('Roster changed');
  if (insert) {
    const link = await db(`INSERT INTO public.roster_student_links(student_id,customer_id)
      VALUES($1,$2) ON CONFLICT(student_id) DO UPDATE SET customer_id=excluded.customer_id,review_reason=NULL
      WHERE roster_student_links.customer_id IS NULL AND roster_student_links.review_reason='unregistered'`,
      [id,change.customer_id]);
    if (link.rowCount!==1) throw Error('Identity changed');
  }
}

export function counts(plan) {
  const result = {matched:plan.matched, auto:0, new:0, update:0, held:0};
  for (const change of plan.changes) result[change.kind]++;
  return result;
}

// Caller owns the direct-roster advisory lock and the transaction.
export async function reconcile(db, plan, history, expected) {
  if (!plan.matched || await revision(db)!==expected) throw Error('Stale roster snapshot');
  const open = (await db('SELECT id,proposal FROM public.roster_changes WHERE active')).rows;
  const remaining = new Map(plan.changes.filter(c=>c.kind!=='auto').map(c=>[c.student_id,c]));
  // A name update or a temporary disappearance must not reopen a rejected diff.
  const rejected = await db("SELECT proposal FROM public.roster_changes WHERE state='rejected'");
  for (const {proposal} of rejected.rows) {
    const next = remaining.get(proposal.student_id);
    if (!next || next.kind!==proposal.kind || next.customer_id!==proposal.customer_id ||
        next.notion_page_id!==proposal.notion_page_id) continue;
    // Older decisions may group now-automatic changes with fields still requiring approval.
    const rejectedDiff = {...proposal.diff};
    if (proposal.kind==='update') {
      for (const field of syncIncludingClears) delete rejectedDiff[field];
    }
    if (isDeepStrictEqual(next.diff,rejectedDiff)) remaining.delete(proposal.student_id);
  }
  for (const entry of open) {
    const id=entry.proposal.student_id;
    if (isDeepStrictEqual(entry.proposal,remaining.get(id))) remaining.delete(id);
    else await db(`UPDATE public.roster_changes SET active=false,
      state=CASE WHEN state='rejected' THEN state ELSE 'superseded' END WHERE id=$1`, [entry.id]);
  }
  const auto=plan.changes.filter(c=>c.kind==='auto');
  for (const change of auto) await writeChange(db,change,history);
  for (const change of [...remaining.values(),...auto]) {
    const state = change.kind==='auto' ? 'automatic' : change.kind==='held' ? 'held' : 'pending';
    await db('INSERT INTO public.roster_changes(student_id,proposal,state,active) VALUES($1,$2,$3,$4)',
      [change.student_id,change,state,state!=='automatic']);
  }
  await db('UPDATE public.roster_check SET revision=revision+1,checked_at=now()');
  return counts(plan);
}

export async function transaction(work) {
  const client=await getClient(), db=client.query.bind(client);
  try {
    await db('BEGIN');
    await db("SET LOCAL lock_timeout='5s'");
    await db("SELECT pg_advisory_xact_lock(hashtext('direct-roster'))");
    const result=await work(db);
    await db('COMMIT');
    return result;
  } catch (error) {
    await db('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function decide(db,id,decision,actor,customers,history) {
  const pending=(await db("SELECT proposal FROM public.roster_changes WHERE id=$1 AND active AND state='pending' FOR UPDATE",[id])).rows[0];
  if (!pending || !['approve','reject'].includes(decision)) return false;
  const latest=await snapshot(db,customers,true);
  const change=latest.changes.find(c=>isDeepStrictEqual(c,pending.proposal));
  if (!change || !['new','update'].includes(change.kind)) return false;
  if (decision==='approve') await writeChange(db,change,history);
  await db(`UPDATE public.roster_changes SET state=$2,active=$3,decided_by=$4,decided_at=now() WHERE id=$1`,
    [id,decision==='approve'?'approved':'rejected',false,actor]);
  await db('UPDATE public.roster_check SET revision=revision+1');
  return true;
}

export async function readInputs(withHistory=true,env=process.env) {
  return Promise.all([fetchInternalCustomers(env.ROSTER_CUSTOMER_ORIGIN,env.WANNAV_CUSTOMER_READ_TOKEN),
    withHistory ? fetchSuspensionData() : []]);
}
