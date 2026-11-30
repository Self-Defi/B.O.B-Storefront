import { adminNotificationRecipient, emailList, now, ready, uuid } from './model.ts'
import type { AdminNotificationJob, Env, Job, Workshop } from './model.ts'
import { body, mac, unb64, verifyMac } from './security.ts'
import { adminNotification, message } from './presentation.ts'

const valid = `j.revision=w.schedule_revision AND w.automation_paused=0 AND w.approved_at IS NOT NULL
AND ((w.status='published' AND w.start_utc>? AND j.kind IN ('confirmation','reminder24','reminder1','reschedule'))
  OR (w.status='cancelled' AND j.kind='cancellation') OR (w.status='held' AND j.kind='followup'))
AND r.removed_at IS NULL AND r.opt_out_at IS NULL AND NOT EXISTS (SELECT 1 FROM suppressions WHERE email_hmac=r.email_hmac)`
const joinJobs = (table: string) =>
  `FROM ${table} j JOIN registrations r ON r.id=j.registration_id JOIN workshops w ON w.id=j.workshop_id`
const joined = joinJobs('email_jobs')
const adminEligibility = "w.automation_paused=0 AND r.removed_at IS NULL AND ?<j.expires_at"
const pending = `(j.state='queued' OR (j.state='leased' AND j.lease_expires_at<=?)) AND j.next_attempt_at<=? AND j.due_at<=? AND j.expires_at>?`

export async function confirmationRun(env: Env, time: number, registration: string) {
  return run(env,time,registration)
}
export async function run(env: Env, scheduledTime: number, registration?: string, clock: () => number = now) {
  if (!ready(env)) return
  const time = Math.max(scheduledTime,clock())
  try {
    await runParticipantJobs(env,time,registration,clock)
  } finally {
    if (!registration) await runAdminNotifications(env,Math.max(time,clock()),clock)
  }
}

async function runParticipantJobs(env: Env, time: number, registration: string | undefined, clock: () => number) {
  const db = env.DB
  if (!registration) {
    await db.prepare(`UPDATE email_jobs SET state='suppressed',last_error_code='deadline_or_suppression',lease_token=NULL,lease_expires_at=NULL
      WHERE (state='queued' OR (state='leased' AND lease_expires_at<=?))
      AND (expires_at<=? OR EXISTS (SELECT 1 FROM registrations r WHERE r.id=registration_id
      AND (r.opt_out_at IS NOT NULL OR EXISTS (SELECT 1 FROM suppressions WHERE email_hmac=r.email_hmac))))`).bind(time,time).run()
    await db.prepare(`UPDATE email_jobs SET state='permanent_failure',last_error_code='reconcile_required',lease_token=NULL,lease_expires_at=NULL
      WHERE (state='queued' OR (state='leased' AND lease_expires_at<=?)) AND first_attempt_at<=?`).bind(time,time-23*3600).run()
  }
  // Each job can consume several D1 and provider subrequests. Leave room for maintenance on Workers Free.
  const candidates = await db.prepare(`SELECT j.id ${joined} WHERE ${valid} AND ${pending}
    AND (? IS NULL OR (j.registration_id=? AND j.kind='confirmation')) ORDER BY j.due_at,j.id LIMIT 4`)
    .bind(time,time,time,time,time,registration??null,registration??null).all<{id:string}>()
  for (const candidate of candidates.results) await process(env,candidate.id,Math.max(time,clock()),clock)
  if (!registration) {
    const retention = Number(env.RETENTION_DAYS)
    const day = new Date(time*1000).toISOString().slice(0,10)
    await db.batch([
      db.prepare('DELETE FROM rate_limits WHERE expires_at<=?').bind(time),
      db.prepare('DELETE FROM send_budget WHERE month < ?').bind(new Date(Date.UTC(Number(day.slice(0,4)),Number(day.slice(5,7))-2,1)).toISOString().slice(0,7)),
      ...(Number.isInteger(retention) && retention > 0 ? [db.prepare(`DELETE FROM registrations WHERE workshop_id IN
        (SELECT id FROM workshops WHERE status IN ('held','cancelled') AND updated_at<?)`).bind(time-retention*86400)] : [])
    ])
  }
}

async function runAdminNotifications(env: Env, time: number, clock: () => number) {
  const db = env.DB
  await db.prepare(`UPDATE admin_email_jobs SET state='permanent_failure',
    last_error_code=CASE WHEN first_attempt_at IS NULL THEN 'deadline_elapsed' ELSE 'reconcile_required' END,
    lease_token=NULL,lease_expires_at=NULL
    WHERE (state='queued' OR (state='leased' AND lease_expires_at<=?))
      AND (expires_at<=? OR first_attempt_at<=?)`).bind(time,time,time-23*3600).run()
  const job = await db.prepare(`SELECT j.id ${joinJobs('admin_email_jobs')} WHERE ${adminEligibility} AND ${pending}
    ORDER BY j.due_at,j.id LIMIT 1`).bind(time,time,time,time,time).first<{id:string}>()
  if (job) await process(env,job.id,Math.max(time,clock()),clock,true)
}

function retrySeconds(header: string | null, time: number) {
  if (!header) return 0
  return /^\d+$/.test(header) ? Number(header) : Math.max(0, Math.ceil(Date.parse(header)/1000-time) || 0)
}
async function process(env: Env, id: string, time: number, clock: () => number, administrator = false) {
  const table = administrator ? 'admin_email_jobs' : 'email_jobs'
  const source = joinJobs(table)
  const eligible = administrator ? adminEligibility : valid
  const db = env.DB
  const lease = uuid()
  const claim = await db.prepare(`UPDATE ${table} SET state='leased',lease_token=?,lease_expires_at=?
    WHERE id IN (SELECT j.id ${source} WHERE j.id=? AND ${eligible} AND ${pending})`)
    .bind(lease,time+120,id,time,time,time,time,time).run()
  if (!claim.meta.changes) return
  const finish = (state: string, error: string | null, next: number, provider?: string) => db.prepare(
    `UPDATE ${table} SET state=?,last_error_code=?,next_attempt_at=?,provider_id=?,accepted_at=?,lease_token=NULL,lease_expires_at=NULL
    WHERE id=? AND state='leased' AND lease_token=?`).bind(state,error,next,provider??null,provider ? time : null,id,lease).run()
  const job = await db.prepare(`SELECT j.*,r.email_original,r.email_key,r.full_name,r.created_at ${source}
    WHERE j.id=? AND j.state='leased' AND j.lease_token=? AND ${eligible} AND j.expires_at>?`).bind(id,lease,time,time).first<Job & AdminNotificationJob>()
  if (!job) {
    await finish('queued','event_changed',time)
    return
  }
  if (env.APP_ENV === 'staging' && !emailList(env.TEST_RECIPIENT_ALLOWLIST).includes(administrator ? adminNotificationRecipient : job.email_key)) {
    await finish('suppressed','recipient_not_allowlisted',time)
    return
  }
  const workshop = administrator ? null :
    await db.prepare('SELECT * FROM workshops WHERE id=?').bind(job.workshop_id).first<Workshop>()
  if (!administrator && (!workshop || workshop.schedule_revision !== job.revision)) return
  const day = new Date(time*1000).toISOString().slice(0,10)
  const month = day.slice(0,7)
  const daily = Math.min(95,Number(env.DAILY_QUOTA)||0)
  const monthly = Math.min(2900,Number(env.MONTHLY_QUOTA)||0)
  const payload = administrator ? adminNotification(env,job) :
    message(env,workshop!,job,env.APP_ORIGIN+'/unsubscribe#'+job.registration_id+'.'+
      await mac(env.TOKEN_SIGNING_KEY!,'unsubscribe:'+job.registration_id),job.first_attempt_at ?? time)
  const dispatchTime = Math.max(time,clock())
  if (dispatchTime >= job.expires_at ||
      (workshop?.status === 'published' && workshop.start_utc! <= dispatchTime)) {
    await finish('suppressed','deadline_elapsed',dispatchTime)
    return
  }
  const [budget] = await db.batch([
    db.prepare(`INSERT INTO send_budget(job_id,attempt,day,month)
      SELECT j.id,j.attempts+1,?,? ${source} WHERE j.id=? AND j.state='leased' AND j.lease_token=?
      AND ${eligible} AND j.expires_at>? AND (SELECT count(*) FROM send_budget WHERE day=?)<?
      AND (SELECT count(*) FROM send_budget WHERE month=?)<?`).bind(day,month,id,lease,dispatchTime,dispatchTime,day,daily,month,monthly),
    db.prepare(`UPDATE ${table} SET attempts=attempts+1,first_attempt_at=coalesce(first_attempt_at,?),last_attempt_at=?
      WHERE id=? AND state='leased' AND lease_token=? AND EXISTS (SELECT 1 FROM send_budget WHERE job_id=? AND attempt=${table}.attempts+1)`)
      .bind(time,time,id,lease,id)
  ])
  if (!budget.meta.changes) {
    const usage = await db.prepare(`SELECT
      (SELECT count(*) FROM send_budget WHERE day=?) AS daily,
      (SELECT count(*) FROM send_budget WHERE month=?) AS monthly`).bind(day,month).first<{daily:number;monthly:number}>()
    const monthLimit = (usage?.monthly ?? 0) >= monthly
    const dayLimit = (usage?.daily ?? 0) >= daily
    const next = monthLimit ? Date.UTC(Number(day.slice(0,4)),Number(day.slice(5,7)),1)/1000 :
      dayLimit ? Date.parse(day+'T00:00:00Z')/1000+86400 : time+60
    const code = monthLimit ? 'monthly_quota' : dayLimit ? 'daily_quota' : 'event_changed'
    const useful = next < Math.min(job.expires_at,(job.first_attempt_at??time)+23*3600)
    await finish(useful ? 'queued' : 'permanent_failure',code,next)
    return
  }
  if (env.EMAIL_PROVIDER === 'mock') {
    await finish('accepted',null,time,'mock-'+id)
    return
  }
  let backoff = 0
  let code = 'network_uncertain'
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method:'POST', redirect:'manual', signal:AbortSignal.timeout(12000),
      headers:{'Authorization':'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':id},
      body:JSON.stringify(payload)
    })
    if (response.status >= 300 && response.status < 400) {
      await finish('permanent_failure','reconcile_required:provider_'+response.status,time)
      return
    }
    if (response.ok) {
      code = 'provider_invalid_acceptance'
      const result = await response.json<{id?:string}>()
      if (typeof result?.id === 'string' && result.id) {
        // A concurrent pause or revision can supersede a lease during the provider call.
        const done = await finish('accepted',null,time,result.id)
        if (!done.meta.changes) await db.prepare(`UPDATE ${table} SET provider_id=?,accepted_at=?,
          last_error_code='accepted_during_transition' WHERE id=? AND provider_id IS NULL`).bind(result.id,time,id).run()
        return
      }
    } else {
      code = 'provider_'+response.status
      if (response.status < 500 && response.status !== 429 && response.status !== 409 && response.status !== 408) {
        await finish('permanent_failure',code,time)
        return
      }
      backoff = retrySeconds(response.headers.get('Retry-After'),time)
    }
  } catch {
    // The same idempotency key and payload are required if the provider received the request.
  }
  const next = time + Math.max(backoff, Math.min(3600,60*2**Math.min(job.attempts,6))+Math.floor(Math.random()*30))
  const retry = next < Math.min(job.expires_at,(job.first_attempt_at??time)+23*3600)
  await finish(retry ? 'queued' : 'permanent_failure',retry ? code : 'reconcile_required:'+code,next)
}

export async function webhook(request: Request, env: Env, time: number) {
  const secret = env.EMAIL_WEBHOOK_SECRET
  if (!secret?.startsWith('whsec_')) return new Response(null,{status:404})
  const id = request.headers.get('svix-id')
  const stamp = request.headers.get('svix-timestamp')
  const signatures = request.headers.get('svix-signature')
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !stamp || !/^\d+$/.test(stamp) ||
      Math.abs(time-Number(stamp))>300 || !signatures || signatures.length>2048) return new Response(null,{status:401})
  const raw = await body(request,65536)
  const probes = await Promise.all(signatures.split(' ').filter(s=>s.startsWith('v1,')).map(async s => {
    try { return await verifyMac(unb64(secret.slice(6)),id+'.'+stamp+'.'+raw,s.slice(3)) }
    catch { return false }
  }))
  if (!probes.some(Boolean)) return new Response(null,{status:401})
  let event
  try { event=JSON.parse(raw) } catch { return new Response(null,{status:400}) }
  if (!['email.delivered','email.bounced','email.complained'].includes(event?.type)) return new Response(null,{status:204})
  if (typeof event.data?.email_id !== 'string') return new Response(null,{status:400})
  const job = await env.DB.prepare(`SELECT id,0 AS administrator FROM email_jobs WHERE provider_id=?
    UNION ALL SELECT id,1 AS administrator FROM admin_email_jobs WHERE provider_id=? LIMIT 1`)
    .bind(event.data.email_id,event.data.email_id).first<{id:string;administrator:number}>()
  // The provider may deliver a webhook before the send handler records acceptance.
  if (!job) return new Response(null,{status:503})
  const occurred = typeof event.created_at === 'string' ? Math.floor(Date.parse(event.created_at)/1000) : time
  const events = job.administrator ? 'admin_email_events' : 'provider_events'
  await env.DB.prepare(`INSERT INTO ${events}(provider_event_id,job_id,type,occurred_at,received_at)
    VALUES(?,?,?,?,?) ON CONFLICT(provider_event_id) DO NOTHING`).bind(id,job.id,event.type,Number.isFinite(occurred)?occurred:time,time).run()
  return new Response(null,{status:204})
}
