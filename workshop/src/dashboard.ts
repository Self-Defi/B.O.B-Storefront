import { adminNotificationRecipient, emailList, meet, schedule } from './model.ts'
import type { Env, Workshop } from './model.ts'
import { html } from './presentation.ts'

export function internalEmails(env: Env) {
  return env.APP_ENV === 'staging' ? emailList(env.TEST_RECIPIENT_ALLOWLIST) : [adminNotificationRecipient]
}

type Participant = {id:string; full_name:string; email_original:string; email_key:string; created_at:number;
  confirmation:string|null; reminder24:string|null; reminder1:string|null; notification:string|null}
type Health = {queue:string; state:string; total:number; overdue:number}

export const startingTime = (stamp: number) => new Intl.DateTimeFormat('en-US',{
  timeZone:'America/Phoenix',dateStyle:'medium',timeStyle:'short'
}).format(stamp*1000)+' MST'
const stateText = (value: string | null) => value === 'permanent_failure' ? 'Failed' :
  value === 'accepted' ? 'Accepted, awaiting delivery' : value ? value[0].toUpperCase()+value.slice(1).replaceAll('_',' ') : 'Not scheduled'
const actionForm = (w: Workshop, csrf: string, action: string, fields: string, confirmation: string, button: string) =>
  `<form method="post" data-method="POST" action="/api/admin/workshops/${html(w.id)}/actions">
    <input type="hidden" name="version" value="${w.version}"><input type="hidden" name="csrf" value="${html(csrf)}">
    <input type="hidden" name="action" value="${html(action)}">${fields}
    <label class="admin-confirm"><input type="checkbox" name="confirm" value="yes" required> ${html(confirmation)}</label>
    <button>${html(button)}</button><p role="status"></p>
  </form>`
const reconcile = (w: Workshop) => w.organizer_event_id ?
  '<label class="admin-confirm"><input type="checkbox" name="calendar_reconciled" value="yes" required> I reconciled the private organizer calendar.</label>' : ''

export async function dashboard(env: Env, workshops: Workshop[], selected: string | null, csrf: string, time: number,
  create: string, editDraft: (w: Workshop) => string) {
  const w = workshops.find(row=>row.id===selected) ?? workshops.find(row=>row.status==='published') ?? workshops[0]
  const start = '<div class="admin-dashboard"><input type="hidden" id="admin-csrf" value="'+html(csrf)+'"><script src="/admin.js" defer></script>'
  const drafts = '<details class="admin-card"><summary>Create a workshop draft</summary>'+create+'</details>'
  if (!w) return start+drafts+'</div>'
  const db = env.DB
  const [people, health, events] = await db.batch([
    db.prepare(`SELECT r.id,r.full_name,r.email_original,r.email_key,r.created_at,c.state AS confirmation,
        d.state AS reminder24,h.state AS reminder1,a.state AS notification
      FROM registrations r
      LEFT JOIN email_jobs c ON c.registration_id=r.id AND c.kind='confirmation'
      LEFT JOIN email_jobs d ON d.registration_id=r.id AND d.kind='reminder24' AND d.revision=?
      LEFT JOIN email_jobs h ON h.registration_id=r.id AND h.kind='reminder1' AND h.revision=?
      LEFT JOIN admin_email_jobs a ON a.registration_id=r.id
      WHERE r.workshop_id=? AND r.removed_at IS NULL ORDER BY r.created_at DESC,r.id`).bind(w.schedule_revision,w.schedule_revision,w.id),
    db.prepare(`SELECT queue,state,count(*) AS total,
        sum(CASE WHEN state IN ('queued','leased') AND due_at<=? AND (expires_at<=? OR
          (next_attempt_at<=? AND (state='queued' OR lease_expires_at<=?))) THEN 1 ELSE 0 END) AS overdue
      FROM (SELECT 'Participant' AS queue,state,due_at,expires_at,next_attempt_at,lease_expires_at FROM email_jobs WHERE workshop_id=?
        UNION ALL SELECT 'Administrator',state,due_at,expires_at,next_attempt_at,lease_expires_at FROM admin_email_jobs WHERE workshop_id=?)
      GROUP BY queue,state`).bind(time-120,time,time-120,time,w.id,w.id),
    db.prepare(`SELECT (SELECT count(*) FROM provider_events e JOIN email_jobs j ON j.id=e.job_id
      WHERE j.workshop_id=? AND e.type='email.delivered') AS participant,
      (SELECT count(*) FROM admin_email_events e JOIN admin_email_jobs j ON j.id=e.job_id
      WHERE j.workshop_id=? AND e.type='email.delivered') AS administrator`).bind(w.id,w.id)
  ])
  const rows = people.results as Participant[]
  const group = health.results as Health[]
  const signed = events.results[0] as {participant:number;administrator:number}
  const remaining = Math.max(0,w.capacity-rows.length)
  const rate = (key: 'confirmation'|'notification') => {
    const expected = rows.filter(r=>r[key]!==null)
    const delivered = expected.filter(r=>r[key]==='delivered').length
    return expected.length ? Math.round(100*delivered/expected.length)+'% ('+delivered+'/'+expected.length+')' : 'No jobs yet'
  }
  const fields = (queue: string) => {
    const list = group.filter(r=>r.queue===queue)
    const count = (state: string) => list.find(r=>r.state===state)?.total??0
    return [count('delivered'),count('queued'),count('leased'),count('accepted'),count('permanent_failure'),
      count('bounced'),count('complained'),count('suppressed'),list.reduce((n,r)=>n+r.overdue,0)]
  }
  const eligible = internalEmails(env)
  const table = rows.map(r=>{
    const removable = /^synthetic(?: |$)/i.test(r.full_name) && eligible.includes(r.email_key)
    const remove = removable ? '<details><summary>Remove test entry</summary>'+actionForm(w,csrf,'remove_test',
      '<input type="hidden" name="registration_id" value="'+html(r.id)+'">',
      'Remove this internal test entry, release its seat and suppress its unsent emails.','Remove test entry')+'</details>' : ''
    return `<tr data-participant><td data-label="Participant"><strong>${html(r.full_name)}</strong><br>${html(r.email_original)}</td>
      <td data-label="Registered">${html(startingTime(r.created_at))}</td>
      <td data-label="Confirmation">${html(stateText(r.confirmation))}</td>
      <td data-label="Reminders">24 h: ${html(stateText(r.reminder24))}<br>1 h: ${html(stateText(r.reminder1))}</td>
      <td data-label="Admin notice">${html(stateText(r.notification))}${remove}</td></tr>`
  }).join('')
  const controls = w.status==='published' ?
    actionForm(w,csrf,w.registration_paused?'resume_registration':'pause_registration','',
      w.registration_paused?'Reopen registration.':'Close registration temporarily. Scheduled emails will continue.',
      w.registration_paused?'Resume registration':'Pause registration')+
    actionForm(w,csrf,'capacity',`<label>Capacity <input name="capacity" type="number" min="${Math.max(1,rows.length)}" max="100" value="${w.capacity}" required></label>`,
      'Save the new capacity.','Update capacity')+
    actionForm(w,csrf,'reschedule',`<label>New start with UTC offset <input name="start" placeholder="YYYY-MM-DDThh:mm±hh:mm" required></label>
      <label>IANA timezone <input name="timezone" value="${html(w.timezone)}" required></label>${reconcile(w)}`,
      'Change the schedule and queue updates for eligible participants.','Reschedule workshop')+
    actionForm(w,csrf,'cancel',reconcile(w),'Cancel registration and queue cancellation notices.','Cancel workshop')+
    (w.end_utc!==null && w.end_utc<=time ? actionForm(w,csrf,'held','','Release the automated follow-up.','Mark workshop completed') :
      '<p>Completion becomes available after the scheduled end.</p>') :
    w.status==='draft' ? editDraft(w)+actionForm(w,csrf,'publish','','Open registration for this workshop.','Publish registration') : ''
  const meeting = meet(w.meet_url) ? `<p class="admin-meet-url">${html(w.meet_url)}</p>
    <div class="admin-actions"><a class="admin-button" href="${html(w.meet_url)}" target="_blank" rel="noopener noreferrer">Launch Google Meet</a>
    <button type="button" data-copy-meet="${html(w.meet_url)}">Copy meeting link</button><span data-copy-status role="status"></span></div>` :
    '<p>No organizer-supplied meeting link is configured.</p>'
  const editMeeting = ['published','draft'].includes(w.status) ? '<details><summary>Edit meeting link</summary>'+
    actionForm(w,csrf,'meeting',`<label>Google Meet URL <input name="meet_url" type="url" value="${html(w.meet_url)}" required></label>`+reconcile(w),
      w.status==='published'?'Change the published meeting link and queue updates for eligible participants.':'Save the organizer-approved meeting link.',
      'Save meeting link')+'</details>' : ''
  return start+(workshops.length>1?'<nav class="admin-switch" aria-label="Workshops">'+workshops.map(x=>
    '<a href="/admin?workshop='+encodeURIComponent(x.id)+'"'+(x.id===w.id?' aria-current="page"':'')+'>'+html(x.title)+'</a>').join('')+'</nav>':'')+
    `<section class="admin-card"><h2>${html(w.title)}</h2><p><strong>${html(w.status==='held'?'Completed':stateText(w.status))}</strong>
      ${w.registration_paused||w.automation_paused?' · Registration paused':''}</p><p>${html(schedule(w))} · 50 minutes</p>
      <div class="admin-meet"><h3>Google Meet</h3>${meeting}${editMeeting}</div></section>
    <section class="admin-card"><h2>Overview</h2><div class="admin-metrics">
      <div><strong>${rows.length}</strong><span>Active registrations</span></div>
      <div><strong>${remaining}</strong><span>Seats remaining</span></div>
      <div><strong>${html(rate('confirmation'))}</strong><span>Participant confirmation delivery</span></div>
      <div><strong>${html(rate('notification'))}</strong><span>Administrator notification delivery</span></div>
    </div><label for="admin-capacity">Capacity · ${rows.length} of ${w.capacity}</label><progress id="admin-capacity" value="${rows.length}" max="${w.capacity}"></progress></section>
    <section class="admin-card"><h2>Participants</h2><div class="admin-actions">
      <label>Search name or email <input type="search" data-participant-search autocomplete="off"></label>
      <a href="/api/admin/workshops/${html(w.id)}/export.csv">Export CSV</a></div>
      <p data-search-status role="status">${rows.length?rows.length+' active registrations':'No active registrations'}</p>
      ${rows.length?`<table class="admin-people"><thead><tr><th>Participant</th><th>Registered (MST)</th><th>Confirmation</th><th>Reminders</th><th>Admin notice</th></tr></thead><tbody>${table}</tbody></table>`:''}
    </section>
    <section class="admin-card"><h2>Automation health</h2><div class="admin-metrics">
    ${['Participant','Administrator'].map(queue=>`<div><h3>${queue} queue</h3><dl>${fields(queue).map((count,i)=>
      '<dt>'+['Delivered','Queued','In progress','Accepted','Failed','Bounced','Complained','Suppressed','Overdue'][i]+'</dt><dd>'+count+'</dd>').join('')}</dl></div>`).join('')}
    </div><p>Signed delivery events · Participant ${signed.participant} · Administrator ${signed.administrator}</p></section>
    ${controls?'<section class="admin-card"><h2>Workshop controls</h2><div class="admin-controls">'+controls+'</div></section>':''}${drafts}</div>`
}
