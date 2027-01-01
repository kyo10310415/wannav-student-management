import { normalizeStudentTextTypeStudentId as normalize } from './studentTextTypeService.js';

export const syncIncludingClears = ['contract_plan','status','homeroom_tutor'];
export const rosterFields = ['name','character_name','youtube_channel_id','x_account_id','start_month',
  ...syncIncludingClears];
const clean = value => value?.trim() || null;
const page = row => row?.notion_page_id?.replaceAll('-','').toLowerCase() || null;

function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!id) continue;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(row);
  }
  return map;
}

function validDate(value) {
  if (!value) return true;
  const date = new Date(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(+date) && date.toISOString().slice(0,10) === value;
}

// Compare both directions: a changed school number must not reappear as a new student.
export function rosterChanges(current, customers, links, archived = new Set()) {
  const key = row => normalize(row.student_id);
  const existing = group(current,key), incoming = group(customers,key);
  const pages = group(customers,page), owners = group(current,page);
  const linked = new Map(links.map(l=>[key(l),l]));
  const accounts = group(links,l=>l.customer_id);
  const identities = group(customers,r=>r.customer_id);
  const changes = [];
  let matched = 0;
  for (const id of new Set([...existing.keys(), ...incoming.keys()])) {
    const locals = existing.get(id) || [], candidates = incoming.get(id) || [];
    const old = locals[0], row = candidates[0], link = linked.get(id);
    const hold = reason => changes.push({student_id:id, name:old?.name || row?.name || '', kind:'held', reason, diff:{}});
    if (link?.review_reason === 'baseline') { hold('契約未確定・辞退のため保留中'); continue; }
    if (!old && !candidates.some(r=>clean(r.contract_plan))) continue;
    if (!row) { hold('顧客管理で同じ学籍番号を確認できません'); continue; }
    if (locals.length>1 || candidates.length!==1 || archived.has(id) ||
        !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(id) || id.length>50 ||
        (old && old.student_id!==id) || row.student_id.trim()!==id) {
      hold('学籍番号が重複・無効、または旧番号です'); continue;
    }
    const cid = row.customer_id;
    if (!cid || identities.get(cid)?.length!==1 || (accounts.get(cid)||[]).some(l=>key(l)!==id) ||
        (!old && link?.customer_id) ||
        (page(row) && ((pages.get(page(row))||[]).length!==1 ||
          (owners.get(page(row))||[]).some(o=>key(o)!==id))) ||
        (old && (link?.customer_id!==cid || page(old)!==page(row))) ||
        (link?.review_reason && link.review_reason!=='unregistered')) {
      hold('本人識別IDを確認できません。顧客管理と名簿を照合してください'); continue;
    }
    // The customer API returns null for empty fields. Missing fields are not removals.
    if (row.contract_plan===undefined || row.status===undefined) {
      hold('契約プランまたはステータスを取得できません'); continue;
    }
    const tutors = row.tutors === null ? [] : row.tutors;
    if (!Array.isArray(tutors) || tutors.length>1 || tutors.some(t=>t?.unresolved || !clean(t?.name))) {
      hold('担当Tutorを一意に特定できません'); continue;
    }
    const next = {...row,homeroom_tutor:tutors[0]?.name || null};
    if (!clean(next.name) || (!old && !clean(next.status)) || !validDate(clean(next.start_month)) ||
        rosterFields.some(f=>clean(next[f])?.length > (['status','contract_plan'].includes(f)?100:255))) {
      hold('氏名・ステータス・開始日または入力の長さを確認してください'); continue;
    }
    if (old) matched++;
    const auto = {}, review = {};
    for (const field of rosterFields) {
      const before = clean(old?.[field]), after = clean(next[field]);
      if (before===after) continue;
      const dest = old && (after || syncIncludingClears.includes(field)) ? auto : review;
      dest[field] = {before,after};
    }
    const identity = {student_id:id,customer_id:cid,notion_page_id:row.notion_page_id || null,name:clean(next.name)};
    if (Object.keys(auto).length) changes.push({...identity,kind:'auto',diff:auto});
    if (Object.keys(review).length) changes.push({...identity,kind:old?'update':'new',diff:review});
  }
  return {changes,matched};
}
