import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('satisfaction sync backfills source column G into cache column M for the latest monthly response', async () => {
  const script = await readFile(new URL('../docs/gas-cache-full-modified.gs', import.meta.url), 'utf8');
  const answer = (timestamp, studentId, npsScore, satisfaction) => {
    const row = Array(19).fill('');
    row[0] = new Date(timestamp);
    row[4] = studentId;
    row[6] = npsScore;
    row[13] = satisfaction;
    return row;
  };
  const sourceRows = [
    answer('2026-09-30T14:59:59Z', 'OLD', 9, 7),
    answer('2026-09-30T15:00:00Z', 's－1', 10, 6),
    answer('2026-10-02T00:00:00Z', 'S-1', 0, 8)
  ];
  const existingRows = [
    ['', '2026/9', '', '', '7', '', 'OLD'],
    ['', '2026/10', '', '', '8', '', 'S-1', '', '', '', '', 'T-1']
  ];
  const writes = [], cleared = [];
  const cacheSheet = {
    getLastRow: () => cleared.length > 0 ? 2 : 3,
    getRange: (row, column, height, width) => ({
      getValues: () => existingRows,
      setFontWeight() {},
      setValues(values) { writes.push({ range: [row, column, height, width], values }); }
    }),
    getRangeList: ranges => ({ clearContent: () => cleared.push(...ranges) })
  };
  vm.runInNewContext(script + '\nsyncSatisfactionData();', {
    Date,
    Logger: { log: message => assert.doesNotMatch(message, /^❌/) },
    Utilities: {
      formatDate(date, timeZone, pattern) {
        const [month, year] = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit' })
          .format(date).split('/');
        return pattern === 'yyyyMM' ? year + month : `${year}/${Number(month)}`;
      }
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName(name) {
          if (name === 'レッスン満足度データ') return cacheSheet;
          if (name !== 'フォームの回答 1') return null;
          return { getLastRow: () => sourceRows.length + 1, getRange: () => ({ getValues: () => sourceRows }) };
        }
      })
    }
  });
  assert.deepEqual(cleared, ['A3:M3']);
  assert.equal(writes[0].values[0][12], 'WannaV推奨度');
  assert.deepEqual(writes[1].range, [3, 1, 1, 13]);
  const [row] = writes[1].values;
  assert.equal(row[1], '2026/10');
  assert.equal(row[4], 8);
  assert.equal(row[11], 'T-1');
  assert.equal(row[12], 0);
});
