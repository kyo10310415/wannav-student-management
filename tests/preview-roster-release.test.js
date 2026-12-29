import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {previewRelease} from '../scripts/preview-roster-release.js';
const current=['A','B'].map(student_id=>({student_id,notion_page_id:randomUUID(),name:'Test',contract_plan:'Plan'}));
const sources={holds:new Set(['A','B']),origin:'https://example.org',customers:current.map(x=>({...x,customer_id:randomUUID()}))};
const links=current.map(({student_id})=>({student_id,review_reason:'baseline'}));
test('preview only releases reviewed rows and leaves both originals intact',()=>{
  const result=previewRelease(current,sources,links,['A']);
  assert.deepEqual([...result.sources.holds],['B']);
  assert.deepEqual(result.links,[links[1]]);
  assert.equal(sources.holds.size,2);
  assert.equal(links.length,2);
});
test('reject stale, duplicate, shared and independently held records',()=>{
  for(const ids of [[],['A','A'],['C']])assert.throws(()=>previewRelease(current,sources,links,ids));
  for(const change of [{notion_page_id:current[1].notion_page_id},{name:'changed'}])
    assert.throws(()=>previewRelease([{...current[0],...change},current[1]],sources,links,['A']));
  assert.throws(()=>previewRelease(current,sources,[{student_id:'A',review_reason:'identity'}],['A']));
});
