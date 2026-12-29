import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { sendMonthlyBookingNotifications } from '../src/jobs/monthlyBookingNotifications.js';
import { client } from '../src/services/discordService.js';

after(() => client.destroy());

function recipient(studentId, overrides = {}) {
  return {
    student_id: studentId,
    homeroom_tutor: 'Assigned Tutor',
    booking_user_id: 1,
    contract_plan: '通常プラン',
    funnel_regular_booking_url: 'https://example.test/regular',
    funnel_pro_booking_url: 'https://example.test/pro',
    reservation_count: 0,
    ...overrides
  };
}

function fixture(recipients, options = {}) {
  const attempts = [];
  const selectedBounds = [];
  const claims = new Set();
  const confirmed = [];
  const contacts = recipients.map((student, index) => ({
    studentId: student.student_id,
    chatUrl: `https://discord.com/channels/123/${1000 + index}`
  }));

  async function db(sql, args) {
    if (sql.includes('WITH reservation_counts')) {
      assert.match(sql, /NOT IN \([^)]*'在籍プラン'/);
      assert.match(sql, /NOT \$3::boolean OR NOT EXISTS \([\s\S]*FROM handover_assignments ha[\s\S]*ha.student_id = s.student_id[\s\S]*BTRIM\(ha.handover_tutor_name,[^\n]+<> ''/);
      selectedBounds.push(args);
      return { rows: recipients };
    }
    if (sql.includes('ON CONFLICT')) {
      const key = args.join('/');
      if (claims.has(key)) return { rows: [] };
      claims.add(key);
      return { rows: [{}] };
    }
    assert.match(sql, /SET sent_at = NOW\(\)/);
    confirmed.push(args);
    return { rows: [] };
  }

  async function send(url, payload) {
    attempts.push({ url, payload });
    return options.send ? options.send(url) : { success: true, id: String(attempts.length) };
  }

  return {
    run: iso => sendMonthlyBookingNotifications({
      now: new Date(iso), db, fetchContacts: async () => options.contacts ?? contacts, send
    }),
    attempts, selectedBounds, confirmed
  };
}

test('20th sends next month’s link even when the student has already booked twice', async () => {
  const f = fixture([
    recipient('S1', { reservation_count: 2 }),
    recipient('S2', {
      contract_plan: 'プロプラン',
      booking_user_id: 2,
      funnel_pro_booking_url: 'https://example.test/tutor-two/pro'
    })
  ]);
  assert.equal((await f.run('2026-12-20T08:00:00Z')).sent, 2);
  assert.deepEqual(f.selectedBounds, [[null, null, true]]);
  assert.equal(f.attempts[0].url, 'https://discord.com/channels/123/1000');
  assert.match(f.attempts[0].payload.content, /1月分のレッスン.*2回分のご予約/);
  assert.match(f.attempts[0].payload.content, /URL：https:\/\/example.test\/regular/);
  assert.match(f.attempts[1].payload.content, /URL：https:\/\/example.test\/tutor-two\/pro/);
  assert.deepEqual(f.attempts[1].payload.allowedMentions, { parse: [] });
  assert.deepEqual(f.confirmed, [['2026-12-20', 'S1', '1'], ['2026-12-20', 'S2', '2']]);
});

test('a verified PRO form copied into the regular field remains available to PRO only', async () => {
  const f = fixture([recipient('P', {contract_plan: 'PROプラン', funnel_regular_booking_url: 'https://example.test/pro'})]);
  assert.equal((await f.run('2027-01-05T08:00:00Z')).sent, 1);
});

test('shared mentions, shared channels and identical plan URLs are excluded before claiming', async () => {
  const f = fixture([recipient('A'), recipient('B'), recipient('C', {
    funnel_pro_booking_url: ' https://example.test/regular '
  })], { contacts: [
    { studentId: 'A', chatUrl: 'https://discord.com/channels/123/1', discordId: '123456789012345678' },
    { studentId: 'OTHER', discordId: '123456789012345678' },
    { studentId: 'B', chatUrl: 'https://discord.com/channels/123/2' },
    { studentId: 'OTHER2', chatUrl: 'https://discord.com/channels/123/2' },
    { studentId: 'C', chatUrl: 'https://discord.com/channels/123/3' }
  ] });
  const result = await f.run('2027-01-05T08:00:00Z');
  assert.equal(result.skippedLink, 1);
  assert.equal(result.skippedChannel, 2);
  assert.equal(f.attempts.length, 0);
});

test('booking links and reminders mention only the student with a valid ID for that chat', async () => {
  const verified = '123456789012345678';
  const conflicting = '456789012345678901';
  const f = fixture([recipient('S1'), recipient('S2'), recipient('S3'), recipient('S4')], {
    contacts: [
      { studentId: 'S1', chatUrl: 'https://discord.com/channels/123/1000', discordId: verified },
      { studentId: 'S2', chatUrl: 'https://discord.com/channels/123/1001', discordId: '@everyone' },
      { studentId: 'S3', chatUrl: 'https://discord.com/channels/123/1002' },
      { studentId: 'S4', chatUrl: 'https://discord.com/channels/123/1003', discordId: '333333333333333333' },
      { studentId: 'S4', chatUrl: 'https://discord.com/channels/123/1003', discordId: conflicting }
    ]
  });

  for (const day of [20, 25]) {
    assert.equal((await f.run(`2026-12-${day}T08:00:00Z`)).sent, 3);
    const [first, ...withoutMention] = f.attempts.slice(-3).map(attempt => attempt.payload);
    assert.ok(first.content.startsWith(`<@${verified}>\n\nお世話になっております。`));
    assert.deepEqual(first.allowedMentions, { parse: [], users: [verified] });
    for (const payload of withoutMention) {
      assert.ok(payload.content.startsWith('お世話になっております。'));
      assert.deepEqual(payload.allowedMentions, { parse: [] });
    }
  }
});

test('25th uses next month’s counts and explicit months in both reminder variants', async () => {
  const f = fixture([recipient('S1'), recipient('S2', { reservation_count: 1 })]);
  await f.run('2026-12-25T08:00:00Z');
  assert.deepEqual(f.selectedBounds, [['2027-01-01', '2027-02-01', true]]);
  const [noReservation, oneReservation] = f.attempts.map(attempt => attempt.payload.content);
  assert.match(noReservation, /1月分のレッスンのご予約がまだ確認できていない/);
  assert.match(noReservation, /お早めに2回分のご予約/);
  assert.match(oneReservation, /1月分のレッスンは、1回分のご予約を確認/);
  assert.match(oneReservation, /お早めに残り1回分のご予約/);
  for (const text of [noReservation, oneReservation]) {
    assert.match(text, /1月中に受講できなかったレッスンは、2月へ繰り越す/);
    assert.doesNotMatch(text, /今月|翌月/);
  }
});

test('5th and 10th use the current month and can each send a reminder', async () => {
  const f = fixture([recipient('S1')]);
  assert.equal((await f.run('2027-01-05T08:00:00Z')).sent, 1);
  assert.equal((await f.run('2027-01-10T08:00:00Z')).sent, 1);
  assert.deepEqual(f.selectedBounds, [['2027-01-01', '2027-02-01', false], ['2027-01-01', '2027-02-01', false]]);
  assert.match(f.attempts[0].payload.content, /1月分のレッスンのご予約/);
  assert.match(f.attempts[0].payload.content, /今月中に受講できなかったレッスンは、翌月へ/);
  assert.equal(await f.run('2027-01-10T15:00:00Z'), undefined); // January 11 in Tokyo
  assert.equal(f.attempts.length, 2);
});

test('skips students with missing or ambiguous routing before claiming a delivery', async () => {
  const f = fixture([
    recipient('S1', { booking_user_id: null }),
    recipient('S2', { contract_plan: 'PROプラン', funnel_pro_booking_url: '' }),
    recipient('S3'),
    recipient('S4', { funnel_regular_booking_url: 'https://example.test/\ninvalid' }),
    recipient('S5')
  ], {
    contacts: [
      { studentId: 'S3', chatUrl: 'https://discord.com/channels/123/1000' },
      { studentId: 'S3', chatUrl: 'https://discord.com/channels/123/1001' },
      { studentId: 'S5', chatUrl: 'https://example.test/channels/123/1002' }
    ]
  });
  const result = await f.run('2027-01-20T08:00:00Z');
  assert.equal(result.skippedLink, 3);
  assert.equal(result.skippedChannel, 2);
  assert.equal(f.attempts.length, 0);
  assert.equal(f.confirmed.length, 0);
});

test('a concurrent run does not resend, and only confirmed deliveries are marked as sent', async () => {
  const f = fixture([recipient('S1'), recipient('S2'), recipient('S3')], {
    send(url) {
      if (url.endsWith('/1000')) return { success: false };
      if (url.endsWith('/1001')) throw new Error('Discord timeout');
      return { success: true, id: '3' };
    }
  });
  const date = '2027-01-20T08:00:00Z';
  const results = await Promise.all([f.run(date), f.run(date)]);
  assert.equal(results.reduce((sent, result) => sent + result.sent, 0), 1);
  assert.equal(results.reduce((failed, result) => failed + result.unconfirmed, 0), 2);
  assert.equal(results.reduce((ignored, result) => ignored + result.alreadyClaimed, 0), 3);
  assert.equal(f.attempts.length, 3);
  assert.deepEqual(f.confirmed, [['2027-01-20', 'S3', '3']]);
});
