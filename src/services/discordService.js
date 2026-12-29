import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { getChatUrls } from './bookingNotificationService.js';
import { fetchLessonsForTomorrow } from './sheetsService.js';
import { buildLessonReminderBody } from './lessonReminderContent.js';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

let isClientReady = false;
export const isDiscordReady = () => client.isReady();

// Initialize Discord client
client.once('ready', () => {
  console.log("[Discord] Client ready");
  isClientReady = true;
});

client.login(process.env.DISCORD_BOT_TOKEN).catch(err => {
  console.error("[Discord] Client login failed");
});

/**
 * Google DriveのURLを画像表示可能なURLに変換
 * @param {string} url - Google DriveのURL
 * @returns {string} - 変換後のURL
 */
function convertGoogleDriveUrl(url) {
  if (!url) return null;
  
  // https://drive.google.com/file/d/{fileId}/view?usp=drive_link
  // → https://drive.google.com/uc?export=view&id={fileId}
  const match = url.match(/\/file\/d\/([^\/]+)/);
  if (match && match[1]) {
    const convertedUrl = `https://drive.google.com/uc?export=view&id=${match[1]}`;
    console.log("[Discord] Image URL converted");
    return convertedUrl;
  }
  
  // すでに正しい形式の場合、またはGoogle Drive URLでない場合はそのまま返す
  return url;
}

/**
 * Fetch student Discord info from Google Sheets
 * This is a placeholder - you'll need to implement actual Google Sheets API
 */
export async function getStudentDiscordInfo(studentId) {
  try {
    // Import sheets service
    const { getSheets } = await import('./sheetsService.js');
    const sheets = getSheets();
    
    const spreadsheetId = '1iqrAhNjW8jTvobkur5N_9r9uUWFHCKqrhxM72X5z-iM';
    const sheetName = '❶RAW_生徒様情報';
    
    // Fetch data from Google Sheets (B, G, M columns)
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: spreadsheetId,
      range: `${sheetName}!B2:M`, // B列（学籍番号）からM列（チャットURL）まで
    });

    const rows = response.data.values || [];
    console.log("[Discord] Student contacts inspected", rows.length);

    // Find student by ID (B列 = index 0)
    const studentRow = rows.find(row => row[0] === studentId);
    
    if (!studentRow) {
      console.warn("[Discord] Student contact missing");
      return {
        studentId: studentId,
        chatUrl: null,
        discordId: null
      };
    }

    // Extract data
    // B列 = index 0 (学籍番号)
    // G列 = index 5 (Discord ID)
    // M列 = index 11 (チャットURL)
    const discordId = studentRow[5] ? studentRow[5].trim() : null;
    const chatUrl = studentRow[11] ? studentRow[11].trim() : null;

    console.log("[Discord] Contact lookup completed");

    return {
      studentId: studentId,
      chatUrl: chatUrl,
      discordId: discordId
    };
  } catch (error) {
    console.error("[Discord] Student contact lookup failed");
    // Return empty data on error
    return {
      studentId: studentId,
      chatUrl: null,
      discordId: null
    };
  }
}

/**
 * Send reminder message to Discord channel
 */
export async function sendReminder(studentId, lessonInfo, contact) {
  if (!isClientReady) {
    throw new Error('Discord client is not ready');
  }

  try {
    // Get student Discord info
    const studentInfo = contact ?? await getStudentDiscordInfo(studentId);
    
    if (!studentInfo.chatUrl) {
      console.warn("[Discord] Reminder skipped: no contact");
      return;
    }

    // Extract channel ID from Discord URL
    // Discord URLs format: https://discord.com/channels/SERVER_ID/CHANNEL_ID
    const channelIdMatch = studentInfo.chatUrl.match(/channels\/\d+\/(\d+)/);
    if (!channelIdMatch) {
      console.warn("[Discord] Reminder skipped: invalid channel");
      return;
    }

    const channelId = channelIdMatch[1];
    const channel = await client.channels.fetch(channelId);

    if (!channel || !channel.isTextBased()) {
      console.warn("[Discord] Reminder skipped: unavailable channel");
      return;
    }

    // Get student name from database
    const { query } = await import('../db/connection.js');
    const studentResult = await query(
      'SELECT name FROM students WHERE student_id = $1',
      [studentId]
    );
    const studentName = studentResult.rows.length > 0 ? studentResult.rows[0].name : studentId;

    const message = buildLessonReminderBody(studentName, lessonInfo, {
      discord: true, discordId: studentInfo.discordId
    });

    // Send message
    await channel.send(message);
    console.log("[Discord] Reminder sent");
    
    return true;
  } catch (error) {
    console.error("[Discord] Reminder delivery failed");
    throw new Error('Discord operation failed');
  }
}

/**
 * Send daily reminders for all tomorrow's lessons
 */
export async function sendDailyReminders() {
  try {
    console.log("[Discord] Daily reminders started");
    const lessons = await fetchLessonsForTomorrow();
    
    console.log("[Discord] Lessons selected", lessons.length);
    if (!lessons.length) return [];
    const { fetchStudentBroadcastInfo } = await import('./sheetsService.js');
    const chats = getChatUrls(await fetchStudentBroadcastInfo());
    
    const results = [];
    for (const lesson of lessons) {
      try {
        const chat = chats.get(lesson.student_id);
        const sent = chat && await sendReminder(lesson.student_id, lesson, {
          chatUrl: chat.chatUrl, discordId: chat.mentionId
        });
        results.push({ success: sent === true, studentId: lesson.student_id });
      } catch (error) {
        console.error("[Discord] Individual reminder failed");
        results.push({ success: false, studentId: lesson.student_id, error: "Discord operation failed" });
      }
    }
    
    const successCount = results.filter(r => r.success).length;
    console.log("[Discord] Daily reminders finished", { total: lessons.length, sent: successCount });
    
    return results;
  } catch (error) {
    console.error("[Discord] Daily reminder lookup failed");
    throw new Error('Discord operation failed');
  }
}

/**
 * Manual trigger for testing reminders
 */
export async function testReminder(studentId) {
  // For testing, just send a test message
  const testLesson = {
    student_id: studentId,
    lesson_date: new Date(Date.now() + 24 * 60 * 60 * 1000), // Tomorrow
    tutor_name: 'テスト講師',
    meet_link: 'https://meet.google.com/test-link'
  };
  
  return await sendReminder(studentId, testLesson);
}

export { client };

/**
 * Send absence request notification to leader's Discord webhook
 * @param {string} leaderWebhookUrl - Leader's Discord webhook URL
 * @param {string} discordUserId - Leader's Discord user ID (optional)
 * @param {object} absenceData - Absence request data
 */
export async function notifyAbsenceRequest(leaderWebhookUrl, discordUserId, absenceData, scheduleUrl = null) {
  if (!leaderWebhookUrl) {
    console.log("[Discord] Absence webhook skipped");
    return { success: false, reason: 'No webhook URL' };
  }

  try {
    const axios = (await import('axios')).default;
    
    const {
      tutor_name,
      absence_type,
      reason,
      schedule_title,
      schedule_date,
      schedule_time,
      matched_keyword
    } = absenceData;

    // Build mention content
    let content = '';
    if (discordUserId) {
      content = `<@${discordUserId}>`; // Discord user mention
    }

    // Prepare fields
    const fields = [
      {
        name: 'スケジュール',
        value: schedule_title || '（タイトルなし）',
        inline: false
      },
      {
        name: '日時',
        value: `${schedule_date} ${schedule_time}`,
        inline: true
      },
      {
        name: 'キーワード',
        value: matched_keyword || '-',
        inline: true
      },
      {
        name: '申請者',
        value: tutor_name,
        inline: true
      },
      {
        name: '種別',
        value: absence_type === 'cancel' ? 'キャンセル' : 'リスケ',
        inline: true
      },
      {
        name: '理由',
        value: reason || '（理由なし）',
        inline: false
      }
    ];

    // Add schedule URL if provided
    if (scheduleUrl) {
      fields.push({
        name: 'Tutorスケジュール',
        value: `[申請を確認する](${scheduleUrl})`,
        inline: false
      });
    }

    // Create Discord embed message (simplified with fewer emojis)
    const embed = {
      title: '不参加申請通知',
      description: `${tutor_name} さんから不参加申請がありました`,
      color: absence_type === 'cancel' ? 0xFF0000 : 0xFFA500, // Red for cancel, Orange for reschedule
      fields,
      timestamp: new Date().toISOString(),
      footer: {
        text: 'WannaV スケジュール管理システム'
      }
    };

    // Send webhook
    const payload = {
      embeds: [embed]
    };
    
    // Add content (mention) if Discord user ID is provided
    if (content) {
      payload.content = content;
    }
    
    await axios.post(leaderWebhookUrl, payload);

    console.log("[Discord] Absence request sent");
    return { success: true };
    
  } catch (error) {
    console.error("[Discord] Absence request failed");
    return { success: false, error: "Discord operation failed" };
  }
}

/**
 * Send approval notification to tutor via Discord webhook
 * @param {string} tutorWebhookUrl - Tutor's Discord webhook URL
 * @param {string} discordUserId - Tutor's Discord user ID (for mention)
 * @param {Object} approvalData - Approval data
 * @returns {Promise<Object>} Result object
 */
export async function notifyAbsenceApproval(tutorWebhookUrl, discordUserId, approvalData) {
  if (!tutorWebhookUrl) {
    console.log("[Discord] Approval webhook skipped");
    return { success: false, reason: 'No webhook URL' };
  }

  try {
    const axios = (await import('axios')).default;
    
    const {
      tutor_name,
      absence_type,
      schedule_title,
      schedule_date,
      schedule_time,
      matched_keyword,
      leader_name
    } = approvalData;

    // Build mention content
    let content = '';
    if (discordUserId) {
      content = `<@${discordUserId}>`; // Discord user mention
    }

    // Create Discord embed message
    const embed = {
      title: '✅ 不参加申請が受理されました',
      description: `${tutor_name} さんの不参加申請が受理されました`,
      color: 0x00FF00, // Green for approval
      fields: [
        {
          name: 'スケジュール',
          value: schedule_title || '（タイトルなし）',
          inline: false
        },
        {
          name: '日時',
          value: `${schedule_date} ${schedule_time}`,
          inline: true
        },
        {
          name: 'キーワード',
          value: matched_keyword || '-',
          inline: true
        },
        {
          name: '種別',
          value: absence_type === 'cancel' ? 'キャンセル' : 'リスケ',
          inline: true
        },
        {
          name: '受理者',
          value: leader_name || 'リーダー',
          inline: true
        }
      ],
      timestamp: new Date().toISOString(),
      footer: {
        text: 'WannaV スケジュール管理システム'
      }
    };

    // Send webhook
    const payload = {
      embeds: [embed]
    };
    
    // Add content (mention) if Discord user ID is provided
    if (content) {
      payload.content = content;
    }
    
    await axios.post(tutorWebhookUrl, payload);

    console.log("[Discord] Absence approval sent");
    return { success: true };
    
  } catch (error) {
    console.error("[Discord] Absence approval failed");
    return { success: false, error: "Discord operation failed" };
  }
}

/**
 * Send test webhook notification to Discord
 * @param {string} webhookUrl - Discord webhook URL
 * @param {string} discordUserId - Discord user ID for mention (optional)
 * @param {string} message - Test message (optional)
 * @returns {Promise<Object>} Result object
 */
export async function sendTestWebhook(webhookUrl, discordUserId = null, message = null) {
  if (!webhookUrl) {
    console.log("[Discord] Test webhook skipped");
    return { success: false, reason: 'No webhook URL' };
  }

  try {
    const axios = (await import('axios')).default;
    
    // Build mention content
    let content = '';
    if (discordUserId) {
      content = `<@${discordUserId}>`;
    }

    // Create test embed message
    const embed = {
      title: '🧪 テスト通知',
      description: message || 'これはテスト送信です。システムが正常に動作しています。',
      color: 0x00FF00, // Green
      fields: [
        {
          name: 'テストタイプ',
          value: 'Webhook通知テスト',
          inline: true
        },
        {
          name: '送信時刻',
          value: new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }),
          inline: true
        }
      ],
      timestamp: new Date().toISOString(),
      footer: {
        text: 'WannaV スケジュール管理システム - テストモード'
      }
    };

    // Send webhook
    const payload = {
      embeds: [embed]
    };
    
    // Add content (mention) if Discord user ID is provided
    if (content) {
      payload.content = content;
    }
    
    await axios.post(webhookUrl, payload);

    console.log("[Discord] Test webhook sent");
    return { success: true };
    
  } catch (error) {
    console.error("[Discord] Test webhook failed");
    return { success: false, error: "Discord operation failed" };
  }
}

/**
 * Send stamp rally achievement notification to student's Discord channel
 * @param {string} channelUrl - Student's Discord channel URL
 * @param {string} studentName - Student name
 * @param {string} rouletteUrl - Roulette URL
 * @returns {Promise<Object>} Result object with message ID
 */
export async function sendStampRallyNotification(channelUrl, studentName, rouletteUrl) {
  if (!isClientReady) {
    throw new Error('Discord client is not ready');
  }

  if (!channelUrl) {
    console.log("[Discord] Stamp notification skipped");
    return { success: false, reason: 'No channel URL' };
  }

  try {
    // Extract channel ID from Discord URL
    // Discord URLs format: https://discord.com/channels/SERVER_ID/CHANNEL_ID
    const channelIdMatch = channelUrl.match(/channels\/\d+\/(\d+)/);
    if (!channelIdMatch) {
      console.warn("[Discord] Stamp notification skipped: invalid channel");
      return { success: false, error: 'Invalid Discord URL format' };
    }

    const channelId = channelIdMatch[1];
    const channel = await client.channels.fetch(channelId);

    if (!channel || !channel.isTextBased()) {
      console.warn("[Discord] Stamp notification skipped: unavailable channel");
      return { success: false, error: 'Channel not found or invalid' };
    }

    // メッセージ作成
    const message = `お疲れ様です！

🎉 **おめでとうございます！** 🎉

**見事アンケートスタンプラリーを達成しました！！**

**📊 対象者:** ${studentName} 様

日頃からアンケートにご協力いただき、誠にありがとうございます。
この度、**アンケートスタンプラリーの条件を達成**されましたので、特典をご用意いたしました！

**🎰 ルーレットに挑戦！**
下記のURLをクリックしてルーレットを回してください

${rouletteUrl}

**🎁 特典内容**
**弊社事務所マネージャーによる**1時間コンサル権
※ 当選された方には、別途ご連絡させていただきます。

今後ともWannaVをよろしくお願いいたします 🙏`;

    // メッセージを送信
    const sentMessage = await channel.send(message);
    
    console.log("[Discord] Stamp notification sent");
    return { 
      success: true, 
      id: sentMessage.id, 
      channelId: channelId 
    };
    
  } catch (error) {
    console.error("[Discord] Stamp notification failed");
    return { success: false, error: "Discord operation failed" };
  }
}

/**
 * Send VQ diagnosis notification to student's Discord channel
 * @param {string} channelUrl - Student's Discord channel URL
 * @param {Object} messageData - Message data with content
 * @param {Object} attachments - Chart and image attachments
 * @returns {Promise<Object>} Result object with message ID
 */
export async function sendDiscordVQDiagnosis(channelUrl, messageData, attachments) {
  if (!isClientReady) {
    throw new Error('Discord client is not ready');
  }

  if (!channelUrl) {
    console.log("[Discord] VQ notification skipped");
    return { success: false, reason: 'No channel URL' };
  }

  try {
    // Extract channel ID from Discord URL
    // Discord URLs format: https://discord.com/channels/SERVER_ID/CHANNEL_ID
    const channelIdMatch = channelUrl.match(/channels\/\d+\/(\d+)/);
    if (!channelIdMatch) {
      console.warn("[Discord] VQ notification skipped: invalid channel");
      return { success: false, error: 'Invalid Discord URL format' };
    }

    const channelId = channelIdMatch[1];
    const channel = await client.channels.fetch(channelId);

    if (!channel || !channel.isTextBased()) {
      console.warn("[Discord] VQ notification skipped: unavailable channel");
      return { success: false, error: 'Channel not found or invalid' };
    }

    const { radarChart, trendChart, typeImage } = attachments;
    const { AttachmentBuilder, EmbedBuilder } = await import('discord.js');
    
    // メインメッセージコンテンツ（マークダウン形式）
    const content = messageData.content;
    
    // 添付ファイルとEmbedsを準備
    const embeds = [];
    const files = [];
    
    // レーダーチャート画像
    if (radarChart) {
      const radarAttachment = new AttachmentBuilder(radarChart, { name: 'radar-chart.png' });
      files.push(radarAttachment);
      
      const radarEmbed = new EmbedBuilder()
        .setColor(0x9333EA)
        .setImage('attachment://radar-chart.png');
      
      embeds.push(radarEmbed);
    }
    
    // 推移グラフembed
    if (trendChart) {
      const trendAttachment = new AttachmentBuilder(trendChart, { name: 'trend-chart.png' });
      files.push(trendAttachment);
      
      const trendEmbed = new EmbedBuilder()
        .setTitle('📈 正解率の推移')
        .setColor(0x3B82F6)
        .setImage('attachment://trend-chart.png');
      
      embeds.push(trendEmbed);
    }
    
    // 診断タイプ別画像embed
    if (typeImage) {
      // Google DriveのURLを変換
      const convertedImageUrl = convertGoogleDriveUrl(typeImage);
      
      const typeEmbed = new EmbedBuilder()
        .setTitle('🎯 タイプイメージ')
        .setColor(0x9333EA)
        .setImage(convertedImageUrl);
      
      embeds.push(typeEmbed);
    }
    
    // メッセージを送信
    const sentMessage = await channel.send({
      content,
      embeds,
      files
    });
    
    console.log("[Discord] VQ notification sent");
    return { 
      success: true, 
      id: sentMessage.id, 
      channelId: channelId 
    };
    
  } catch (error) {
    console.error("[Discord] VQ notification failed");
    return { success: false, error: "Discord operation failed" };
  }
}

/**
 * Send a simple text message to Discord channel
 * @param {string} channelUrl - Discord channel URL
 * @param {string} message - Message text
 * @returns {Promise<Object>} Result object with message ID
 */
export async function sendDiscordMessage(channelUrl, message) {
  if (!isClientReady) {
    throw new Error('Discord client is not ready');
  }

  if (!channelUrl) {
    console.log("[Discord] Message skipped");
    return { success: false, reason: 'No channel URL' };
  }

  try {
    // Extract channel ID from Discord URL
    // Discord URLs format: https://discord.com/channels/SERVER_ID/CHANNEL_ID
    const channelIdMatch = channelUrl.match(/channels\/\d+\/(\d+)/);
    if (!channelIdMatch) {
      console.warn("[Discord] Message skipped: invalid channel");
      return { success: false, error: 'Invalid Discord URL format' };
    }

    const channelId = channelIdMatch[1];
    const channel = await client.channels.fetch(channelId);

    if (!channel || !channel.isTextBased()) {
      console.warn("[Discord] Message skipped: unavailable channel");
      return { success: false, error: 'Channel not found or invalid' };
    }

    // メッセージを送信（画像添付あり / なし）
    let sentMessage;
    if (message && typeof message === 'object' && message.files) {
      // 画像添付あり: { content: string, files: [AttachmentBuilder] }
      sentMessage = await channel.send(message);
    } else {
      sentMessage = await channel.send(message);
    }
    
    console.log("[Discord] Message sent");
    return { 
      success: true, 
      id: sentMessage.id, 
      channelId: channelId 
    };
    
  } catch (error) {
    console.error("[Discord] Message failed");
    return { success: false, error: "Discord operation failed" };
  }
}
