import {isDeepStrictEqual} from 'node:util';
import {prepareStudents} from '../src/services/internalRoster.js';
import {normalizeStudentTextTypeStudentId as normalize} from '../src/services/studentTextTypeService.js';

const fields = ['name','status','contract_plan','character_name','homeroom_tutor',
  'youtube_channel_id','x_account_id','start_month'];
const page = row => row.notion_page_id?.replaceAll('-', '').toLowerCase() || null;
const values = row => Object.fromEntries(fields.map(key => [key,row[key] ?? null]));

// Produce a reviewable snapshot. Bind the decision to both identities and both sets of values.
export function reviewChange(current, sources, links, id) {
  const matches = list => list.filter(row => normalize(row.student_id) === normalize(id));
  const existing = matches(current);
  const [prior] = matches(links);
  const raw = matches(sources.customers);
  const [next] = prepareStudents(raw, sources.origin).students;
  const old = existing[0];
  const reason = old ? 'conflict' : 'unregistered';
  if (!id || id !== normalize(id) || existing.length > 1 || raw.length !== 1 ||
      matches(links).length !== 1 || prior.student_id !== id || prior.review_reason !== reason ||
      [...sources.holds].some(held => normalize(held) === id) ||
      next?.student_id !== id || !next.name?.trim() || !next.status?.trim() ||
      raw[0].tutors?.length > 1 || (prior.customer_id && prior.customer_id !== next.customer_id) ||
      (!old && prior.customer_id) || (old && (old.student_id !== id || page(old) !== page(next))) ||
      (old && !page(old) && prior.customer_id !== next.customer_id))
    throw Error('Unverified roster change');

  if (next.start_month != null) {
    const date = new Date(next.start_month);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== next.start_month)
      throw Error('Invalid start date');
  }
  if (old?.lesson_start_date && !old.start_month) throw Error('Missing current start date');
  const customer = next.customer_id.toLowerCase();
  if (links.some(r => r.student_id !== id && r.customer_id?.toLowerCase() === customer) ||
      current.some(r => r !== old && page(next) && page(r) === page(next)) ||
      sources.customers.some(r => r !== raw[0] && (r.customer_id?.toLowerCase() === customer ||
        (page(next) && page(r) === page(next)))))
    throw Error('Ambiguous roster identity');

  return {student_id:id, customer_id:next.customer_id, notion_page_id:page(next),
    tutor_person_id:next.tutor_person_id, reason, before:old ? values(old) : null, after:values(next)};
}

// Simulation only. Neither the roster nor its review records are written back.
export function previewChanges(current, sources, links, approved) {
  if (new Set(current.map(r => r.student_id)).size !== current.length)
    throw Error('Duplicate current student');
  const changes = new Map();
  for (const decision of approved) {
    const id = decision.student_id;
    const actual = reviewChange(current, sources, links, id);
    if (changes.has(id) || !isDeepStrictEqual(decision, actual)) throw Error('Stale or duplicate decision');
    changes.set(id, actual);
  }
  const rows = new Map(current.map(r => [r.student_id,r]));
  for (const [id, change] of changes) {
    const row = rows.get(id) ?? {student_id:id, notion_page_id:change.notion_page_id};
    const next = {...row, ...change.after};
    if (!change.before || change.before.start_month !== next.start_month)
      next.lesson_start_date = next.start_month;
    rows.set(id, next);
  }
  return {current:[...rows.values()], links:links.map(link => {
    const change = changes.get(link.student_id);
    return change ? {...link, customer_id:change.customer_id, review_reason:null} : link;
  })};
}
