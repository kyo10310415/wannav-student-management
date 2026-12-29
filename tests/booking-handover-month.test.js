import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyCalendars } from '../src/services/calendarHandover.js';
import { importReviewedBookingMonth } from '../src/services/bookingHandoverImport.js';
import { getBookingMonth, getBookingNotificationStudents } from '../src/services/bookingNotificationService.js';

test('calendar changes at the JST month boundary and blocks missing and unconfirmed destinations', () => {
  const rows = [
    {student_id:'S',month:'2027-01',email:'new@example.test',confirmed:false},
    {student_id:'S',month:'2027-03',email:'later@example.test',confirmed:true},
    {student_id:'T',month:'2027-01',email:null,confirmed:false}
  ];
  const plan = monthlyCalendars(rows);
  const get = (lesson_date,student_id='S') => plan.calendarFor({student_id,lesson_date});
  assert.equal(get('2026-12-31T14:59:59Z'),undefined);
  assert.equal(get('2026-12-31T15:00:00Z').email,'new@example.test');
  assert.equal(get('2027/01/11').handover,true);
  assert.equal(get('2027/01/15','T'),null);
  assert.equal(get('2027/01/15','other'),undefined);
  assert.equal(get('2027/02/15'),null);
  assert.equal(get('invalid'),null);
  assert.equal(get('2027-04-01').email,'later@example.test');
});

test('month-aware selection retains the target month on the 20th without imposing a reservation limit',async t=>{
  const prev=process.env.BOOKING_HANDOVER_BY_MONTH;
  t.after(()=>{if(prev===undefined)delete process.env.BOOKING_HANDOVER_BY_MONTH;else process.env.BOOKING_HANDOVER_BY_MONTH=prev;});
  process.env.BOOKING_HANDOVER_BY_MONTH='true';
  const previousHolds = process.env.BOOKING_NOTIFICATION_HOLDS;
  t.after(() => {
    if (previousHolds === undefined) delete process.env.BOOKING_NOTIFICATION_HOLDS;
    else process.env.BOOKING_NOTIFICATION_HOLDS = previousHolds;
  });
  process.env.BOOKING_NOTIFICATION_HOLDS='["S1","S2"]';
  const calls=[];
  const rows = ['S1',' s2 ','S3'].map(student_id => ({
    student_id, booking_user_id: 1, funnel_regular_booking_url: 'https://example.test/book'
  }));
  const db=async (sql,args)=>{calls.push({sql,args});return {rows};};
  const month=getBookingMonth(2026,12,1);
  assert.deepEqual(await getBookingNotificationStudents(db,null,{excludeHandovers:true,targetMonth:month}), [rows[2]]);
  assert.deepEqual(await getBookingNotificationStudents(db,month,{excludeHandovers:false}), [rows[2]]);
  assert.deepEqual(calls.map(c=>c.args),[['2027-01-01',null,true],['2027-01-01','2027-02-01',false]]);
  assert.ok(calls.every(c=>c.sql.includes('booking_handover_routes')));
  await assert.rejects(getBookingNotificationStudents(db,null,{excludeHandovers:true}));
  delete process.env.BOOKING_NOTIFICATION_HOLDS;
  await assert.rejects(getBookingNotificationStudents(db,month,{}), /BOOKING_NOTIFICATION_HOLDS/);
  process.env.BOOKING_NOTIFICATION_HOLDS='[""]';
  await assert.rejects(getBookingNotificationStudents(db,month,{}), /BOOKING_NOTIFICATION_HOLDS/);
});

test('reviewed import rejects duplicates and stale mappings before confirming any assignments',async()=>{
  const record={student_id:'S',page:'a'.repeat(32),employee_id:'E',month:'2027-01',to:'New'};
  const db={query:async()=>({rows:[]})};
  await assert.rejects(importReviewedBookingMonth(db,[record,record],'2027-01'),/Invalid/);
  await assert.rejects(importReviewedBookingMonth(db,[record],'2027-02'),/Invalid/);
  await assert.rejects(importReviewedBookingMonth(db,[record],'2027-01'),/Unverified/);
});
