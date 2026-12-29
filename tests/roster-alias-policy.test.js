import test from 'node:test';
import assert from 'node:assert/strict';
import { aliasPolicySQL } from '../src/db/roster-alias-policy.js';

const rows = ['A','B'].map(id => ({
  action:'archive', id, primary:id+'-PRIMARY', identity:'a'.repeat(64)
}));

test('only distinct approved alias pairs are allowed into the SQL', () => {
  for (const patch of [{id:'A'}, {primary:'A-PRIMARY'}, {primary:'B'}, {id:"B'--"},
    {identity:'unknown'}, {action:'link'}]) {
    assert.throws(() => aliasPolicySQL({rows:[rows[0], {...rows[1], ...patch}]}));
  }
  assert.throws(() => aliasPolicySQL({rows:rows.slice(1)}));
});

test('exclude only alias keys, guard the owner and preserve history without DML', () => {
  const sql = aliasPolicySQL({rows:[...rows,{action:'link',id:'C'}]});
  assert.match(sql,/student_id IS NULL OR student_id NOT IN \('A','B'\)/);
  assert.match(sql,/vq_diagnosis_notifications/);
  assert.match(sql,/wannav\.isolated_copy/);
  assert.match(sql,/FORCE ROW LEVEL SECURITY/);
  assert.match(sql,/WITH CHECK/);
  assert.doesNotMatch(sql,/\b(DELETE|UPDATE|INSERT|DROP|TRUNCATE)\b/i);
});
