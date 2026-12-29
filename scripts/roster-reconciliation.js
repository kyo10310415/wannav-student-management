import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const empty = createHash('sha256').update('').digest('hex');
const fields = ['name','status','contract_plan','character_name','homeroom_tutor',
  'youtube_channel_id','x_account_id','notion_page_id','lesson_start_date'];

function unique(rows) {
  const result = new Map(rows.map(r => [r.id, r]));
  if (result.size !== rows.length || rows.some(r => !r.id || r.fields.length !== fields.length ||
      r.fields.some(v => !/^[a-f0-9]{64}$/.test(v)))) throw Error('Invalid roster or duplicate student');
  return result;
}

// Offline only. Compare field fingerprints without exposing customer values.
// Allow a retained display label only when the same single person ID is present.
export function reconcile(current, customers, notion, review) {
  unique(current);
  const db = unique(customers), source = unique(notion);
  return current.map(row => {
    const next = db.get(row.id), original = source.get(row.id);
    const hold = reason => ({...row, reason, changes: []});
    if (!next || !original) return hold('missing');
    if (!next.plan || !original.plan) return hold('no-plan');
    if (next.unresolved || !isDeepStrictEqual(next.people,original.people)) return hold('tutor');
    const label = original.unresolved && next.people?.length === 1 && next.people[0] !== empty &&
      next.fields[4] !== empty && next.fields[4] !== next.people[0];
    if (original.unresolved && !label) return hold('tutor');
    if (original.fields.some((v,i) => v !== next.fields[i] && !(i === 4 && label))) return hold('source');
    const changes = fields.filter((_,i) => row.fields[i] !== next.fields[i]);
    if (!changes.length) return hold(null);
    if (!review.has(row.id) || changes.some(key => {
      const i = fields.indexOf(key);
      if (next.fields[i] === empty) return true;
      if (i === 8 || i === 4) return row.fields[i] !== empty;
      return i !== 5 && i !== 6;
    })) return hold('review');
    return {...row, fields: [...next.fields], changes, reason: null};
  });
}
