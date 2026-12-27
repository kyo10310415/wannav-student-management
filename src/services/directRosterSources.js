import { buildStudentTextTypeMap, normalizeStudentTextTypeStudentId as normalize } from './studentTextTypeService.js';

const paymentBook = '1iqrAhNjW8jTvobkur5N_9r9uUWFHCKqrhxM72X5z-iM';
const resultBook = '1t571fqZJtUjNL7_gH6G2dSNBCmS98LTnDrWEtt7J92k';
const extensionBook = '1m7P2nsX-M9BGP2RHIj3CjAZiDPs2K9gu1Y_md7xiazQ';
const scoreFields = ['absence','late','mission','payment','active_listening','understanding','overall'];

async function ranges(sheets, spreadsheetId, ranges) {
  const { data } = await sheets.spreadsheets.values.batchGet({ spreadsheetId, ranges });
  if (data.valueRanges?.length !== ranges.length) throw Error('Incomplete source');
  return data.valueRanges.map(range => range.values || []);
}

export async function directExtensions(sheets) {
  const [ids, results] = await ranges(sheets, extensionBook, ["'フォームの回答 1'!E2:E", "'フォームの回答 1'!I2:I"]);
  if (!ids.length || !results.length) throw Error('Empty extension source');
  const map = Object.create(null);
  ids.forEach(([id], i) => {
    if (normalize(id)) map[normalize(id)] = String(results[i]?.[0] ?? '').trim() || null;
  });
  return map;
}

function column(n) {
  return n ? column(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + (n - 1) % 26) : '';
}

export async function readDirectFields(sheets, now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600000);
  const month = offset => new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth() + offset, 1)).toISOString().slice(0,7);
  const payment = "'RAW_支払い状況'!";
  const raw = "'❶RAW_生徒様情報'!";
  const [ids, chats, campaigns, [headers]] = await ranges(sheets, paymentBook,
    [raw+'B2:B',raw+'M2:M',raw+'AP2:AP',payment+'13:13']);
  if (!ids.length || !chats.length || !headers?.length) throw Error('Missing student source');
  const book = process.env.STUDENT_INFO_SPREADSHEET_ID;
  const [typeIds, markers] = book && book !== paymentBook
    ? await ranges(sheets, book, [raw+'B2:B',raw+'AP2:AP']) : [ids, campaigns];
  const types = buildStudentTextTypeMap(typeIds, markers);
  const fields = new Map();
  function merge(id, values) {
    const key = normalize(id);
    if (key) fields.set(key, { ...fields.get(key), ...values });
  }
  ids.forEach(([id], i) => {
    const url = chats[i]?.[0]?.trim();
    const type = markers.length && types.get(normalize(id));
    merge(id, { ...(url && {discord_url: url}), ...(type && {text_type: type}) });
  });

  const labels = headers.map(value => String(value).trim().replace(/^(\d{4})[/-]0?(\d{1,2})$/, '$1/$2'));
  const months = [-1,0].map(offset => month(offset).replace(/-0?/,'/'));
  const cols = months.map(label => {
    const i = labels.indexOf(label);
    if (i < 0 || labels.lastIndexOf(label) !== i) throw Error('Missing or duplicate payment month');
    return column(i+1);
  });
  const [keys, last, current] = await ranges(sheets, paymentBook,
    [payment+'C14:C', ...cols.map(c => payment+c+'14:'+c)]);
  if (!keys.length || !last.length || !current.length) throw Error('Empty payments');
  const status = cell => String(cell?.[0] ?? '').trim() || '未払い';
  keys.forEach(([id], i) => merge(id, {
    payment_status_last_month: status(last[i]), payment_status_current_month: status(current[i]),
    payment_year_month_last: months[0], payment_year_month_current: months[1]
  }));

  // The previous month's evaluation tab can be published after the month changes.
  let scoresAvailable = false;
  try {
    const [scores] = await ranges(sheets, resultBook, ["'評価結果_" + month(-1) + "'!B2:J"]);
    scoresAvailable = scores.length > 0;
    for (const row of scores) merge(row[0], Object.fromEntries(
      scoreFields.map((field,i) => ['result_'+field, String(row[i+2] ?? '')])));
  } catch { /* Keep previous scores. */ }
  return { fields, scoresAvailable };
}
