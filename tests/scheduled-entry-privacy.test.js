import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { inspect } from 'node:util';
const marker = 'SYNTHETIC_SCHEDULE_PRIVATE';
async function fixture({ fail = false, disabled = false, monthEnd = true, paused = false, env = {}, clock } = {}) {
  const schedules = [], calls = [], logs = [];
  const provider = name => async (...args) => { calls.push({ name, args }); if (fail) throw Object.assign(new Error(marker), { code: marker, response: { data: marker } }); return { message: marker, rowCount: 2, privateData: marker }; };
  const names = ['sendAdditionalLessonNotices','syncAdditionalLessons','sendDailyReminders','sendDailyStatsReport','checkAndExecuteSchedules','checkStampRallyAchievements','sendLessonReportReminder','sendSurveyReminderNotifications','dailyRedListUpdate','monthlyRedListReset','weeklyTutorSnapshot','monthlyTutorSnapshot','monthlyFunnelSnapshot','sendDailyReportReminder','minutesAutoGenerate','monthlyTutorSatisfactionExport','recoverPendingBroadcastJobs','snapshotActionPointTutors','snapshotMonthlyActionPoints','captureTutorMonthSnapshot','autoLessonReport'];
  const deps = Object.fromEntries(names.map(name => [name, provider(name)]));
  deps.sendMonthlyBookingNotifications = provider('sendMonthlyBookingNotifications');
  deps.sendTutorBookingNotifications = provider('sendTutorBookingNotifications');
  deps.internalFetch = async (...args) => { const result = await provider('internalFetch')(...args); return { json: async () => result }; };
  const imports = { './jobs/vqDiagnosisChecker.js': { default: provider('vqDiagnosisChecker') }, './db/connection.js': { query: provider('query') } };
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('// Schedule students & tutors sync'), source.indexOf('const port =')) + source.slice(source.indexOf('// Render再起動'));
  const transformed = block.replace(/await import\('([^']+)'\)/g, (_, path) => `imports[${JSON.stringify(path)}]`);
  class FixtureDate extends Date { constructor(...args) { super(...(args.length ? args : clock ? [clock.now] : [monthEnd ? '2026-10-31T12:00:00Z' : '2026-10-15T12:00:00Z'])); } }
  runInNewContext(transformed, { ...deps, imports, Date: FixtureDate, process: { env: { ...env, ...(disabled ? { DISCORD_REMINDERS_ENABLED: 'false', DISCORD_STATS_REPORT_ENABLED: 'false', LESSON_REPORT_REMINDER_ENABLED: 'false' } : { BOOKING_DELIVERY_PAUSED:String(paused) }) } }, console: Object.fromEntries(['log','error'].map(level => [level, (...args) => logs.push(inspect(args))])), cron: { schedule: (expression, callback, options) => schedules.push({ expression, callback, options }) } });
  await new Promise(resolve => setImmediate(resolve));
  return { schedules, calls, logs };
}
test('all scheduled job errors and initial recovery hide provider diagnostics', async () => {
  const f = await fixture({ fail: true });
  for (const job of f.schedules) await job.callback();
  assert.equal(f.schedules.length, 25);
  assert.equal(f.logs.join('\n').includes(marker), false);
  assert.equal(f.calls.some(call => call.name === 'query'), true);
});
test('successful scheduled jobs retain calls and Tokyo schedule configuration without result payload logs', async () => {
  const f = await fixture();
  for (const job of f.schedules) await job.callback();
  assert.equal(f.logs.join('\n').includes(marker), false);
  assert.equal(f.calls.filter(call => call.name === 'syncAdditionalLessons').length, 1);
  assert.equal(f.calls.filter(call => call.name === 'sendAdditionalLessonNotices').length, 1);
  assert.equal(f.schedules.every(job => job.options.timezone === 'Asia/Tokyo'), true);
  assert.equal(f.schedules.filter(job => job.expression === '0 17 5,10,20,25 * *').length, 1);
  assert.equal(f.calls.filter(call => call.name === 'sendMonthlyBookingNotifications').length, 1);
  assert.equal(f.schedules.filter(job => job.expression === '0 17 6,11,15,25,28-30 * *').length, 1);
  assert.equal(f.calls.filter(call => call.name === 'sendTutorBookingNotifications').length, 1);
  for (const name of ['weeklyTutorSnapshot','monthlyTutorSnapshot','monthlyTutorSatisfactionExport','captureTutorMonthSnapshot','minutesAutoGenerate','vqDiagnosisChecker','recoverPendingBroadcastJobs']) assert.equal(f.calls.some(call => call.name === name), true, name);
  assert.equal(f.calls.filter(call => call.name === 'internalFetch').length, 3);
  assert.equal(f.calls.filter(call => call.name === 'query').length, 1);
});
test('migration pauses only booking and daily reminders', async () => {
  const f = await fixture({paused:true});
  for (const job of f.schedules) await job.callback();
  assert.equal(f.schedules.some(j=>j.expression==='0 17 6,11,15,25,28-30 * *'),false);
  assert.equal(f.schedules.some(j=>j.expression==='0 17 15 * *'),true);
  for (const name of ['sendDailyReminders','sendMonthlyBookingNotifications'])
    assert.equal(f.calls.some(c=>c.name===name),false);
  for (const name of ['sendAdditionalLessonNotices','sendLessonReportReminder'])
    assert.equal(f.calls.some(c=>c.name===name),true);
});
test('one JST date during a pause enables only the unreserved tutor job and never repeats next year', async () => {
  const clock = { now: '2026-12-29T10:00:00Z' };
  const env = { TUTOR_UNRESERVED_ON: '2026-12-30', BOOKING_HANDOVER_BY_MONTH: 'true' };
  const f = await fixture({paused:true, env, clock});
  const jobs = f.schedules.filter(j => j.expression === '0 17 30 12 *');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].options.timezone, 'Asia/Tokyo');
  assert.ok(f.schedules.some(j => j.expression === '0 17 15 * *'));
  assert.ok(!f.schedules.some(j => ['0 17 5,10,20,25 * *','0 17 6,11,15,25,28-30 * *'].includes(j.expression)));
  for (const job of f.schedules.filter(j => j.expression === '0 17 * * *')) await job.callback();
  assert.ok(f.calls.some(c => c.name === 'sendLessonReportReminder'));
  for (const now of ['2026-12-30T08:00:00Z','2026-12-30T15:00:00Z','2027-01-05T08:00:00Z','2027-12-30T08:00:00Z']) {
    clock.now = now;
    await jobs[0].callback();
  }
  const deliveries = f.calls.filter(c => c.name === 'sendTutorBookingNotifications');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].args[0].now.toISOString(), '2026-12-30T08:00:00.000Z');
  assert.ok(!f.calls.some(c => ['sendDailyReminders','sendMonthlyBookingNotifications'].includes(c.name)));
});

test('invalid, expired, disabled and normal modes never register a duplicate tutor exception', async () => {
  const env = { TUTOR_UNRESERVED_ON: '2026-12-30', BOOKING_HANDOVER_BY_MONTH: 'true' };
  for (const opts of [
    {disabled:true}, {paused:false}, {env:{...env,BOOKING_HANDOVER_BY_MONTH:'false'}},
    {clock:{now:'2026-12-30T08:01:00Z'}},
    ...['2026-12-15','2026-12-29','2027-02-30','2026-12-30 *'].map(date=>({env:{...env,TUTOR_UNRESERVED_ON:date}}))
  ]) {
    const f = await fixture({paused:true,env,...opts});
    assert.ok(!f.schedules.some(j=>/^0 17 \d+ \d+ \*$/.test(j.expression)));
  }
});

test('disabled reminder settings retain registration behavior', async () => {
  const f = await fixture({ disabled: true });
  assert.equal(f.schedules.length, 20);
  for (const job of f.schedules) await job.callback();
  assert.equal(f.schedules.some(job => job.expression === '0 17 5,10,20,25 * *'), false);
  assert.equal(f.schedules.some(job => job.expression === '0 17 6,11,15,25,28-30 * *'), false);
  for (const name of ['sendAdditionalLessonNotices','sendDailyReminders','sendDailyStatsReport','sendLessonReportReminder']) assert.equal(f.calls.some(call => call.name === name), false);
});
test('month-end gates still skip monthly tutor jobs on ordinary days', async () => {
  const f = await fixture({ monthEnd: false });
  for (const job of f.schedules) await job.callback();
  for (const name of ['monthlyTutorSnapshot','monthlyTutorSatisfactionExport']) assert.equal(f.calls.some(call => call.name === name), false);
});
test('Discord reply monitor catch hides error codes and names', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('startDiscordReplyMonitor();'), source.indexOf('const app ='));
  const logs = [], scheduled = []; let starts = 0;
  runInNewContext(block, { startDiscordReplyMonitor: () => starts++, checkDiscordReplyAlerts: async () => { throw Object.assign(new Error(marker), { code: marker, name: marker }); }, cron: { schedule: (expression, callback) => scheduled.push({ expression, callback }) }, console: { error: (...args) => logs.push(inspect(args)) } });
  assert.equal(starts, 1); assert.equal(scheduled[0].expression, '*/5 * * * *');
  scheduled[0].callback(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(logs.length, 1); assert.equal(logs.join('\n').includes(marker), false);
});
