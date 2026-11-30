import { meet, ready, startTime, title, uuid } from './model.ts'
import type { Env, Workshop } from './model.ts'
import { body, cookie, mac, sameOrigin, secretBytes, verifyMac } from './security.ts'
import { csv, html, page } from './presentation.ts'
import { dashboard, internalEmails } from './dashboard.ts'
import { organizerConference } from './google.ts'

const json = (x: unknown, status = 200) => Response.json(x,{status})
const createForm = `<form method="post" data-method="POST" action="/api/admin/workshops"><label>Draft slug <input name="slug" pattern="[a-z0-9-]{3,80}" required></label><label>Title <input name="title" maxlength="200" value="${html(title)}" required></label><button>Create draft</button><p role="status"></p></form>`
const editForm = (w: Workshop) => `<form method="post" data-method="PATCH" action="/api/admin/workshops/${html(w.id)}"><input type="hidden" name="version" value="${w.version}"><label>Capacity <input name="capacity" type="number" min="1" max="100" value="${w.capacity}" required></label><label>Reminder tolerance in seconds <input name="reminder_drift_seconds" type="number" min="60" max="1800" value="${w.reminder_drift_seconds}" required></label>${w.organizer_event_id?'':`<label>Start with UTC offset <input name="start" placeholder="YYYY-MM-DDThh:mm±hh:mm"></label><label>IANA timezone <input name="timezone" value="${html(w.timezone)}"></label><label>Host-supplied Meet URL <input type="url" name="meet_url" value="${html(w.meet_url)}"></label>`}<button>Save draft</button><p role="status"></p></form>`
const publicFields = 'id,slug,title,status,timezone,start_utc,end_utc,meet_url,capacity,reminder_drift_seconds,schedule_revision,automation_paused,registration_paused,approved_at,version,organizer_calendar_id,organizer_event_id,conference_request_id'
const participants = `SELECT r.id,r.full_name,r.email_original,r.created_at,r.opt_out_at,r.consent_at,r.consent_version,
  j.kind,j.state,j.revision,j.attempts,j.next_attempt_at,j.last_error_code,j.provider_id,j.accepted_at,j.delivered_at,a.state AS admin_notification_status
  FROM registrations r LEFT JOIN email_jobs j ON r.id=j.registration_id
  LEFT JOIN admin_email_jobs a ON a.registration_id=r.id
  WHERE r.workshop_id=? AND r.removed_at IS NULL ORDER BY r.created_at,r.id,j.revision,j.due_at LIMIT ? OFFSET ?`

export async function manage(request: Request, env: Env, actor: string, time: number) {
  const url = new URL(request.url)
  const db = env.DB
  const csrfSecret = env.TOKEN_SIGNING_KEY
  if (!csrfSecret) return json({error:'configuration_required'},503)
  const csrfValue = 'csrf:'+actor+':'+Math.floor(time/3600)
  const csrf = await mac(csrfSecret,csrfValue)
  if (url.pathname === '/admin' && request.method === 'GET') {
    const listing = await db.prepare('SELECT '+publicFields+' FROM workshops ORDER BY created_at DESC LIMIT 50').all<Workshop>()
    return page('Workshop administration',await dashboard(env,listing.results,url.searchParams.get('workshop'),csrf,time,createForm,editForm), {
      'Referrer-Policy':'same-origin',
      'Set-Cookie':'__Host-bob-csrf='+csrf+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600',
      'X-CSRF-Token':csrf
    })
  }
  const matched = /^\/api\/admin\/workshops(?:\/([a-z0-9-]+)(\/actions|\/export\.csv)?)?$/.exec(url.pathname)
  if (!matched) return json({error:'not_found'},404)
  const [,id,suffix] = matched
  const w = id ? await db.prepare('SELECT '+publicFields+' FROM workshops WHERE id=?').bind(id).first<Workshop>() : null
  const audit = (action: string, workshop: string, revision: number, changed = false) => db.prepare(
    `INSERT INTO admin_audit(id,actor,action,workshop_id,revision,occurred_at) SELECT ?,?,?,?,?,? ${changed ? 'WHERE changes()=1' : ''}`)
    .bind(uuid(),actor,action,workshop,revision,time)
  if (request.method === 'GET' && w) {
    if (suffix === '/actions') return json({error:'not_found'},404)
    const offset = Math.max(0,Math.min(100000,Number(url.searchParams.get('offset'))||0))
    const rows = await db.prepare(participants).bind(id,suffix?10000:200,suffix?0:Math.floor(offset)).all<Record<string,unknown>>()
    if (!suffix) {
      const count = await db.prepare('SELECT count(*) AS count FROM registrations WHERE workshop_id=? AND removed_at IS NULL').bind(w.id).first<{count:number}>()
      const notifications = await db.prepare(`SELECT registration_id,state,attempts,next_attempt_at,last_error_code,provider_id,accepted_at,delivered_at
        FROM admin_email_jobs WHERE workshop_id=? ORDER BY due_at DESC,id LIMIT 100`).bind(w.id).all()
      return json({workshop:w, registration_count:count?.count??0, rows:rows.results,
        administrator_notifications:notifications.results, offset, next_offset:rows.results.length===200?Math.floor(offset)+200:null})
    }
    if (suffix === '/export.csv') {
      await audit('export',w.id,w.schedule_revision).run()
      const fields = ['id','full_name','email_original','created_at','opt_out_at','consent_at','consent_version','kind','state','revision','attempts','next_attempt_at','last_error_code','provider_id','accepted_at','delivered_at','admin_notification_status']
      return new Response([fields.join(','),...rows.results.map(row=>fields.map(key=>csv(row[key])).join(','))].join('\r\n'),{
        headers:{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="workshop.csv"'}
      })
    }
  }
  if (!['POST','PATCH'].includes(request.method)) return json({error:'not_found'},404)
  if (!sameOrigin(request,env)) return json({error:'origin'},403)
  const raw = await body(request)
  const browser = request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')
  let input: Record<string,unknown>
  try { input = browser ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw) }
  catch { return json({error:'invalid_body'},400) }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return json({error:'invalid_body'},400)
  const supplied = request.headers.get('X-CSRF-Token') ?? input.csrf
  if (typeof supplied !== 'string' || !/^[\w-]{43}$/.test(supplied) || cookie(request,'__Host-bob-csrf') !== supplied ||
      !await verifyMac(secretBytes(csrfSecret),csrfValue,supplied)) return json({error:'csrf'},403)
  if (!id && request.method === 'POST') {
    const slug = input.slug
    const name = input.title ?? title
    if (typeof slug !== 'string' || !/^[a-z0-9-]{3,80}$/.test(slug) || typeof name !== 'string' || !name.trim() || name.length>200)
      return json({error:'invalid_draft'},400)
    const key = uuid()
    const [created] = await db.batch([
      db.prepare('INSERT INTO workshops(id,slug,title,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(slug) DO NOTHING').bind(key,slug,name.trim(),time,time),
      audit('create',key,0,true)
    ])
    return created.meta.changes ? json({id:key,version:0},201) : json({error:'slug_conflict'},409)
  }
  if (!w) return json({error:'not_found'},404)
  if (String(input.version) !== String(w.version)) return json({error:'version_conflict'},409)
  let extraGuard = ''
  let action: string
  let sql: string
  let args: Array<string|number|null>
  let revision = w.schedule_revision
  const start = startTime(input.start,input.timezone)
  const link = input.meet_url || w.meet_url
  if (request.method === 'PATCH' && !suffix && w.status === 'draft') {
    const cap = input.capacity ?? w.capacity
    const drift = input.reminder_drift_seconds ?? w.reminder_drift_seconds
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap<1 || cap>100 ||
        typeof drift !== 'number' || !Number.isInteger(drift) || drift<60 || drift>1800 ||
        (input.start !== undefined && (start === null || start <= time)) || (link !== null && !meet(link)) ||
        (input.timezone !== undefined && input.start === undefined) ||
        (w.organizer_event_id && (input.start !== undefined || input.meet_url !== undefined))) return json({error:'invalid_configuration'},400)
    action = 'edit'
    sql = 'capacity=?,reminder_drift_seconds=?,start_utc=?,end_utc=?,timezone=?,meet_url=?'
    args = [cap,drift,start??w.start_utc,start === null ? w.end_utc : start+3000,String(input.timezone??w.timezone),link as string|null]
  } else if (request.method === 'POST' && suffix === '/actions' && (input.confirm === true || input.confirm === 'yes')) {
    action = String(input.action)
    switch (action) {
      case 'publish':
        if (w.status!=='draft' || (env.APP_ENV!=='production' && w.slug==='agentic-income-lesson-1') || !ready(env) || !w.start_utc || w.start_utc<=time || !meet(w.meet_url)) return json({error:'publish_preflight'},409)
        sql = "status='published',approved_at=?"
        args = [time]
        break
      case 'pause':
      case 'resume':
        sql = 'automation_paused=?'
        args = [action==='pause'?1:0]
        break
      case 'pause_registration':
      case 'resume_registration':
        if (w.status!=='published') return json({error:'not_published'},409)
        sql = 'registration_paused=?'
        args = [action==='pause_registration'?1:0]
        break
      case 'capacity': {
        const raw = input.capacity
        const cap = typeof raw === 'number' || (typeof raw === 'string' && /^\d{1,3}$/.test(raw)) ? Number(raw) : 0
        if (w.status!=='published' || !Number.isInteger(cap) || cap<1 || cap>100) return json({error:'invalid_capacity'},400)
        sql = 'capacity=?'
        args = [cap]
        extraGuard = ' AND (SELECT count(*) FROM registrations WHERE workshop_id=workshops.id AND removed_at IS NULL)<='+cap
        break
      }
      case 'meeting':
        if (!meet(input.meet_url) || !['draft','published'].includes(w.status)) return json({error:'invalid_meeting'},400)
        if (input.meet_url===w.meet_url) return json({id:w.id,version:w.version,revision})
        if (w.organizer_event_id && input.calendar_reconciled !== true && input.calendar_reconciled !== 'yes') return json({error:'private_calendar_confirmation_required'},409)
        if (w.status==='published' && (!w.start_utc || w.start_utc<=time)) return json({error:'invalid_schedule'},409)
        if (w.status==='published') revision++
        sql = 'meet_url=?,schedule_revision=?'
        args = [input.meet_url,revision]
        break
      case 'remove_test': {
        const id = input.registration_id
        if (typeof id !== 'string' || !/^[a-z0-9-]{1,100}$/.test(id)) return json({error:'invalid_registration'},400)
        const eligible = internalEmails(env)
        if (!eligible.length) return json({error:'internal_test_only'},403)
        const [removed] = await db.batch([
          db.prepare(`UPDATE registrations SET removed_at=? WHERE id=? AND workshop_id=? AND removed_at IS NULL
            AND (lower(full_name)='synthetic' OR lower(full_name) LIKE 'synthetic %')
            AND email_key IN (${eligible.map(()=>'?').join(',')})
            AND EXISTS(SELECT 1 FROM workshops WHERE id=? AND version=?)
            AND NOT EXISTS(SELECT 1 FROM email_jobs WHERE registration_id=registrations.id AND state='leased')
            AND NOT EXISTS(SELECT 1 FROM admin_email_jobs WHERE registration_id=registrations.id AND state='leased')`)
            .bind(time,id,w.id,...eligible,w.id,w.version),
          audit('remove_test',w.id,revision,true)
        ])
        return removed.meta.changes ? (browser ? new Response(null,{status:303,headers:{Location:'/admin?workshop='+encodeURIComponent(w.id)}}) :
          json({removed:true})) : json({error:'internal_test_only_or_busy'},409)
      }
      case 'held':
        if (w.status!=='published' || !w.end_utc || w.end_utc>time) return json({error:'workshop_not_ended'},409)
        sql = "status='held'"
        args = []
        break
      case 'cancel':
        if (w.organizer_event_id && input.calendar_reconciled !== true && input.calendar_reconciled !== 'yes') return json({error:'private_calendar_confirmation_required'},409)
        if (w.status!=='published') return json({error:'not_published'},409)
        sql = "status='cancelled',schedule_revision=?"
        args = [++revision]
        break
      case 'reschedule':
        if (w.organizer_event_id && input.calendar_reconciled !== true && input.calendar_reconciled !== 'yes') return json({error:'private_calendar_confirmation_required'},409)
        if (w.status!=='published' || start===null || start<=time || !meet(link))
          return json({error:'invalid_schedule'},409)
        sql = 'start_utc=?,end_utc=?,timezone=?,meet_url=?,schedule_revision=?'
        args = [start,start+3000,String(input.timezone),link,++revision]
        break
      case 'conference': {
        if (w.status!=='draft' || !w.start_utc || !env.GOOGLE_CALENDAR_ID || !env.GOOGLE_CLIENT_ID ||
            !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) return json({error:'calendar_preflight'},409)
        if (!w.organizer_event_id) {
          sql = 'organizer_calendar_id=?,organizer_event_id=?,conference_request_id=?'
          args = [env.GOOGLE_CALENDAR_ID,uuid().replace(/-/g,''),uuid()]
          break
        }
        let conference
        try { conference = await organizerConference(env,w) }
        catch { return json({error:'calendar_unavailable'},502) }
        if (!conference) return browser
          ? page('Conference pending','<p>Return to <a href="/admin">workshop administration</a> and select Create or check private Meet again.</p>',{},202)
          : json({status:'conference_pending',version:w.version},202)
        sql = 'meet_url=?'
        args = [conference]
        break
      }
      default: return json({error:'unknown_action'},400)
    }
  } else return json({error:'invalid_transition'},409)
  const [result] = await db.batch([
    db.prepare('UPDATE workshops SET '+sql+',updated_at=?,version=version+1 WHERE id=? AND version=?'+extraGuard).bind(...args,time,w.id,w.version),
    audit(action,w.id,revision,true)
  ])
  if (!result.meta.changes) return json({error:extraGuard?'capacity_below_registrations_or_changed':'version_conflict'},409)
  if (browser) return new Response(null,{status:303,headers:{Location:'/admin?workshop='+encodeURIComponent(w.id)}})
  return json({id:w.id,version:w.version+1,revision})
}
