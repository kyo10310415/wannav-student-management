import { Hono } from 'hono';
import { query } from '../db/connection.js';
import { counts, decide, enabled, readInputs, reconcile, revision, schema, snapshot, transaction } from '../services/rosterApprovalService.js';

export async function refreshApprovals(preview=false) {
  const expected = preview ? null : await revision(query);
  const [customers,history] = await readInputs(!preview);
  if (preview) return counts(await snapshot(query,customers));
  return transaction(async db=>reconcile(db,await snapshot(db,customers,true),history,expected));
}

export async function initializeApprovals() {
  if (process.env.ROSTER_DIRECT_SYNC!=='true') return;
  if (process.env.ROSTER_APPROVAL_MODE==='preview') {
    console.log('[Roster approval] preview', JSON.stringify(await refreshApprovals(true)));
  } else if (enabled()) {
    await query(schema);
    console.log('[Roster approval] synchronized',JSON.stringify(await refreshApprovals()));
  }
}

const app=new Hono();
app.use('*',async(c,next)=>{
  c.header('Cache-Control','private, no-store');
  if (c.get('authenticatedUser')?.role!=='admin') return c.json({error:'管理者権限が必要です'},403);
  if (!enabled()) return c.json({error:'名簿の変更承認は現在停止中です'},503);
  return next();
});
app.onError((err,c)=>c.json({error:'名簿の照合に失敗しました。最新の一覧を確認してください。'},503));

app.get('/',async c=>{
  const {rows}=await query(`SELECT id,state,student_id,proposal->>'name' AS name,proposal->>'kind' AS kind,
    proposal->>'reason' AS reason,proposal->'diff' AS diff,detected_at,decided_at,decided_by
    FROM public.roster_changes WHERE state IN ('pending','held') OR id IN (
      SELECT id FROM public.roster_changes WHERE state IN ('approved','rejected','automatic')
      ORDER BY COALESCE(decided_at,detected_at) DESC LIMIT 200)
    ORDER BY COALESCE(decided_at,detected_at) DESC,id DESC`);
  const {rows:[state]}=await query('SELECT checked_at FROM public.roster_check');
  return c.json({items:rows,checked:state.checked_at});
});
app.post('/sync',async c=>c.json(await refreshApprovals()));
app.post('/:id/:action',async c=>{
  const {id,action}=c.req.param();
  if (!/^[1-9]\d{0,17}$/.test(id)||!['approve','reject'].includes(action)) return c.json({error:'操作が不正です'},400);
  const [customers,history]=await readInputs(action==='approve');
  const ok=await transaction(db=>decide(db,id,action,c.get('authenticatedUser').id,customers,history));
  if (!ok) return c.json({error:'処理済みか、名簿の内容が変わりました。再照合して確認してください。'},409);
  return c.json({success:true});
});
export default app;
