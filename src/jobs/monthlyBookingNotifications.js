import { query } from '../db/connection.js';
import { sendDiscordMessage } from '../services/discordService.js';
import { resolveTutorBookingLink } from '../services/funnelDiscordService.js';
import { fetchStudentBroadcastInfo } from '../services/sheetsService.js';
import { getJstDateParts } from '../services/tutorSatisfactionService.js';

const SELECT_RECIPIENTS = `
  WITH reservation_counts AS (
    SELECT student_id, COUNT(*)::int AS reservation_count
    FROM lessons
    WHERE lesson_date >= $1::date AND lesson_date < $2::date
    GROUP BY student_id
  )
  SELECT s.student_id, s.contract_plan, s.homeroom_tutor,
         booking_user.booking_user_id, booking_user.funnel_regular_booking_url,
         booking_user.funnel_pro_booking_url,
         COALESCE(reservations.reservation_count, 0) AS reservation_count
  FROM students s
  LEFT JOIN reservation_counts reservations ON reservations.student_id = s.student_id
  LEFT JOIN LATERAL (
    SELECT CASE WHEN COUNT(*) = 1 THEN MIN(u.id) END AS booking_user_id,
           MIN(u.funnel_regular_booking_url) AS funnel_regular_booking_url,
           MIN(u.funnel_pro_booking_url) AS funnel_pro_booking_url
    FROM users u
    WHERE EXISTS (
      SELECT 1 FROM tutors t
      WHERE t.notion_name = s.homeroom_tutor AND LOWER(t.email) = LOWER(u.email)
    )
  ) booking_user ON TRUE
  WHERE s.status = 'アクティブ'
    AND BTRIM(s.contract_plan, ' 　' || CHR(9) || CHR(10) || CHR(13))
        NOT IN ('', '永久会員', 'エントリープラン')
    AND ($1::date IS NULL OR COALESCE(reservations.reservation_count, 0) < 2)
`;

const CLAIM_DELIVERY = `
  INSERT INTO monthly_booking_notifications (scheduled_on, student_id, target_month)
  VALUES ($1::date, $2, $3::date)
  ON CONFLICT (scheduled_on, student_id) DO NOTHING
  RETURNING 1
`;

const CONFIRM_DELIVERY = `
  UPDATE monthly_booking_notifications
  SET sent_at = NOW(), discord_message_id = $3
  WHERE scheduled_on = $1::date AND student_id = $2
`;

const DISCORD_CHAT_URL = /^https:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\/\d+\/(\d+)(?:\/\d+)?\/?(?:[?#].*)?$/i;

function getDeliveryPeriod(now) {
  const { year, month, day } = getJstDateParts(now);
  if (![5, 10, 20, 25].includes(day)) return null;

  const scheduledOn = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const monthOffset = day === 20 || day === 25 ? 1 : 0;
  const target = new Date(Date.UTC(year, month - 1 + monthOffset, 1));
  const following = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 1));
  return { day, scheduledOn, target, following };
}

function buildBookingMessage({ day, target, following }, url, reservationCount) {
  const monthLabel = `${target.getUTCMonth() + 1}月`;
  if (day === 20) {
    return `お世話になっております。

${monthLabel}分のレッスンについて、以下の予約フォームから**2回分のご予約**をお願いいたします。

**▼レッスン予約フォーム**
URL：${url}

**【ご予約の間隔について】**
レッスンの間隔が空きすぎないよう、**2週間に1回程度のペース**でご予約いただくことをおすすめしております。

**【ご予約後のお願い】**
ご予約が完了しましたら、担任の先生へチャットでお知らせください。
また、誤った日時で予約してしまった場合は、必ず担任の先生へチャットでお知らせください。

**【レッスン当日の参加方法】**
ご予約が完了すると、Google Meetの参加URLがメールで届きます。
当日は、そちらのURLからレッスンにご参加ください。

メールが見当たらない場合は、迷惑メールフォルダもご確認ください。

※こちらのメッセージは自動送信になっておりますので、行き違いですでにご予約済みの生徒様にもお送りしている可能性がございます。

どうぞよろしくお願いいたします。`;
  }

  const lessonMonth = day === 25 ? monthLabel : '今月';
  const carryoverMonth = day === 25 ? `${following.getUTCMonth() + 1}月` : '翌月';
  const alreadyBookedOnce = reservationCount === 1;
  const introduction = alreadyBookedOnce
    ? `${monthLabel}分のレッスンは、1回分のご予約を確認しております。`
    : `${monthLabel}分のレッスンのご予約がまだ確認できていないため、再度ご案内いたします。`;
  const bookingRequest = alreadyBookedOnce ? '残り1回分のご予約' : '2回分のご予約';

  return `お世話になっております。

${introduction}

担任の先生の予約枠には限りがございます。
ご予約が遅くなると予約枠が埋まり、**ご希望の日程での受講や、${lessonMonth}中のレッスン実施が難しくなる場合がございます。**

また、**${lessonMonth}中に受講できなかったレッスンは、${carryoverMonth}へ繰り越すことができません。**

${lessonMonth}分のレッスンを受講いただけるよう、以下の予約フォームから、**お早めに${bookingRequest}**をお願いいたします。

**▼レッスン予約フォーム**
URL：${url}

ご予約が完了しましたら、担任の先生へチャットでお知らせください。
ご予約についてお困りのことがございましたら、担任の先生までご連絡ください。

※すでにご予約・担任の先生へのご連絡がお済みの場合は、行き違いのご案内となりますことをご了承ください。

どうぞよろしくお願いいたします。`;
}

function isBookingUrl(url) {
  if (!/^https:\/\/[^\s<>]+$/i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function getChatUrls(contacts) {
  const chats = new Map();
  for (const { studentId, chatUrl } of contacts) {
    const channelId = chatUrl?.match(DISCORD_CHAT_URL)?.[1];
    if (!channelId) continue;
    if (!chats.has(studentId)) {
      chats.set(studentId, { channelId, chatUrl });
    } else if (chats.get(studentId)?.channelId !== channelId) {
      chats.set(studentId, null);
    }
  }
  return chats;
}

export async function sendMonthlyBookingNotifications({
  now = new Date(),
  db = query,
  fetchContacts = fetchStudentBroadcastInfo,
  send = sendDiscordMessage
} = {}) {
  const period = getDeliveryPeriod(now);
  if (!period) return;

  const targetMonth = period.target.toISOString().slice(0, 10);
  const bounds = period.day === 20 ? [null, null] : [
    targetMonth,
    period.following.toISOString().slice(0, 10)
  ];
  const { rows: recipients } = await db(SELECT_RECIPIENTS, bounds);
  const summary = { eligible: recipients.length, sent: 0, skippedLink: 0, skippedChannel: 0, alreadyClaimed: 0, unconfirmed: 0 };
  if (!recipients.length) return summary;

  const chats = getChatUrls(await fetchContacts());
  for (const student of recipients) {
    const bookingLink = resolveTutorBookingLink(student);
    const content = buildBookingMessage(period, bookingLink.url, student.reservation_count);
    if (!isBookingUrl(bookingLink.url) || content.length > 2000) {
      summary.skippedLink++;
      continue;
    }

    const chatUrl = chats.get(student.student_id)?.chatUrl;
    if (!chatUrl) {
      summary.skippedChannel++;
      continue;
    }

    const key = [period.scheduledOn, student.student_id];
    const claim = await db(CLAIM_DELIVERY, [...key, targetMonth]);
    if (!claim.rows.length) {
      summary.alreadyClaimed++;
      continue;
    }

    // Leave the claim in place if Discord may have accepted the message before an error.
    try {
      const delivered = await send(chatUrl, { content, allowedMentions: { parse: [] } });
      if (delivered?.success !== true || !delivered.id) {
        summary.unconfirmed++;
        continue;
      }
      await db(CONFIRM_DELIVERY, [...key, delivered.id]);
      summary.sent++;
    } catch {
      summary.unconfirmed++;
    }
  }
  return summary;
}
