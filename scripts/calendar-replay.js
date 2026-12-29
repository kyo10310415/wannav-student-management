// Run the repository GAS against two independent in-memory spreadsheets.
// Workers receive calendar data only. There are no Google or Discord clients.
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { isDeepStrictEqual } from 'node:util';

export function replay({ source, events, accessible, emails, preview, now }) {
  const sheets = new Map();
  const book = {
    getId: () => 'local-preview',
    getSheetByName: name => sheets.get(name),
    insertSheet(name) {
      const rows = [];
      const sheet = {
        rows, appendRow: row => rows.push(row), getLastRow: () => rows.length,
        clear: () => { rows.length = 0; }, autoResizeColumns() {},
        getDataRange: () => ({ getValues: () => rows }),
        getRange: start => ({
          setFontWeight() {},
          setValues: values => values.forEach((row, i) => { rows[start - 1 + i] = row; })
        }),
        sort: () => rows.slice(1).sort((a,b) => a[4] - b[4]).forEach((row,i) => { rows[i+1] = row; })
      };
      sheets.set(name, sheet);
      return sheet;
    }
  };
  const calendars = new Map(accessible.map(id => [id, []]));
  for (const event of events) {
    const start = new Date(event.start);
    if (!Number.isFinite(+start) || !calendars.has(event.email)) throw Error('Invalid calendar input');
    calendars.get(event.email).push({
      getId: () => event.key, getDescription: () => event.description,
      getTitle: () => event.title, getStartTime: () => start,
      isRecurringEvent: () => event.recurring === true
    });
  }
  const context = {
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } },
    Logger: { log() {} }, SpreadsheetApp: { openById: () => book },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo' },
    Utilities: { sleep() {}, formatDate: d => new Date(+d + 32400000).toISOString().slice(11,16) },
    Calendar: { Events: { get: () => null } },
    CalendarApp: {
      getAllCalendars: () => accessible.map(id => ({ getId: () => id })),
      getCalendarById: id => ({
        getEvents: (from, to) => calendars.get(id).filter(e => e.getStartTime() >= from && e.getStartTime() < to)
      })
    }
  };
  runInNewContext(source, context, { timeout: 3000 });
  if (preview) context.previewCalendarRoster_(emails, 'local-preview');
  else {
    context.getTutorEmailsFromNotion = context.getTutorEmailsFromDatabase = () => emails;
    context.syncLessonsIncrementalFixed();
  }
  const meta = new Map(sheets.get('同期メタ情報').rows);
  if (meta.get('成功カレンダー数') !== emails.length || meta.get('失敗カレンダー数') !== 0)
    throw Error('Incomplete calendar run');
  return sheets.get('レッスン予約データ').rows.slice(1)
    .map(row => [...row.slice(0,8), row[9]]).sort((a,b) => a[0].localeCompare(b[0]) || a[4]-b[4]);
}

if (parentPort && workerData?.calendarReplay) parentPort.postMessage(replay(workerData));

export async function compareCalendarRuns({ baseline, events, accessible, current, proposed, now }) {
  if (new Date(now).getTimezoneOffset() !== -540) throw Error('Run with TZ=Asia/Tokyo');
  const source = readFileSync(new URL('../gas-calendar-sync-FINAL.js', import.meta.url), 'utf8');
  const run = (preview, emails) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [], env: { TZ: 'Asia/Tokyo' },
      workerData: { calendarReplay: true, source: preview ? source : baseline, events, accessible, emails, preview, now }
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(Error('Calendar replay failed')); });
  });
  const [oldRows, newRows] = await Promise.all([run(false, current), run(true, proposed)]);
  return { before: oldRows.length, after: newRows.length, identical: isDeepStrictEqual(oldRows, newRows) };
}
