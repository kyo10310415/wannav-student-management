/**
 * Google Drive / Docs API サービス
 *
 * - 親フォルダ（LESSON_DRIVE_FOLDER_ID）の中から学籍番号フォルダを探す
 * - 子フォルダ内の Gemini メモファイルを日付でマッチング
 * - ファイル内の「文字起こし」タブのテキストを取得
 *
 * ファイル名例: WannaVレッスン予約 (○○) - 2026/07/01 20:43 JST - Gemini によるメモ
 */

import { google } from 'googleapis';

// ─── 認証クライアントの初期化（sheetsService.js と同じパターン） ───
function getAuthClient() {
  if (!process.env.GOOGLE_CREDENTIALS_JSON) {
    throw new Error('GOOGLE_CREDENTIALS_JSON not found in environment variables');
  }
  const credString = process.env.GOOGLE_CREDENTIALS_JSON.trim();
  let credentials;
  try {
    if (credString.startsWith('{') || credString.startsWith('[')) {
      credentials = JSON.parse(credString);
    } else {
      credentials = JSON.parse(Buffer.from(credString, 'base64').toString('utf-8'));
    }
  } catch (e) {
    throw new Error("Failed to parse GOOGLE_CREDENTIALS_JSON");
  }

  try {
  return new google.auth.GoogleAuth({
      credentials,
      scopes: [
        'https://www.googleapis.com/auth/drive.readonly',
        'https://www.googleapis.com/auth/documents.readonly',
      ],
    });
  } catch (error) {
    throw new Error('Google authentication initialization failed');
  }
}

/** URL指定の審査用読み取り。既存議事録のタブ選択・フォールバックは変更しない。 */
export async function fetchReviewTranscript(documentId, docsClient) {
  try {
    const docs = docsClient || google.docs({ version: 'v1', auth: getAuthClient() });
    const { data } = await docs.documents.get({ documentId, includeTabsContent: true });
    const tabs = flattenTabs(data.tabs || []);
    const preferred = [...new Set(tabs.filter(tab => (tab.tabProperties?.title || '').includes('文字起こし')).flatMap(tab => flattenTabs([tab])))];
    const selected = preferred.length ? preferred : tabs;
    function read(content) {
      return (content || []).map(element => {
        if (element.paragraph) return (element.paragraph.elements || []).map(e => e.textRun?.content || '').join('');
        if (element.table) return (element.table.tableRows || []).map(row => (row.tableCells || []).map(cell => read(cell.content)).join('')).join('');
        if (element.tableOfContents) return read(element.tableOfContents.content);
        return '';
      }).join('');
    }
    const text = selected.length ? selected.map(tab => read(tab.documentTab?.body?.content)).filter(Boolean).join('\n') : read(data.body?.content);
    if (!text.trim()) throw new Error('EmptyTranscript');
    return { text, tabs: selected.map(tab => tab.tabProperties?.title || ''), documentId };
  } catch (error) {
    const status = Number(error?.response?.status || error?.code);
    const message = status === 403 || status === 404 ? 'Googleドキュメントの共有権限・IDを確認してください' : 'Googleドキュメントを取得できません';
    throw Object.assign(new Error(message), { safe: true, status: 502 });
  }
}

/**
 * 日付文字列をファイル名から抽出する
 * "WannaVレッスン予約 (○○) - 2026/07/01 20:43 JST - Gemini によるメモ"
 *  → "2026/07/01" → Date オブジェクト（JSTとして扱う）
 */
function extractDateFromFileName(fileName) {
  // YYYY/MM/DD or YYYY-MM-DD
  const m = fileName.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (!m) return null;
  const [, y, mo, d] = m;
  return new Date(`${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T00:00:00+09:00`);
}

/**
 * YYYY-MM-DD 文字列から Date (JST) を作成
 */
function dateFromStr(str) {
  return new Date(`${str}T00:00:00+09:00`);
}

/**
 * 学籍番号に対応する子フォルダIDを返す
 * @param {object} drive  - google.drive インスタンス
 * @param {string} parentFolderId - 親フォルダID
 * @param {string} studentId       - 学籍番号
 */
export async function findStudentFolder(drive, parentFolderId, studentId) {
  try {
  const escapedParentFolderId = escapeDriveQueryValue(parentFolderId);
    const escapedStudentId = escapeDriveQueryValue(studentId);
    const res = await drive.files.list({
      // 親フォルダ全体を先頭から列挙すると、500件目より後ろの生徒を取りこぼす。
      // 学籍番号を検索条件に含め、完全一致・前方一致候補だけを取得する。
      q: `'${escapedParentFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and name contains '${escapedStudentId}' and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 100,
    });
    const folders = res.data.files || [];
    // フォルダ名が学籍番号と一致するものを探す（完全一致 or 前方一致）
    const exact = folders.find(f => f.name === studentId);
    if (exact) return exact.id;
    const partial = folders.find(f => f.name.startsWith(studentId));
    return partial ? partial.id : null;
  } catch (error) {
    throw new Error('Google Drive transcript lookup failed');
  }
}

function escapeDriveQueryValue(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

/**
 * 子フォルダ内の Gemini メモファイルを検索し、日付でフィルタ
 * @param {object} drive
 * @param {string} folderId
 * @param {string} targetDateStr  - YYYY-MM-DD (今日)
 * @returns {Array<{id, name, date}>}
 */
async function findMemoFilesForDate(drive, folderId, targetDateStr) {
  const res = await drive.files.list({
    q: `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.document' and trashed = false`,
    fields: 'files(id, name, createdTime, modifiedTime)',
    pageSize: 200,
    orderBy: 'createdTime desc',
  });
  const files = res.data.files || [];

  const today = dateFromStr(targetDateStr);
  // 前日
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);

  const todayStr     = today.toISOString().slice(0, 10);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);

  const matched = [];
  for (const file of files) {
    const fileDate = extractDateFromFileName(file.name);
    if (!fileDate) continue;
    const fileDateStr = fileDate.toISOString().slice(0, 10);
    if (fileDateStr === todayStr || fileDateStr === yesterdayStr) {
      matched.push({ id: file.id, name: file.name, date: fileDateStr });
    }
  }
  return matched;
}

/**
 * tabs 配列（ネスト含む）をフラットに展開するヘルパー
 * Google Docs のタブは childTabs でネストしている場合がある
 */
function flattenTabs(tabs) {
  const result = [];
  function walk(list) {
    for (const t of (list || [])) {
      result.push(t);
      if (t.childTabs?.length) walk(t.childTabs);
    }
  }
  walk(tabs);
  return result;
}

/**
 * Google Docs ファイルから「文字起こし」タブのテキストを取得
 *
 * Google Docs の "タブ" は documentTabs API (2024〜) で取得。
 * ネスト（childTabs）を再帰的に展開して「文字起こし」タブを探す。
 * タブが存在しない／見つからない場合は本文全体を返す。
 */
async function getTranscriptFromDoc(docs, fileId) {
  // documentTabs を含むフルドキュメントを取得
  let docData;
  try {
    const res = await docs.documents.get({
      documentId: fileId,
      includeTabsContent: true,
    });
    docData = res.data;
  } catch (e) {
    // includeTabsContent 非対応の場合はフォールバック
    const res = await docs.documents.get({ documentId: fileId });
    docData = res.data;
  }

  // タブが存在する場合（ネスト含めてフラット展開して探す）
  const rawTabs = docData.tabs || [];
  if (rawTabs.length > 0) {
    const allTabs = flattenTabs(rawTabs);

    console.log("[Drive] Document tabs loaded");

    // 「文字起こし」という名前のタブを優先
    const transcriptTab = allTabs.find(t =>
      (t.tabProperties?.title || '').includes('文字起こし')
    );

    if (transcriptTab) {
      console.log("[Drive] Transcript tab selected");
      const body = transcriptTab.documentTab?.body;
      if (body) return extractTextFromBody(body);
    }

    // 「文字起こし」タブが見つからない場合は末尾タブ（フォールバック）
    console.warn("[Drive] Transcript tab unavailable; using last tab");
    const lastTab = allTabs[allTabs.length - 1];
    const body = lastTab?.documentTab?.body;
    if (body) return extractTextFromBody(body);
  }

  // タブがない場合はドキュメント本文を使用
  console.warn("[Drive] Using document body");
  const body = docData.body;
  if (body) return extractTextFromBody(body);

  return '';
}

/**
 * Docs body → プレーンテキスト
 */
function extractTextFromBody(body) {
  const lines = [];
  for (const elem of (body.content || [])) {
    if (elem.paragraph) {
      const text = (elem.paragraph.elements || [])
        .map(e => e.textRun?.content || '')
        .join('');
      lines.push(text);
    } else if (elem.table) {
      for (const row of (elem.table.tableRows || [])) {
        for (const cell of (row.tableCells || [])) {
          lines.push(...(cell.content || []).map(ce =>
            (ce.paragraph?.elements || []).map(e => e.textRun?.content || '').join('')
          ));
        }
      }
    }
  }
  return lines.join('').trim();
}

// ─────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────

/**
 * 学籍番号 × 日付 で「文字起こし」テキストを取得する
 *
 * @param {string} studentId       - 学籍番号
 * @param {string} lessonDateStr   - YYYY-MM-DD (今日のレッスン日)
 * @param {string} [parentFolderId] - 親フォルダID（省略時は環境変数 LESSON_DRIVE_FOLDER_ID）
 * @returns {{ transcript: string, fileId: string, fileName: string } | null}
 */
export async function fetchTranscript(studentId, lessonDateStr, parentFolderId) {
  const folderId = parentFolderId || process.env.LESSON_DRIVE_FOLDER_ID || '18YfaP1CrW5Lq_sAeVAR56tIRZR3GwMDS';

  const auth  = getAuthClient();
  try {
  const drive = google.drive({ version: 'v3', auth });
    const docs  = google.docs({ version: 'v1', auth });

    // 1. 学籍番号フォルダを探す
    const studentFolderId = await findStudentFolder(drive, folderId, studentId);
    if (!studentFolderId) {
      console.warn("[Drive] Student folder not found");
      return null;
    }

    // 2. 今日・前日のメモファイルを探す
    const files = await findMemoFilesForDate(drive, studentFolderId, lessonDateStr);
    if (files.length === 0) {
      console.warn("[Drive] No memo files found");
      return null;
    }

    // 日付が一番新しいものを使用（重複防止: 同じ日付なら最初の1件）
    const seen = new Set();
    const unique = [];
    for (const f of files) {
      if (!seen.has(f.date)) { seen.add(f.date); unique.push(f); }
    }
    // 当日優先 → 前日
    unique.sort((a, b) => b.date.localeCompare(a.date));
    const target = unique[0];

    // 3. ドキュメントから「文字起こし」タブのテキストを取得
    const transcript = await getTranscriptFromDoc(docs, target.id);

    return {
      transcript,
      fileId:   target.id,
      fileName: target.name,
      fileDate: target.date,
    };
  } catch (error) {
    throw new Error('Google Drive transcript lookup failed');
  }
}

/** Auto reporting must never borrow yesterday's transcript or a summary tab. */
export async function fetchAutoReportTranscript(studentId, lessonDateStr, clients = {}, slotTime = null) {
  const auth = clients.drive && clients.docs ? null : getAuthClient();
  const drive = clients.drive || google.drive({ version: 'v3', auth });
  const docs = clients.docs || google.docs({ version: 'v1', auth });
  const parent = process.env.LESSON_DRIVE_FOLDER_ID || '18YfaP1CrW5Lq_sAeVAR56tIRZR3GwMDS';
  try {
    const folders = await drive.files.list({
      q: `'${escapeDriveQueryValue(parent)}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQueryValue(studentId)}' and trashed = false`,
      fields: 'files(id,name),nextPageToken', pageSize: 100
    });
    if (folders.data.nextPageToken || folders.data.files?.length !== 1) return null;
    const listed = await drive.files.list({ q: `'${escapeDriveQueryValue(folders.data.files[0].id)}' in parents and mimeType = 'application/vnd.google-apps.document' and trashed = false`,
      fields: 'files(id,name),nextPageToken', pageSize: 200, orderBy: 'createdTime desc' });
    if (listed.data.nextPageToken) return null;
    const matches = (listed.data.files || []).filter(file => {
      const match = file.name?.match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
      return match && `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}` === lessonDateStr;
    });
    // A multi-slot day needs an exact time in the Drive filename, never a nearest-time guess.
    const candidates = slotTime ? matches.filter(file => {
      const time = file.name.match(/\d{4}[\/-]\d{1,2}[\/-]\d{1,2}\s+(\d{1,2}):(\d{2})\s+JST\b/);
      return time && time[1].padStart(2,'0') + ':' + time[2] === slotTime;
    }) : matches;
    if (candidates.length !== 1) return null;
    const file = candidates[0];
    const document = await docs.documents.get({ documentId: file.id, includeTabsContent: true });
    const tabs = flattenTabs(document.data.tabs || []).filter(tab => /文字起こし|transcript/i.test(tab.tabProperties?.title || ''));
    if (!tabs.length) return null;
    const transcript = tabs.map(tab => extractTextFromBody(tab.documentTab?.body || {})).join('\n').trim();
    if (!transcript) return null;
    return { transcript, fileId: file.id, fileName: file.name, fileDate: lessonDateStr };
  } catch { throw new Error('Automatic lesson transcript lookup failed'); }
}
