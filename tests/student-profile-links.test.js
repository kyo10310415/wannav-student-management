import { test } from 'node:test';
import assert from 'node:assert/strict';
import { studentProfileLinks } from '../src/services/studentProfileLinks.js';
import { reminderPayload } from '../src/jobs/extensionLessonReminder.js';

const origin = 'https://customers.example.test';
const id = '12345678-1234-4321-8123-123456789012';
const env = { ROSTER_DIRECT_SYNC: 'true', ROSTER_CUSTOMER_ORIGIN: origin };
const rows = ['S1', 'S2', 'S1'].map(student_id => ({
  student_id, notion_url: 'https://www.notion.so/legacy', notion_page_id: '0'.repeat(32)
}));

test('profile links are unchanged before direct sync is enabled', async () => {
  assert.equal(await studentProfileLinks(rows, null, {}), rows);
});

test('batch profile lookups select only verified customers and suppress unlinked Notion destinations', async t => {
  const old = process.env.ROSTER_CUSTOMER_ORIGIN;
  t.after(() => {
    if (old === undefined) delete process.env.ROSTER_CUSTOMER_ORIGIN;
    else process.env.ROSTER_CUSTOMER_ORIGIN = old;
  });
  process.env.ROSTER_CUSTOMER_ORIGIN = origin;
  let calls = 0;
  const result = await studentProfileLinks(rows, async (sql, params) => {
    calls++;
    assert.match(sql, /review_reason IS NULL AND customer_id IS NOT NULL/);
    assert.deepEqual(params, [['S1', 'S2']]);
    return { rows: [{ student_id: 'S1', customer_id: id }] };
  }, env);
  assert.equal(calls, 1);
  const url = origin + '/students/' + id;
  assert.deepEqual(result.map(x => x.notion_url), [url, null, url]);
  assert.equal(rows[0].notion_url, 'https://www.notion.so/legacy');
  const field = row => reminderPayload(row, 'hearing', 1).embeds[0].fields[2];
  assert.deepEqual(field(result[0]), {name: '顧客管理リンク', value: url});
  assert.equal(field(result[1]).value, '未設定');
  assert.equal(field({ ...result[0], notion_url: url + '?redirect=bad' }).value, '未設定');
  assert.equal(field({ ...result[0], notion_url: rows[0].notion_url }).value, '未設定');
});

test('customer links reject untrusted origins and malformed identifiers', async () => {
  const query = customer_id => async () => ({ rows: [{ student_id: 'S1', customer_id }] });
  await assert.rejects(studentProfileLinks(rows, query('bad'), env), /Invalid customer link/);
  await assert.rejects(studentProfileLinks(rows, query(id), {
    ...env, ROSTER_CUSTOMER_ORIGIN:'http://customers.example.test'
  }), /Invalid customer link/);
});
