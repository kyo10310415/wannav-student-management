import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { uploadRequestBodyLimit } from '../security/uploadBodyLimit.js';
import { ReportError, transaction, submit, status, requestCorrection, decide } from '../services/tutorPortalReports.js';

const limit = uploadRequestBodyLimit(16384, {
  tooLargeError:'Report too large', invalidError:'Invalid report'
});

function result(run, handler) {
  return async c => {
    try {
      const data = c.req.method==='POST' ? await c.req.json().catch(()=>null) : null;
      return c.json(await run(db=>handler(db,data,c)));
    } catch (error) {
      if (error instanceof ReportError) return c.json({error:error.message},error.status);
      return c.json({error:'service_unavailable'},503);
    }
  };
}

export function portalRoutes(env=process.env,run=transaction) {
  const app = new Hono();
  app.use('*',async(c,next)=>{
    c.header('Cache-Control','private, no-store');
    const secret = env.CENTRAL_API_TOKEN;
    if (env.TUTOR_PORTAL_ENABLED!=='true' || !secret || secret.length<32 ||
        secret===env.PORTAL_STATUS_TOKEN) return c.notFound();
    const auth = Buffer.from(c.req.header('Authorization')||'');
    const expected = Buffer.from('Bearer '+secret);
    if (c.req.header('Origin') || c.req.header('Sec-Fetch-Site') || c.req.header('Cookie') ||
        auth.length!==expected.length || !timingSafeEqual(expected,auth)) {
      return c.json({error:'unauthorized'},401);
    }
    return next();
  });
  app.post('/lesson-reports',limit,result(run,submit));
  app.post('/corrections',limit,result(run,requestCorrection));
  app.get('/reports/:reportId',result(run,(db,_,c)=>status(db,c.req.param('reportId'))));
  return app;
}

export function correctionRoutes(env=process.env,run=transaction) {
  const app = new Hono();
  app.use('*',async(c,next)=>{
    if (env.TUTOR_PORTAL_ENABLED!=='true') return c.notFound();
    if (c.get('authenticatedUser')?.role!=='admin') return c.json({error:'管理者専用です'},403);
    return next();
  });
  app.get('/',result(run,async db=>{
    const {rows} = await db(`SELECT c.request_id,c.requested_by,c.reason,c.before_value,c.changes,
        c.requested_at,s.lesson_time
      FROM tutor_portal.corrections c JOIN public.lesson_reports r ON r.id=c.lesson_report_id
      JOIN tutor_portal.active_students a ON a.student_id=r.student_id
      LEFT JOIN public.tutor_portal_slots s ON s.slot_id=r.portal_reservation_id
      WHERE c.status='pending' ORDER BY c.requested_at LIMIT 100`);
    return {requests:rows};
  }));
  app.post('/',limit,result(run,(db,data,c)=>decide(db,c.get('authenticatedUser').email,data)));
  return app;
}

export function portalURL(env=process.env) {
  if (env.TUTOR_PORTAL_ENABLED!=='true') return '';
  const url = new URL(env.TUTOR_PORTAL_URL);
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash || url.pathname!=='/') {
    throw Error('Invalid TUTOR_PORTAL_URL');
  }
  return url.origin;
}
