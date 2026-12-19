import axios from 'axios';
import { escapeMarkdown } from 'discord.js';
import { query } from '../db/connection.js';
import { validateDiscordWebhook } from '../security/webhookTest.js';
import { getBookingMonth, getBookingNotificationStudents, getDiscordMentionId } from '../services/bookingNotificationService.js';
import { getJstDateParts } from '../services/tutorSatisfactionService.js';

const SELECT_TUTORS = `
  SELECT u.id, u.discord_user_id, u.discord_webhook_url
  FROM users u
  WHERE BTRIM(u.discord_user_id) <> ''
    AND BTRIM(u.discord_webhook_url) <> ''
    AND COALESCE(u.job_title, '') <> '契約解除'
    AND EXISTS (SELECT 1 FROM tutors t WHERE LOWER(t.email) = LOWER(u.email))
`;

const CLAIM_DELIVERY = `
  INSERT INTO tutor_booking_notifications (scheduled_on, tutor_user_id)
  VALUES ($1::date, $2)
  ON CONFLICT (scheduled_on, tutor_user_id) DO NOTHING
  RETURNING 1
`;

const CONFIRM_DELIVERY = `
  UPDATE tutor_booking_notifications SET sent_at = NOW()
  WHERE scheduled_on = $1::date AND tutor_user_id = $2
`;

const CALENDAR_MESSAGE = `お疲れ様です！

毎月20日に生徒様へ予約リンクの自動送信を実行します！

それまでに来月のカレンダーの調整をしておいてください！`;

function getDeliveryPeriod(now) {
  const { year, month, day } = getJstDateParts(now);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const nextMonth = day === 25 || day === 30 || (month === 2 && day === daysInMonth);
  if (!nextMonth && ![6, 11, 15].includes(day)) return null;

  const scheduledOn = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const bookingMonth = day === 15 ? null : getBookingMonth(year, month, nextMonth ? 1 : 0);
  return { scheduledOn, bookingMonth, excludeHandovers: nextMonth };
}

function getTutorContacts(tutors) {
  const contacts = [];
  for (const tutor of tutors) {
    const mentionId = getDiscordMentionId(tutor.discord_user_id);
    if (!mentionId) continue;
    try {
      const webhookUrl = validateDiscordWebhook(tutor.discord_webhook_url.trim());
      contacts.push({ id: tutor.id, mentionId, webhookUrl });
    } catch {
      // Invalid configuration must not expose a webhook credential in logs.
    }
  }
  return contacts;
}

function getStudentsByTutor(students) {
  const byTutor = new Map();
  for (const student of students) {
    // The shared query only assigns a Tutor when exactly one account matches.
    const tutorId = student.booking_user_id;
    if (!tutorId) continue;

    const name = escapeMarkdown((student.name.trim() || student.student_id).replace(/\s+/gu, ' '));
    if (!byTutor.has(tutorId)) byTutor.set(tutorId, []);
    byTutor.get(tutorId).push(`・${name}（予約${student.reservation_count}回）`);
  }
  return byTutor;
}

function buildUnreservedMessages(mention, month, students) {
  const heading = `お疲れ様です！

以下の生徒様の${month}の予約回数が2回未満です！

確認をお願いします！`;
  const messages = [];
  const opening = `${mention}\n\n${heading}\n`;
  let content = opening;
  for (const student of students) {
    if (content.length + student.length + 1 > 2000) {
      messages.push(content);
      content = `${heading}\n`;
    }
    content += `\n${student}`;
  }
  messages.push(content);
  return messages;
}

export async function sendTutorBookingNotifications({
  now = new Date(),
  db = query,
  post = (...args) => axios.post(...args)
} = {}) {
  const period = getDeliveryPeriod(now);
  if (!period) return;

  const { rows: tutors } = await db(SELECT_TUTORS);
  const contacts = getTutorContacts(tutors);
  const summary = { sent: 0, invalidSettings: tutors.length - contacts.length, noUnreserved: 0, alreadyClaimed: 0, unconfirmed: 0 };
  if (!contacts.length) return summary;

  const studentsByTutor = period.bookingMonth
    ? getStudentsByTutor(await getBookingNotificationStudents(db, period.bookingMonth, {
        excludeHandovers: period.excludeHandovers
      }))
    : null;

  for (const tutor of contacts) {
    const students = studentsByTutor?.get(tutor.id);
    if (studentsByTutor && !students?.length) {
      summary.noUnreserved++;
      continue;
    }

    const mention = `<@${tutor.mentionId}>`;
    const messages = period.bookingMonth
      ? buildUnreservedMessages(mention, period.bookingMonth.label, students)
      : [`${mention}\n\n${CALENDAR_MESSAGE}`];
    const key = [period.scheduledOn, tutor.id];
    const claim = await db(CLAIM_DELIVERY, key);
    if (!claim.rows.length) {
      summary.alreadyClaimed++;
      continue;
    }

    // Keep the claim if any request could have reached Discord before failing.
    try {
      for (const [index, content] of messages.entries()) {
        const response = await post(tutor.webhookUrl, {
          content,
          allowed_mentions: { parse: [], users: index === 0 ? [tutor.mentionId] : [] }
        }, { params: { wait: true }, maxRedirects: 0, timeout: 15000, proxy: false });
        if (!response.data?.id) throw new Error('Discord delivery could not be confirmed');
      }
      await db(CONFIRM_DELIVERY, key);
      summary.sent++;
    } catch {
      summary.unconfirmed++;
    }
  }
  return summary;
}
