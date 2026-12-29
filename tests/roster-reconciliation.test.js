import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { reconcile } from '../scripts/roster-reconciliation.js';

test('offline candidates require verified fields and unchanged identities', () => {
  const hash = v => createHash('sha256').update(v).digest('hex');
  const row = {id:'A', fields:Array(9).fill(hash('')), plan:true, people:[hash('person')]};
  const db = structuredClone(row);
  db.fields[4] = hash('label');
  db.fields[8] = hash('2026-01-01');
  const notion = structuredClone(db);
  notion.unresolved = true;
  notion.fields[4] = hash('person');
  const preview = (n, ids=['A']) => reconcile([row],[db],[n],new Set(ids))[0];
  assert.deepEqual(preview(notion).changes,['homeroom_tutor','lesson_start_date']);
  assert.equal(row.fields[4],hash(''));
  assert.equal(preview(notion,[]).reason,'review');
  assert.equal(preview({...notion,people:[hash('other')]}).reason,'tutor');
  assert.equal(preview({...notion,plan:false}).reason,'no-plan');
  db.fields[7] = hash('other page');
  assert.equal(preview(notion).reason,'source');
  notion.fields[7] = db.fields[7];
  assert.equal(preview(notion).reason,'review');
  assert.throws(()=>reconcile([row],[db,db],[notion],new Set()));
});
