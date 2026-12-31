import {installVnetTalents} from './integrations/vnetTalents.js';
import { installRosterExport } from './integrations/rosterExport.js';
import 'dotenv/config';
import { portalRoutes, correctionRoutes, portalURL } from './routes/tutorPortal.js';
import { autoLessonReport } from './jobs/autoLessonReport.js';
import { captureTutorMonthSnapshot } from './services/tutorMonthSnapshotService.js';
import { snapshotMonthlyActionPoints } from './services/actionPointHistoryService.js';
import { snapshotActionPointTutors } from './services/actionPointService.js';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serveStatic } from '@hono/node-server/serve-static';
import cron from 'node-cron';
import path from 'path';
import { fileURLToPath } from 'url';

// Get __dirname equivalent in ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Routes
import studentRoutes from './routes/students.js';
import tutorRoutes from './routes/tutors.js';
import lessonRoutes from './routes/lessons.js';
import reminderRoutes from './routes/reminders.js';
import emailReminderRoutes from './routes/emailReminders.js';
import externalRoutes from './routes/external.js';
import helperRequestRoutes from './routes/helper-requests.js';
import scheduleRoutes from './routes/schedules.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import extensionRoutes from './routes/extensions.js';
import suspensionRoutes from './routes/suspensions.js';
import statsRoutes from './routes/stats.js';
import databaseRoutes from './routes/database.js';
import broadcastRoutes from './routes/broadcast.js';
import gasBroadcastRoutes from './routes/gasBroadcast.js';
import surveyRoutes from './routes/survey.js';
import rouletteRoutes from './routes/roulette.js';
import settingsRoutes from './routes/settings.js';
import lessonCompletionRoutes from './routes/lessonCompletion.js';
import lessonReportReminderRoutes from './routes/lessonReportReminder.js';
import vqDiagnosisRoutes from './routes/vq-diagnosis.js';
import rosterApprovals, { initializeApprovals } from './routes/rosterApprovals.js';
import additionalLessons from './routes/additionalLessons.js';
import { sendAdditionalLessonNotices } from './jobs/additionalLessonNotices.js';
import { syncAdditionalLessons } from './services/additionalLessons.js';
import lessonReportRoutes from './routes/lessonReports.js';
import redListRoutes from './routes/redList.js';
import handoverRoutes from './routes/handover.js';
import tutorRedListRoutes from './routes/tutorRedList.js';
import dailyReportRoutes from './routes/dailyReports.js';
import minutesRoutes from './routes/minutes.js';
import lessonContentsRoutes from './routes/lessonContents.js';
import funnelRoutes from './routes/funnel.js';
import extensionReviewRoutes from './routes/extensionReview.js';

// Services
import { sendDailyReminders } from './services/reminderService.js';
import { sendDailyStatsReport } from './services/statsReportService.js';
import { checkAndExecuteSchedules } from './services/schedulerService.js';
import { checkStampRallyAchievements } from './services/stampRallyService.js';

// Jobs
import sendLessonReportReminder from './jobs/lessonReportReminder.js';
import sendDailyReportReminder from './jobs/dailyReportReminder.js';
import { sendExtensionLessonReminders } from './jobs/extensionLessonReminder.js';
import { sendSurveyReminderNotifications } from './jobs/surveyReminderNotification.js';
import { sendMonthlyBookingNotifications } from './jobs/monthlyBookingNotifications.js';
import { sendTutorBookingNotifications } from './jobs/tutorBookingNotifications.js';
import { dailyRedListUpdate } from './jobs/redListDaily.js';
import { monthlyRedListReset } from './jobs/redListMonthly.js';
import { monthlyTutorSatisfactionExport } from './jobs/tutorSatisfactionExport.js';
import { weeklyTutorSnapshot, monthlyTutorSnapshot } from './jobs/tutorWeeklySnapshot.js';
import { monthlyFunnelSnapshot } from './jobs/funnelMonthlySnapshot.js';
import { installApiAccess } from './security/apiAccess.js';
import { browserSecurityHeaders } from './security/browserHeaders.js';
import { configureInternalApi, internalFetch } from './security/internalApi.js';
import { query, getPool } from './db/connection.js';
import chatgptReader from '../chatgpt-readonly/reader.cjs';
import { provisionOAuth } from '../chatgpt-readonly/provision-oauth.js';
import { catalog as chatgptCatalog } from '../chatgpt-readonly/central-catalog.js';
import { minutesAutoGenerate } from './jobs/minutesAutoGenerate.js';
import { recoverPendingBroadcastJobs } from './services/broadcastService.js';
import { startDiscordReplyMonitor, checkDiscordReplyAlerts } from './services/discordReplyMonitor.js';

if (process.env.ROSTER_RELEASE_SHA256) {
  const { startRosterRelease } = await import('./services/rosterRelease.js');
  await startRosterRelease();
}

const migratingReports = process.env.TUTOR_PORTAL_MAINTENANCE === 'true';
if (process.env.TUTOR_PORTAL_BACKFILL === 'true' && process.env.TUTOR_PORTAL_SCHEMA_READY === 'true') {
  const { backfillCalendars } = await import('./services/portalCalendars.js');
  try {
    console.log('Portal calendars matched:',await backfillCalendars(query,process.env));
  } catch {
    console.error('Portal calendar backfill unavailable');
  }
}

const chatgptProvisionedOAuth = process.env.CHATGPT_PROVISION_OAUTH === 'true'
  ? await provisionOAuth({pool:getPool(),password:process.env.CHATGPT_OAUTH_RUNTIME_PASSWORD,connectionString:process.env.DATABASE_URL})
  : null;

startDiscordReplyMonitor();
cron.schedule('*/5 * * * *', () => {
  checkDiscordReplyAlerts().catch(error => console.error('[DiscordReplyMonitor] Check failed:'));
});

const app = new Hono();
const tutorPortal = portalURL();
app.route('/internal/tutor-portal', portalRoutes());
installVnetTalents(app,{db:query});
installRosterExport(app, { db: query });
// First delivery at 10:00 JST, then catch late reservations / missed runs until midnight.
cron.schedule('0 10-23 * * *', () => sendExtensionLessonReminders(), { timezone: 'Asia/Tokyo' });

// Dedicated route: never bypasses or reuses the business API session.
const readChatgpt = chatgptReader.createReader({ catalog: chatgptCatalog, pool: { connect: () => getPool().connect() } });
app.all('/integrations/chatgpt/v1/*', async c => {
  let input;
  try { const raw=c.req.query('request'); if(raw!==undefined){if(raw.length>8000)throw new Error();input=JSON.parse(raw)} }
  catch { return c.json({error:'Invalid query'},400); }
  const result=await readChatgpt({method:c.req.method,authorization:c.req.header('authorization'),
    path:c.req.path.slice('/integrations/chatgpt/v1'.length),input});
  if (result.status === 200 && c.req.path.endsWith('/catalog') && chatgptProvisionedOAuth) result.body.provisionedOAuth = chatgptProvisionedOAuth;
  c.header('Cache-Control','no-store');return c.json(result.body,result.status);
});

// Middleware
app.use('*', browserSecurityHeaders);
app.use('*', cors());
configureInternalApi(installApiAccess(app, { db: query }));
if (migratingReports) {
  app.use('/api/*',async (c,next)=>{
    const path=c.req.path;
    if (/^\/api\/lessons\/sync(?:-from-sheet|\/)/.test(path) ||
        /^\/api\/lesson-report-reminder(?:\/|$)/.test(path) ||
        (!['GET','HEAD'].includes(c.req.method) && /^\/api\/(?:lesson-reports|minutes)(?:\/|$)/.test(path))) {
      return c.json({success:false,error:'レッスン報告の切替中です。しばらくお待ちください。'},503);
    }
    return next();
  });
}

// Serve static files from public directory
// Use absolute path to avoid path issues
const publicPath = path.join(__dirname, '..', 'public');
console.log('Serving static files from:', publicPath);
app.use('/*', serveStatic({ root: publicPath }));

// Health check
app.get('/health', (c) => {
  return c.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes
app.route('/api/students', studentRoutes);
app.route('/api/tutors', tutorRoutes);
app.route('/api/lessons', lessonRoutes);
app.route('/api/reminders', reminderRoutes);
app.route('/api/email-reminders', emailReminderRoutes);
app.route('/api/external', externalRoutes);
app.route('/api/helper-requests', helperRequestRoutes);
app.route('/api/schedules', scheduleRoutes);
app.route('/api/auth', authRoutes);
app.route('/api/users', userRoutes);
app.route('/api/extensions', extensionRoutes);
app.route('/api/suspensions', suspensionRoutes);
app.route('/api/stats', statsRoutes);
app.route('/api/database', databaseRoutes);
app.route('/api/broadcast', broadcastRoutes);
app.route('/api/gas-broadcast', gasBroadcastRoutes);
app.route('/api/survey', surveyRoutes);
app.route('/api/roulette', rouletteRoutes);
app.route('/api/settings', settingsRoutes);
app.route('/api/lesson-completion', lessonCompletionRoutes);
app.route('/api/lesson-report-reminder', lessonReportReminderRoutes);
app.route('/api/vq-diagnosis', vqDiagnosisRoutes);
app.route('/api/lesson-reports', lessonReportRoutes);
app.route('/api/tutor-portal/corrections', correctionRoutes());
app.route('/api/roster-approvals', rosterApprovals);
app.route('/api/additional-lessons', additionalLessons);
app.route('/api/red-list', redListRoutes);
app.route('/api/handover', handoverRoutes);
app.route('/api/tutor-red-list', tutorRedListRoutes);
app.route('/api/daily-reports', dailyReportRoutes);
app.route('/api/minutes', minutesRoutes);
app.route('/api/lesson-contents', lessonContentsRoutes);
app.route('/api/funnel', funnelRoutes);
app.route('/api/extension-review', extensionReviewRoutes);

// Serve index.html for root
app.get('/', (c) => {
  return c.html(`
    <!DOCTYPE html>
    <html lang="ja">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>WannaV 中央管理システム</title>
        <script src="https://cdn.tailwindcss.com"></script>
        <link href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.4.0/css/all.min.css" rel="stylesheet">
    </head>
    <body class="bg-gray-50">
        <div id="app"></div>
        <script src="https://cdn.jsdelivr.net/npm/axios@1.6.0/dist/axios.min.js"></script>
        <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
        <script src="/authenticated-images.js?v=${Date.now()}"></script>
        <script src="/authenticated-broadcast-images.js?v=${Date.now()}"></script>
        ${tutorPortal ? '<meta name="tutor-portal-url" content="'+tutorPortal+'">' : ''}
        <script src="/app.js?v=${Date.now()}"></script>
        <script src="/user-activity.js?v=${Date.now()}"></script>
        <script src="/extension-review.js?v=${Date.now()}"></script>
        <script src="/roster-approvals.js?v=${Date.now()}"></script>
        <script src="/additional-lessons.js?v=${Date.now()}"></script>
        <script src="/navigation-events.js?v=${Date.now()}"></script>
        <script src="/today-events.js?v=${Date.now()}"></script>
        <script src="/extension-stats-events.js?v=${Date.now()}"></script>
        <script src="/funnel-events.js?v=${Date.now()}"></script>
        ${tutorPortal ? '<script src="/portal-corrections.js?v='+Date.now()+'"></script>' : ''}
        <script src="/lesson-report-events.js?v=${Date.now()}"></script>
        <script src="/student-search-events.js?v=${Date.now()}"></script>
        <script src="/student-filter-events.js?v=${Date.now()}"></script>
        <script src="/tutor-read-events.js?v=${Date.now()}"></script>
        <script src="/previous-targets-events.js?v=${Date.now()}"></script>
        <script src="/student-history-events.js?v=${Date.now()}"></script>
        <script src="/helper-status-events.js?v=${Date.now()}"></script>
        <script src="/schedule-read-events.js?v=${Date.now()}"></script>
        <script src="/minutes-read-events.js?v=${Date.now()}"></script>
        <script src="/lesson-report-prepare-events.js?v=${Date.now()}"></script>
        <script src="/helper-prepare-events.js?v=${Date.now()}"></script>
        <script src="/daily-history-events.js?v=${Date.now()}"></script>
        <script src="/handover-read-events.js?v=${Date.now()}"></script>
        <script src="/content-local-events.js?v=${Date.now()}"></script>
        <script src="/absence-prepare-events.js?v=${Date.now()}"></script>
        <script src="/daily-prepare-events.js?v=${Date.now()}"></script>
        <script src="/minutes-template-events.js?v=${Date.now()}"></script>
        <script src="/red-list-read-events.js?v=${Date.now()}"></script>
        <script src="/red-list-card-events.js?v=${Date.now()}"></script>
        <script src="/tutor-red-month-events.js?v=${Date.now()}"></script>
        <script src="/user-create-prepare-events.js?v=${Date.now()}"></script>
        <script src="/helper-selection-close-events.js?v=${Date.now()}"></script>
        <script src="/booking-prepare-events.js?v=${Date.now()}"></script>
        <script src="/red-list-prepare-events.js?v=${Date.now()}"></script>
        <script src="/discord-prepare-events.js?v=${Date.now()}"></script>
        <script src="/discord-mapping-events.js?v=${Date.now()}"></script>
        <script src="/broadcast-template-events.js?v=${Date.now()}"></script>
        <script src="/red-test-prepare-events.js?v=${Date.now()}"></script>
        <script src="/user-update-events.js?v=${Date.now()}"></script>
        <script src="/red-list-save-events.js?v=${Date.now()}"></script>
        <script src="/red-list-delete-events.js?v=${Date.now()}"></script>
        <script src="/broadcast-schedule-save-events.js?v=${Date.now()}"></script>
        <script src="/broadcast-schedule-action-events.js?v=${Date.now()}"></script>
        <script src="/broadcast-template-write-events.js?v=${Date.now()}"></script>
        <script src="/vq-image-events.js?v=${Date.now()}"></script>
        <script src="/vq-history-events.js?v=${Date.now()}"></script>
    </body>
    </html>
  `);
});

// Schedule students & tutors sync (runs every hour)
// Keeps homeroom_tutor and other student/tutor data up-to-date with Notion cache
console.log('Students & Tutors auto-sync: ENABLED (runs every hour)');
cron.schedule('0 * * * *', async () => {
  console.log('Running students & tutors auto-sync...');
  try {
    if (process.env.ROSTER_DIRECT_SYNC === 'true') {
      const { syncDirectRoster } = await import('./services/directRoster.js');
      console.log('Direct roster sync', await syncDirectRoster());
      return;
    }
    const [studentsRes, tutorsRes] = await Promise.all([
      internalFetch('/api/students/sync'),
      internalFetch('/api/tutors/sync')
    ]);
    const [studentsResult, tutorsResult] = await Promise.all([
      studentsRes.json(),
      tutorsRes.json()
    ]);
    console.log('Students sync response received');
    console.log('Tutors sync response received');
  } catch (error) {
    console.error('Error in students & tutors auto-sync:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

async function runTutorBookingNotifications(now = new Date()) {
  try {
    const summary = await sendTutorBookingNotifications({ now });
    if (summary) {
      const { sent, invalidSettings, noUnreserved, alreadyClaimed, unconfirmed } = summary;
      console.log('[Tutor Booking] Delivery summary', { sent, invalidSettings, noUnreserved, alreadyClaimed, unconfirmed });
    }
  } catch {
    console.error('[Tutor Booking] Job failed');
  }
}

// Schedule daily reminders (runs at 17:00 JST every day)
// With timezone: 'Asia/Tokyo', cron expression is interpreted in JST
// Can be disabled by setting DISCORD_REMINDERS_ENABLED=false
if (process.env.DISCORD_REMINDERS_ENABLED !== 'false' && process.env.BOOKING_DELIVERY_PAUSED !== 'true') {
  console.log('Discord automatic reminders: ENABLED (17:00 JST daily)');
  cron.schedule('0 17 * * *', async () => {
    console.log('Running daily reminder task at 17:00 JST...');
    try {
      await sendDailyReminders();
      console.log('Daily reminders sent successfully');
    } catch (error) {
      console.error('Error sending daily reminders:');
    }
  }, {
    timezone: 'Asia/Tokyo'
  });
  cron.schedule('0 17 5,10,20,25 * *', async () => {
    try {
      const summary = await sendMonthlyBookingNotifications();
      if (summary) {
        const { eligible, sent, skippedLink, skippedChannel, alreadyClaimed, unconfirmed } = summary;
        console.log('[Monthly Booking] Delivery summary', { eligible, sent, skippedLink, skippedChannel, alreadyClaimed, unconfirmed });
      }
    } catch {
      console.error('[Monthly Booking] Job failed');
    }
  }, { timezone: 'Asia/Tokyo' });
  cron.schedule('0 17 6,11,15,25,28-30 * *', () => runTutorBookingNotifications(), { timezone: 'Asia/Tokyo' });
  console.log('[Booking] Monthly and Tutor schedules active', {
    emailBatch: process.env.EMAIL_REMINDERS_ENABLED === 'true',
    handovers: process.env.BOOKING_HANDOVER_BY_MONTH === 'true'
  });
} else {
  console.log('Booking and daily reminders paused');
  if (process.env.DISCORD_REMINDERS_ENABLED !== 'false') {
    cron.schedule('0 17 15 * *', () => sendTutorBookingNotifications().catch(() =>
      console.error('[Tutor Booking] Calendar check failed')), { timezone: 'Asia/Tokyo' });

    // Cron has no year field. Match the full JST date again at execution, including after a restart.
    const approved = process.env.TUTOR_UNRESERVED_ON;
    if (approved && process.env.BOOKING_HANDOVER_BY_MONTH === 'true' &&
        /^\d{4}-(0[1-9]|1[0-2])-(06|11|25|28|29|30)$/.test(approved)) {
      const target = new Date(approved + 'T17:00:00+09:00');
      const [, month, day] = approved.split('-').map(Number);
      const jstDay = now => new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10);
      const monthEnd = new Date(Date.UTC(target.getUTCFullYear(), month, 0)).getUTCDate();
      if (target > new Date() && jstDay(target) === approved &&
          ([6, 11, 25, 30].includes(day) || (month === 2 && day === monthEnd))) {
        cron.schedule(`0 17 ${day} ${month} *`, () => {
          const now = new Date();
          if (jstDay(now) === approved) return runTutorBookingNotifications(now);
        }, { timezone: 'Asia/Tokyo' });
        console.log('[Tutor Booking] Unreserved only scheduled', approved, '17:00 JST');
      }
    }
  }
}

// Schedule helper request expiration check (runs every hour)
console.log('Helper request expiration check: ENABLED (runs every hour)');
cron.schedule('0 * * * *', async () => {
  console.log('Running helper request expiration check...');
  try {
    const response = await internalFetch('/api/helper-requests/check-expired', {
      method: 'POST'
    });
    const result = await response.json();
    console.log('Helper request expiration check completed:');
  } catch (error) {
    console.error('Error checking expired helper requests:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule daily statistics report (runs at 13:00 JST every day)
// With timezone: 'Asia/Tokyo', cron expression is interpreted in JST
if (process.env.DISCORD_STATS_REPORT_ENABLED !== 'false') {
  console.log('Discord daily statistics report: ENABLED (13:00 JST daily)');
  cron.schedule('0 13 * * *', async () => {
    console.log('Running daily statistics report at 13:00 JST...');
    try {
      await sendDailyStatsReport();
      console.log('Daily statistics report sent successfully');
    } catch (error) {
      console.error('Error sending daily statistics report:');
    }
  }, {
    timezone: 'Asia/Tokyo'
  });
} else {
  console.log('Discord daily statistics report: DISABLED (DISCORD_STATS_REPORT_ENABLED=false)');
}

// Schedule broadcast scheduler check (runs every 30 minutes)
console.log('Broadcast scheduler: ENABLED (checks every 30 minutes)');
cron.schedule('0,30 * * * *', async () => {
  try {
    await checkAndExecuteSchedules();
  } catch (error) {
    console.error('Error checking broadcast schedules:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule stamp rally achievement check (daily at 10:00 JST)
console.log('Stamp rally checker: ENABLED (daily at 10:00 JST)');
cron.schedule('0 10 * * *', async () => {
  console.log('Running stamp rally achievement check at 10:00 JST...');
  try {
    await checkStampRallyAchievements();
  } catch (error) {
    console.error('Error in stamp rally achievement check:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule lesson report reminder (daily at 17:00 JST)
// Checks yesterday's lessons and sends reminders for unreported lessons
if (process.env.TUTOR_PORTAL_MAINTENANCE !== 'true' && process.env.LESSON_REPORT_REMINDER_ENABLED !== 'false') {
  console.log('Lesson report reminder: ENABLED (17:00 JST daily)');
  cron.schedule('0 17 * * *', async () => {
    console.log('Running lesson report reminder at 17:00 JST...');
    try {
      await sendLessonReportReminder();
      console.log('Lesson report reminders sent successfully');
    } catch (error) {
      console.error('Error sending lesson report reminders:');
    }
  }, {
    timezone: 'Asia/Tokyo'
  });
} else {
  console.log('Lesson report reminder: DISABLED (LESSON_REPORT_REMINDER_ENABLED=false)');
}

// Schedule survey reminder notifications (runs every hour)
// Checks for lessons 12 hours ago and sends reminders to students who haven't responded to survey
console.log('Survey reminder notifications: ENABLED (checks every hour)');
cron.schedule('0 * * * *', async () => {
  console.log('Running survey reminder check...');
  try {
    await sendSurveyReminderNotifications();
    console.log('Survey reminder check completed');
  } catch (error) {
    console.error('Error in survey reminder notifications:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Keep matches even when the rolling booking sheet drops older events.
cron.schedule('*/15 * * * *', async () => {
  try {
    const { paid } = await syncAdditionalLessons();
    if (process.env.DISCORD_REMINDERS_ENABLED !== 'false') {
      const { sent, pending, unconfirmed } = await sendAdditionalLessonNotices(paid);
      if (sent || pending || unconfirmed) {
        console.log('[Additional Lessons] Delivery summary', { sent, pending, unconfirmed });
      }
    }
  } catch {
    console.error('[Additional Lessons] Sync failed');
  }
}, { timezone: 'Asia/Tokyo' });

// Schedule VQ diagnosis checker (runs every 5 minutes)
// Checks Google Sheets for new VQ diagnosis results and sends Discord notifications
console.log('VQ diagnosis checker: ENABLED (checks every 5 minutes)');
cron.schedule('*/5 * * * *', async () => {
  console.log('Running VQ diagnosis check...');
  try {
    const checkAndSendVQDiagnosis = (await import('./jobs/vqDiagnosisChecker.js')).default;
    await checkAndSendVQDiagnosis();
    console.log('VQ diagnosis check completed');
  } catch (error) {
    console.error('Error in VQ diagnosis check:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule red list daily update (runs every day at 0:00 JST)
// Recalculates all students' red list scores to reflect latest data
console.log('Red list daily update: ENABLED (0:00 JST daily)');
cron.schedule('0 0 * * *', async () => {
  console.log('Running daily red list update at 0:00 JST...');
  try {
    await dailyRedListUpdate();
    console.log('Daily red list update completed');
  } catch (error) {
    console.error('Error in daily red list update:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule red list monthly reset (runs on 1st of each month at 0:05 JST)
// Archives previous month's final scores and resets for new month
console.log('Red list monthly reset: ENABLED (1st of month at 0:05 JST)');
cron.schedule('5 0 1 * *', async () => {
  console.log('Running monthly red list reset at 0:05 JST...');
  try {
    await monthlyRedListReset();
    console.log('Monthly red list reset completed');
  } catch (error) {
    console.error('Error in monthly red list reset:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule weekly tutor snapshot (every Sunday at 23:59 JST)
console.log('Weekly tutor snapshot: ENABLED (Sunday 23:59 JST)');
cron.schedule('59 23 * * 0', async () => {
  console.log('[Tutor Weekly Snapshot] Running weekly snapshot at 23:59 JST on Sunday...');
  try {
    const result = await weeklyTutorSnapshot();
    console.log('[Tutor Weekly Snapshot] Completed:');
  } catch (error) {
    console.error('[Tutor Weekly Snapshot] Error:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule monthly tutor snapshot (last day of each month at 23:30 JST)
console.log('Monthly tutor snapshot: ENABLED (last day of month at 23:30 JST)');
cron.schedule('30 23 28-31 * *', async () => {
  // 末日判定: 翌日が1日 = 今日が末日
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (tomorrow.getDate() !== 1) return;
  console.log('[Tutor Monthly Snapshot] Running monthly snapshot at 23:30 JST...');
  try {
    const result = await monthlyTutorSnapshot();
    console.log('[Tutor Monthly Snapshot] Completed:');
  } catch (error) {
    console.error('[Tutor Monthly Snapshot] Error:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule monthly funnel snapshot (last day of each month at 23:45 JST)
console.log('Monthly funnel snapshot: ENABLED (last day of month at 23:45 JST)');
cron.schedule('45 23 28-31 * *', async () => {
  console.log('[Funnel Monthly Snapshot] Checking month-end export...');
  try {
    const result = await monthlyFunnelSnapshot();
    console.log('[Funnel Monthly Snapshot] Completed:');
  } catch (error) {
    console.error('[Funnel Monthly Snapshot] Error:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule daily report reminder (runs daily at 14:00 JST)
// Checks yesterday's daily reports and notifies unsubmitted tutors who had lessons
console.log('Daily report reminder: ENABLED (14:00 JST daily)');
cron.schedule('0 14 * * *', async () => {
  console.log('[DailyReportReminder] Running daily report reminder at 14:00 JST...');
  try {
    await sendDailyReportReminder();
    console.log('[DailyReportReminder] Completed successfully');
  } catch (error) {
    console.error('[DailyReportReminder] Error:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Independent from minutes generation: a slow proof check must not delay existing jobs.
if (process.env.TUTOR_PORTAL_MAINTENANCE !== 'true' && process.env.TUTOR_PORTAL_ENABLED !== 'true' && process.env.TUTOR_PORTAL_SCHEMA_READY !== 'true')
cron.schedule('10 * * * *', async () => {
  try { await autoLessonReport(); }
  catch { console.error('[AutoLessonReport] Hourly check failed'); }
}, { timezone: 'Asia/Tokyo' });

// Schedule minutes auto-generation (runs every hour)
// Generates minutes for today's/yesterday's lessons that don't have minutes yet
if (process.env.TUTOR_PORTAL_MAINTENANCE !== 'true')
cron.schedule('0 * * * *', async () => {
  console.log('[MinutesAutoGen] Running hourly minutes auto-generation...');
  try {
    await minutesAutoGenerate();
  } catch (error) {
    console.error('[MinutesAutoGen] Error:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule handover assignments reset (runs on 10th of each month at 0:10 JST)
// 毎月10日に引き継ぎ先Tutorを空欄にリセット
console.log('Handover monthly reset: ENABLED (10th of month at 00:10 JST)');
cron.schedule('10 0 10 * *', async () => {
  console.log('[Handover] Running monthly handover reset at 00:10 JST on the 10th...');
  try {
    const { query: dbQuery } = await import('./db/connection.js');
    const result = await dbQuery(`
      UPDATE handover_assignments
      SET handover_tutor_name = NULL,
          reset_at            = NOW(),
          updated_at          = NOW()
      WHERE handover_tutor_name IS NOT NULL
        AND handover_tutor_name <> ''
      RETURNING id
    `);
    console.log(`[Handover] Monthly reset completed: cleared ${result.rowCount} assignments`);
  } catch (error) {
    console.error('[Handover] Error in monthly handover reset:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Schedule tutor satisfaction export (runs on last day of each month at 23:00 JST)
// Exports current month's satisfaction data to dedicated spreadsheet
console.log('Tutor satisfaction export: ENABLED (last day of month at 23:00 JST)');
cron.schedule('0 23 28-31 * *', async () => {
  // Check if tomorrow is the 1st (meaning today is the last day of month)
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  
  if (tomorrow.getDate() === 1) {
    console.log('Running monthly tutor satisfaction export at 23:00 JST (last day of month)...');
    try {
      const result = await monthlyTutorSatisfactionExport();
      console.log('Monthly tutor satisfaction export completed:');
    } catch (error) {
      console.error('Error in monthly tutor satisfaction export:');
    }
  }
}, {
  timezone: 'Asia/Tokyo'
});

const port = process.env.PORT || 3000;

console.log(`Server is running on port ${port}`);
console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);

serve({
  fetch: app.fetch,
  port: Number(port),
});

initializeApprovals().catch(()=>console.error('[Roster approval] initialization failed'));

// Render再起動や一時的なプロセス競合で取り残された直近の pending 送信を回収する。
// 30秒以上経過したものは中断扱いになり、利用者が対象を確認してから再開する。
recoverPendingBroadcastJobs().catch(error => {
  console.error('[Broadcast] Initial pending-job recovery failed:');
});

cron.schedule('*/1 * * * *', async () => {
  try {
    await recoverPendingBroadcastJobs();
  } catch (error) {
    console.error('[Broadcast] Pending-job recovery failed:');
  }
}, {
  timezone: 'Asia/Tokyo'
});

// Capture assignments immediately before the month changes. No next-month backfill.
cron.schedule('59 23 * * *', async () => {
  try { await snapshotMonthlyActionPoints(); }
  catch { console.error('[Action Points] Monthly snapshot failed'); }
  try { await snapshotActionPointTutors(); }
  catch { console.error('[Action Points] Month-end tutor snapshot failed'); }
}, { timezone: 'Asia/Tokyo' });

// Capture the Tutor management figures in the final minute of each JST month.
cron.schedule('0,20,40 59 23 28-31 * *', async () => {
  try { await captureTutorMonthSnapshot(); }
  catch { console.error('[Tutor Monthly Snapshot] Month-end statistics save failed'); }
}, { timezone: 'Asia/Tokyo' });
