import test from 'node:test';
import assert from 'node:assert/strict';
import { paidRequests, parseRequests } from '../src/services/additionalLessons.js';
import { sendAdditionalLessonNotices } from '../src/jobs/additionalLessonNotices.js';

const cutoff = { started_at: '2026-12-21 09:00:00', now: '2026-12-22 12:00:00' };
function row(stamp, paid = '2026/12/22') {
  const cells = [stamp, '', '生徒', 'S1'];
  cells[12] = paid;
  return cells;
}
const url = 'https://example.invalid/extra';
const chatUrl = 'https://discord.com/channels/100/200';
const discordId = '123456789012345678';
const paid = paidRequests(parseRequests([row('2026/12/21 9:00:01'), row('2026/12/21 10:00:00')]), cutoff);

test('late payment never promotes a pre-cutoff application, including a repeat student', () => {
  const requests = parseRequests([
    row('2026/12/20 23:59:59'), row('2026/12/21 9:00:00'), row('2026/12/21 9:00:01'),
    row('2026/12/21 10:00:00'), row('2026/12/23 12:00:00'), row('invalid')
  ]);
  assert.equal(paid.length, 2);
  assert.notEqual(paid[0].request_key, paid[1].request_key);
  assert.deepEqual(paidRequests(requests, cutoff), paid);
  assert.deepEqual(paidRequests(requests, null), []);
  for (const date of ['', '間違い', '2026/02/29', '振込完了']) {
    assert.deepEqual(paidRequests(parseRequests([row('2026/12/21 9:00:01', date)]), cutoff), []);
  }
});

function fixture() {
  const claims = new Set(), confirmed = [], attempts = [];
  const deps = {
    ready: () => true,
    fetchContacts: async () => [{ studentId: 'S1', chatUrl, discordId }],
    send: async (...args) => { attempts.push(args); return { success: true, id: 'message' }; },
    db: async (sql, params) => {
      if (sql.includes('jsonb_to_recordset')) {
        assert.match(sql, /a.notice_eligible AND a.notice_claimed_at IS NULL/);
        assert.match(sql, /t.notion_name = s.homeroom_tutor/);
        assert.doesNotMatch(sql, /booked|completed/);
        return { rows: JSON.parse(params[0]).map(p => ({ ...p, additional_lesson_url: deps.url })) };
      }
      if (sql.includes('SET notice_claimed_at')) {
        assert.match(sql, /notice_eligible AND notice_claimed_at IS NULL/);
        if (claims.has(params[0])) return { rows: [] };
        claims.add(params[0]);
        return { rows: [{}] };
      }
      assert.match(sql, /notice_message_id/);
      confirmed.push(params);
    },
    url
  };
  return { claims, confirmed, attempts, deps, run: () => sendAdditionalLessonNotices(paid, deps) };
}

test('concurrent runs send each application once, to the correct chat with only the student mention', async () => {
  const f = fixture();
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.attempts.length, 2);
  assert.deepEqual(f.confirmed, paid.map(p => [p.request_key, 'message']));
  assert.deepEqual(f.attempts[0], [chatUrl, {
    content: `<@${discordId}>

この度は追加レッスンの申し込みありがとうございます！

下記のリンクより追加レッスンのご予約をお取りください！
${url}

今後ともWannaVをよろしくお願いいたします。`,
    allowedMentions: { parse: [], users: [discordId] }
  }]);
});

test('missing settings are retried and missing mention IDs do not prevent delivery', async () => {
  const f = fixture();
  for (const value of [null, '', 'http://example.invalid', 'https://example.invalid/' + 'a'.repeat(2000)]) {
    f.deps.url = value;
    assert.equal((await f.run()).pending, 2);
  }
  f.deps.url = url;
  f.deps.fetchContacts = async () => [];
  assert.equal((await f.run()).pending, 2);
  assert.equal(f.claims.size, 0);
  f.deps.fetchContacts = async () => [{ studentId: 'S1', chatUrl, discordId: 'invalid' }];
  assert.equal((await f.run()).sent, 2);
  assert.deepEqual(f.attempts[0][1].allowedMentions, { parse: [] });
  assert.match(f.attempts[0][1].content, /^この度/);
});

test('unavailable bot defers, ambiguous Discord responses never trigger duplicate sends', async () => {
  const f = fixture();
  f.deps.ready = () => false;
  assert.equal((await f.run()).pending, 2);
  assert.equal(f.claims.size, 0);
  f.deps.ready = () => true;
  f.deps.send = async () => { throw Error('timeout'); };
  assert.equal((await f.run()).unconfirmed, 2);
  assert.equal((await f.run()).unconfirmed, 0);
  assert.equal(f.confirmed.length, 0);
});
