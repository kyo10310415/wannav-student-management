import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {prepareStudents} from './internalRoster.js';
import {protectedStudents} from './rosterComparison.js';

const page = r => r.notion_page_id?.replaceAll('-', '').toLowerCase();
const identity = r => createHash('sha256').update(JSON.stringify([r.student_id,page(r),r.name])).digest('hex');

export async function readCutover(env, baseline) {
  if (!env.ROSTER_CUTOVER_FILE && !env.ROSTER_CUTOVER_SHA256) return null;
  const bytes = await readFile(env.ROSTER_CUTOVER_FILE);
  if (createHash('sha256').update(bytes).digest('hex') !== env.ROSTER_CUTOVER_SHA256)
    throw Error('Changed roster decisions');
  const data = JSON.parse(bytes.toString('utf8'));
  const ids = data.rows.map(r=>r.id);
  if (data.version !== 1 || ids.length !== baseline.size || new Set(ids).size !== baseline.size ||
      ids.some(id=>!baseline.has(id)) || data.rows.some(r=>!['link','archive','proposal'].includes(r.action)))
    throw Error('Incomplete roster decisions');
  return data;
}

export function remainingHolds(decisions, baseline) {
  return decisions ? new Set(decisions.rows.filter(r=>r.action==='proposal').map(r=>r.id)) : baseline;
}

// One-time staging for a separate copy. Keep complete alias records outside the active roster.
export function stageRoster(current, sources, decisions, links=[]) {
  const byId = new Map(current.map(r=>[r.student_id,r]));
  if (byId.size !== current.length) throw Error('Duplicate student ID');
  const candidates = new Map(prepareStudents(sources.customers,sources.origin).students.map(r=>[r.student_id,r]));
  const archived = [];
  for (const item of decisions.rows) {
    const row = byId.get(item.id);
    if (!row || identity(row)!==item.identity) throw Error('Changed student identity');
    if (item.action==='archive') {
      const primary = byId.get(item.primary);
      if (!primary || !page(row) || page(row)!==page(primary) ||
          row.name.replace(/\s/g,'')!==primary.name.replace(/\s/g,'') ||
          candidates.has(item.id) || page(candidates.get(item.primary) || {})!==page(row))
        throw Error('Unverified alias');
      archived.push(row);
      byId.delete(item.id);
    } else if (item.action==='proposal') {
      if (candidates.has(item.id) || !['スクール提案持ち帰り','スクール提案辞退'].includes(item.status) ||
          row.status!==item.beforeStatus || row.contract_plan!==item.beforePlan)
        throw Error('Changed proposal');
      byId.set(item.id,{...row,status:item.status,contract_plan:null});
    } else if (item.patch) {
      const {tutor,start}=item.patch;
      if ((row.homeroom_tutor && row.homeroom_tutor!==tutor) || (row.start_month && row.start_month!==start))
        throw Error('Existing assignment changed');
      byId.set(item.id,{...row,homeroom_tutor:tutor||null,start_month:start,lesson_start_date:start});
    }
  }
  const rows=[...byId.values()];
  const check=protectedStudents(rows,sources.customers,sources.origin,remainingHolds(decisions));
  const linked=new Map(check.rows.map((r,i)=>[r.student_id,r!==rows[i] && r.customer_id]));
  for(const item of decisions.rows) {
    if(item.action==='link' && (!linked.get(item.id) || linked.get(item.id)!==item.customer))
      throw Error('Reviewed roster no longer matches');
    if(item.action==='archive' && !linked.get(item.primary)) throw Error('Missing canonical record');
  }
  const reviewed=new Map(decisions.rows.map(r=>[r.id,r]));
  const retainedLinks=[];
  for (const link of links) {
    const item=reviewed.get(link.student_id);
    if (!item || item.action==='proposal') {
      retainedLinks.push(link);
    } else if (link.review_reason==='baseline' && !link.customer_id) {
      // Only the original baseline decision can be retired by this import.
      continue;
    } else if (item.action==='link' && !link.review_reason && link.customer_id===item.customer) {
      retainedLinks.push(link);
    } else {
      throw Error('Independent roster review required');
    }
  }
  return {rows,archived,links:retainedLinks};
}

// Recurring sync must never restore archived IDs, reapply a patch, or clear later conflicts.
export function checkStagedRoster(rows, decisions) {
  if (!decisions) return;
  const ids=new Map(rows.map(r=>[r.student_id,r]));
  for(const item of decisions.rows) {
    if(item.action==='archive' && (ids.has(item.id)||!ids.has(item.primary)))
      throw Error('Roster staging required');
    if(item.action==='proposal' && (ids.get(item.id)?.status!==item.status || ids.get(item.id).contract_plan))
      throw Error('Proposal requires review');
  }
}

export function reviewedSuspensions(rows, history, decisions) {
  const starts=new Map(rows.map(r=>[r.student_id,r.start_month]));
  const reviewed=new Set(decisions.rows.filter(r=>r.afterStartOnly).map(r=>r.id));
  const totals=Object.create(null);
  for(const {studentId:id,suspensionMonths:n,suspensionStartDate:date} of history) {
    if (!(n>0)) continue;
    let months=n;
    if (reviewed.has(id)) {
      const start=starts.get(id);
      if (starts.has(id) && !start) continue;
      const match=/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(date);
      if (!start || !match || +match[2]<1 || +match[2]>12 || +match[3]<1 ||
          +match[3]>new Date(Date.UTC(+match[1],+match[2],0)).getUTCDate())
        throw Error('Invalid suspension date');
      const offset=(Number(start.slice(0,4))-Number(match[1]))*12+Number(start.slice(5,7))-Number(match[2]);
      months=Math.max(0,n-Math.max(0,offset));
    }
    totals[id]=(totals[id]||0)+months;
  }
  return totals;
}
