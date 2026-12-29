import test from 'node:test';
import assert from 'node:assert/strict';
import { applyReviewedTutorPair } from '../src/services/rosterRelease.js';
import { getActiveStudentsForTutor } from '../src/services/tutorSatisfactionService.js';

const env = {
  ROSTER_INSTALL: 'tutor-pair:OLAB123456-CD:TUAB1234-CD',
  BOOKING_DELIVERY_PAUSED: 'true',
  BOOKING_NOTIFICATION_HOLDS: '[]'
};

test('reviewed tutor corrections require explicit approval, a delivery pause and an unheld student', async () => {
  const calls = [];
  const db = async sql => calls.push(sql);
  await applyReviewedTutorPair(db, {...env, ROSTER_INSTALL:'completed'});
  for (const change of [{BOOKING_DELIVERY_PAUSED:'false'}, {BOOKING_NOTIFICATION_HOLDS:'["OLAB123456-CD"]'}, {ROSTER_INSTALL:'tutor-pair::'}]) {
    await assert.rejects(applyReviewedTutorPair(db, {...env,...change}));
  }
  assert.deepEqual(calls, []);
});

test('only the verified pair or an already applied pair can commit', async () => {
  for (const [tutor, student, verified] of [[1,1,1],[0,0,1],[1,0,0],[0,1,1],[0,0,0]]) {
    const calls = [];
    const db = async (sql, args) => {
      calls.push(sql);
      if (sql.startsWith('UPDATE tutors')) {
        assert.deepEqual(args, ['TUAB1234-CD']);
        return {rowCount:tutor};
      }
      if (sql.startsWith('UPDATE students')) {
        assert.deepEqual(args, ['OLAB123456-CD']);
        return {rowCount:student};
      }
      return {rowCount:verified};
    };
    const pending = applyReviewedTutorPair(db, env);
    if (verified && tutor === student) await pending;
    else await assert.rejects(pending);
    assert.equal(calls.includes('COMMIT'), Boolean(verified && tutor === student));
  }
});

test('monthly tutor population excludes entry plans and never joins unassigned students to unnamed tutors', () => {
  const regular = {status:'アクティブ', homeroom_tutor:'A', contract_plan:'生徒プラン'};
  const students = [regular, {...regular, contract_plan:'エントリープラン'}, {...regular, homeroom_tutor:null}];
  assert.deepEqual(getActiveStudentsForTutor(students, {notion_name:'A'}), [regular]);
  assert.deepEqual(getActiveStudentsForTutor(students, {notion_name:null}), []);
});
