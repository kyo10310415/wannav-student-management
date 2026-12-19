import test from 'node:test';
import assert from 'node:assert/strict';
import { sendTutorBookingNotifications } from '../src/jobs/tutorBookingNotifications.js';

function tutor(id, overrides = {}) {
  return {
    id,
    discord_user_id: `${id}23456789012345678`,
    discord_webhook_url: `https://discord.com/api/webhooks/${id}34567890123456789/${'a'.repeat(60)}`,
    ...overrides
  };
}

function student(studentId, name, tutorId, count = 0) {
  return { student_id: studentId, name, booking_user_id: tutorId, reservation_count: count };
}

function fixture({ tutors = [tutor(1)], students = [], post = async () => ({ data: { id: 'sent' } }) } = {}) {
  const attempts = [];
  const queries = [];
  const confirmed = [];
  const claims = new Set();

  async function db(sql, params) {
    queries.push({ sql, params });
    if (sql.includes('SELECT u.id')) return { rows: tutors };
    if (sql.includes('WITH reservation_counts')) {
      assert.match(sql, /NOT IN \([^)]*'在籍プラン'/);
      return { rows: students };
    }
    if (sql.includes('ON CONFLICT')) {
      const key = params.join('/');
      if (claims.has(key)) return { rows: [] };
      claims.add(key);
      return { rows: [{}] };
    }
    assert.match(sql, /SET sent_at = NOW\(\)/);
    confirmed.push(params);
    return { rows: [] };
  }

  return {
    run: iso => sendTutorBookingNotifications({
      now: new Date(iso), db,
      post(url, payload, options) {
        attempts.push({ url, payload, options });
        return post(url, payload, options);
      }
    }),
    attempts, queries, confirmed
  };
}

test('the 15th calendar notice pings only the configured Tutor and does not load students', async () => {
  const primary = tutor(1);
  const f = fixture({
    tutors: [
      primary,
      tutor(2, { discord_webhook_url: 'https://example.test/not-discord' }),
      tutor(3, { discord_user_id: '@everyone' })
    ]
  });
  assert.deepEqual(await f.run('2027-01-15T08:00:00Z'), {
    sent: 1, invalidSettings: 2, noUnreserved: 0, alreadyClaimed: 0, unconfirmed: 0
  });
  assert.equal(f.queries.some(({ sql }) => sql.includes('WITH reservation_counts')), false);
  const [{ url, payload, options }] = f.attempts;
  assert.equal(url, primary.discord_webhook_url);
  assert.equal(payload.content, `<@${primary.discord_user_id}>

お疲れ様です！

毎月20日に生徒様へ予約リンクの自動送信を実行します！

それまでに来月のカレンダーの調整をしておいてください！`);
  assert.deepEqual(payload.allowed_mentions, { parse: [], users: [primary.discord_user_id] });
  assert.equal(options.maxRedirects, 0);
  assert.deepEqual(options.params, { wait: true });
  assert.deepEqual(f.confirmed, [['2027-01-15', 1]]);
});

test('unreserved notices show only matching Tutors their own students and omit empty lists', async () => {
  const first = tutor(1);
  const second = tutor(2);
  const f = fixture({
    tutors: [first, second, tutor(3)],
    students: [student('S1', '生徒A', 1), student('S2', '生徒B', 2, 1), student('S3', '未確定', null)]
  });
  assert.equal((await f.run('2026-12-25T08:00:00Z')).noUnreserved, 1);
  const [a, b] = f.attempts;
  assert.equal(a.url, first.discord_webhook_url);
  assert.match(a.payload.content, /以下の生徒様の1月の予約回数が2回未満です！/);
  assert.match(a.payload.content, /生徒A（予約0回）/);
  assert.doesNotMatch(a.payload.content, /生徒B|未確定/);
  assert.equal(b.url, second.discord_webhook_url);
  assert.match(b.payload.content, /生徒B（予約1回）/);
  assert.doesNotMatch(b.payload.content, /生徒A|未確定/);
  assert.equal(f.attempts.length, 2);
});

test('the previous-month notices and current-month notices use the correct month in JST', async () => {
  const dates = [
    ['2026-12-25T08:00:00Z', '2027-01-01', '2027-02-01', '1月', true],
    ['2026-12-30T08:00:00Z', '2027-01-01', '2027-02-01', '1月', true],
    ['2027-01-06T08:00:00Z', '2027-01-01', '2027-02-01', '1月', false],
    ['2027-01-11T08:00:00Z', '2027-01-01', '2027-02-01', '1月', false],
    ['2027-02-28T08:00:00Z', '2027-03-01', '2027-04-01', '3月', true],
    ['2028-02-29T08:00:00Z', '2028-03-01', '2028-04-01', '3月', true]
  ];
  const f = fixture({ students: [student('S1', '生徒A', 1)] });
  for (const [iso, startDate, endDate, month, excludeHandovers] of dates) {
    assert.equal((await f.run(iso)).sent, 1);
    const lookup = f.queries.filter(({ sql }) => sql.includes('WITH reservation_counts')).at(-1);
    assert.deepEqual(lookup.params, [startDate, endDate, excludeHandovers]);
    assert.ok(f.attempts.at(-1).payload.content.includes(`生徒様の${month}の予約回数`));
  }
  for (const ordinaryDay of ['2028-02-28T08:00:00Z', '2027-01-28T08:00:00Z', '2027-01-29T08:00:00Z', '2027-01-11T15:00:00Z']) {
    assert.equal(await f.run(ordinaryDay), undefined);
  }
  assert.equal(f.attempts.length, dates.length);
});

test('long lists stay within the Discord content limit and only mention the Tutor once', async () => {
  const students = Array.from({ length: 28 }, (_, index) =>
    student(`S${index}`, `生徒${String(index).padStart(2, '0')} ${'長'.repeat(155)}`, 1)
  );
  const f = fixture({ students });
  assert.equal((await f.run('2027-01-06T08:00:00Z')).sent, 1);
  assert.ok(f.attempts.length > 1);
  assert.deepEqual(f.attempts.map(({ payload }) => payload.allowed_mentions.users.length),
    [1, ...Array(f.attempts.length - 1).fill(0)]);
  assert.ok(f.attempts.every(({ payload }) => payload.content.length <= 2000));
  const delivered = f.attempts.flatMap(({ payload }) => payload.content.split('\n').filter(line => line.startsWith('・')));
  assert.deepEqual(delivered, students.map(({ name }) => `・${name}（予約0回）`));
  assert.deepEqual(f.confirmed, [['2027-01-06', 1]]);
});

test('competing jobs do not resend and a failed delivery does not block the next Tutor', async () => {
  const first = tutor(1);
  const f = fixture({
    tutors: [first, tutor(2)],
    async post(url) {
      if (url === first.discord_webhook_url) throw new Error('Unconfirmed request');
      return { data: { id: 'sent' } };
    }
  });
  const results = await Promise.all([f.run('2027-01-15T08:00:00Z'), f.run('2027-01-15T08:00:00Z')]);
  assert.equal(results.reduce((count, result) => count + result.alreadyClaimed, 0), 2);
  assert.equal(results.reduce((count, result) => count + result.unconfirmed, 0), 1);
  assert.equal(f.attempts.length, 2);
  assert.deepEqual(f.confirmed, [['2027-01-15', 2]]);
});
