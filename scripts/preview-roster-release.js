import {prepareStudents} from '../src/services/internalRoster.js';
import {protectedStudents} from '../src/services/rosterComparison.js';

// Pure simulation. Never change the reviewed baseline, persisted decisions or DB.
export function previewRelease(current, sources, links, reviewed) {
  const {customers,origin,holds}=sources;
  const ids=new Set(reviewed);
  if(!ids.size || ids.size!==reviewed.length || reviewed.some(id=>!holds.has(id)))
    throw Error('Invalid release list');
  const pages=new Map();
  const page=s=>s.notion_page_id?.replaceAll('-','').toLowerCase();
  for(const row of current) pages.set(page(row),(pages.get(page(row))||0)+1);
  const prior=new Map(links.map(link=>[link.student_id,link]));
  const candidates=new Map(prepareStudents(customers,origin).students.map(s=>[s.student_id,s]));
  const remaining=new Set([...holds].filter(id=>!ids.has(id)));
  const projected=protectedStudents(current,customers,origin,remaining);
  const released=[];
  for(const [i,row] of current.entries()){
    if(!ids.has(row.student_id)) continue;
    const previous=prior.get(row.student_id);
    const next=candidates.get(row.student_id);
    if(!page(row) || pages.get(page(row))!==1 || !next || projected.rows[i]===row ||
      !previous || previous.review_reason!=='baseline' || previous.customer_id)
      throw Error('Review no longer matches roster');
    released.push(row.student_id);
  }
  if(released.length!==ids.size) throw Error('Missing reviewed student');
  return {sources:{...sources,holds:remaining},links:links.filter(x=>!ids.has(x.student_id)),released};
}
