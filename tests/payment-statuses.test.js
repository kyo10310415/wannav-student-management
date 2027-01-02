import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {withPaymentStatuses} from '../src/services/paymentStatuses.js';
import {getPaymentStatusForMonth} from '../src/services/funnelService.js';

const student={student_id:'A',payment_year_month_last:'2026/11',payment_status_last_month:'支払い完了',
  payment_year_month_current:'2026/12',payment_status_current_month:'支払い完了'};
const rollover=new Date('2026-12-31T15:00:00Z');

test('one read maps JST lesson months to API settlement slots and funnel reference month',async()=>{
  let calls=0;
  const db=async(sql,[months])=>{
    calls++;
    assert.deepEqual(months,['2026-12','2027-01','2027-02']);
    return {rows:months.map((lesson_month,i)=>({lesson_month,refreshed_at:rollover,
      statuses:{A:['支払い完了','未払い（連絡なし）','一部入金'][i],B:'未確認',D:'支払い待ち'}}))};
  };
  const [a,b,c]=await withPaymentStatuses([student,{student_id:'B'},{...student,student_id:'C'}],db,undefined,rollover);
  assert.equal(calls,1);
  assert.equal(a.payment_year_month_last,'2026/12');
  assert.equal(a.payment_status_last_month,'未払い（連絡なし）');
  assert.equal(a.payment_year_month_current,'2027/1');
  assert.equal(a.payment_status_current_month,'一部入金');
  assert.equal(a.payment_by_lesson_month['2026-12'].status,'支払い完了');
  assert.deepEqual(getPaymentStatusForMonth(a,'2026-12'),{known:true,status:'未払い（連絡なし）'});
  assert.equal(b.payment_status_last_month,'未確認');
  assert.equal(c.payment_status_last_month,null);
  assert.deepEqual(c.payment_by_lesson_month,{});
  assert.equal(getPaymentStatusForMonth(c,'2026-12').known,false);
  assert.ok(!JSON.stringify(a).includes('支払い待ち'));
});

test('payment source failure preserves the roster without trusting old status fields',async()=>{
  const [row]=await withPaymentStatuses([student],async()=>{throw Error('unavailable')});
  assert.equal(row.student_id,'A');
  assert.deepEqual(row.payment_by_lesson_month,{});
  assert.equal(row.payment_status_current_month,null);
  assert.equal(row.payment_status_last_month,null);
  assert.equal(row.payment_year_month_current,null);
  assert.equal(row.payment_year_month_last,null);
});

test('real SQL excludes stale and unrelated months; funnel selects the requested month',
  {skip:!process.env.PGLITE_TEST_MODULE},async t=>{
    const {PGlite}=createRequire(import.meta.url)(process.env.PGLITE_TEST_MODULE);
    const pg=new PGlite();
    t.after(()=>pg.close());
    await pg.exec(`CREATE SCHEMA payment_management;
      CREATE TABLE payment_management.central_payment_status(lesson_month text,statuses jsonb,refreshed_at timestamptz);
      INSERT INTO payment_management.central_payment_status VALUES
      ('2026-12','{"A":"支払い待ち"}',now()),('2027-01','{"A":"未払い（遅れ）"}',now()),
      ('2027-02','{"A":"支払い完了"}',now()-interval '31 minutes'),('2026-09','{"A":"支払い完了"}',now());`);
    const db=pg.query.bind(pg);
    const [row]=await withPaymentStatuses([student],db,undefined,rollover);
    assert.equal(row.payment_status_last_month,'未払い（遅れ）');
    assert.equal(row.payment_status_current_month,null);
    assert.equal(row.payment_by_lesson_month['2026-09'],undefined);
    const [december]=await withPaymentStatuses([student],db,{year:2026,month:12});
    assert.equal(getPaymentStatusForMonth(december,'2026-11').status,'支払い待ち');
  });
