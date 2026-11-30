import { adminNotificationRecipient, schedule } from './model.ts'
import type { AdminNotificationJob, Env, Job, Workshop } from './model.ts'

export const html = (input: unknown) => String(input ?? '').replace(/[&<>"']/g, c =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c]!)
export function https(input?: string) {
  try { const url = new URL(input ?? ''); return url.protocol === 'https:' && !url.username && !url.password ? url.href : '' }
  catch { return '' }
}
export function page(title: string, content: string, extra: HeadersInit = {}, status = 200, challenge = false) {
  const headers = new Headers(extra)
  headers.set('Content-Type','text/html; charset=utf-8')
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(title)} | Building on a Budget</title><link rel="stylesheet" href="/style.css">${challenge ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" defer></script>' : ''}</head><body><header><img width="720" height="281" alt="B.O.B. Building on a Budget" src="/bob-wordmark.webp"></header><main><h1>${html(title)}</h1>${content}</main><footer><p>Build It. Own It. Control It.</p><p>by Self-Defi</p></footer></body></html>`,{status,headers})
}
function icsText(value: string) {
  return value.replace(/\\/g,'\\\\').replace(/\r\n|\n|\r/g,'\\n').replace(/[,;]/g,'\\$&')
}
function fold(line: string) {
  const encoder = new TextEncoder()
  let bytes = 0
  let result = ''
  for (const character of line) {
    const size = encoder.encode(character).length
    if (bytes + size > 75) {
      result += '\r\n '
      bytes = 1
    }
    result += character
    bytes += size
  }
  return result
}
export function calendar(w: Workshop, time: number) {
  const utc = (value: number) => new Date(value*1000).toISOString().replace(/[-:]/g,'').replace('.000','')
  if (w.start_utc === null || w.end_utc === null) return null
  const cancelled = w.status === 'cancelled'
  return ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Self-Defi//BOB Workshops//EN','CALSCALE:GREGORIAN',
    'METHOD:'+ (cancelled ? 'CANCEL' : 'PUBLISH'),'BEGIN:VEVENT',
    'UID:'+w.id+'@workshops.self-defi.com','SEQUENCE:'+w.schedule_revision,'DTSTAMP:'+utc(time),
    'DTSTART:'+utc(w.start_utc),'DTEND:'+utc(w.end_utc),'SUMMARY:'+icsText(w.title),
    'ORGANIZER:mailto:bob@self-defi.com','STATUS:'+(cancelled ? 'CANCELLED' : 'CONFIRMED'),
    ...(cancelled ? [] : ['DESCRIPTION:'+icsText('Join Google Meet: '+w.meet_url)]),
    'END:VEVENT','END:VCALENDAR',''].map(fold).join('\r\n')
}
const subject = {
  confirmation:'registration confirmed', reminder24:'tomorrow', reminder1:'starts in one hour',
  followup:'exercise and community', reschedule:'schedule updated', cancellation:'cancelled'
}
export function message(env: Env, w: Workshop, job: Job, optOut: string, time: number) {
  const lines = [w.title, schedule(w)+' · 50 minutes · Google Meet']
  if (job.kind === 'cancellation') lines.push('This workshop has been cancelled.')
  else if (job.kind === 'followup') {
    lines.push('Choose one recurring business problem. Describe who experiences it, map the current process, select a small LLM, open-source, or cloud workflow, and define one measurable outcome. Keep client data and credentials out of submissions.',
      'B.O.B. Sandbox Discussions: '+https(env.SANDBOX_URL),
      'General education and community participation are free. Individual implementation and personalized consultation are paid services.',
      'Consultation contact: '+(https(env.CONSULTATION_URL) || 'bob@self-defi.com'))
  } else lines.push('Join Google Meet: '+w.meet_url)
  lines.push('For workshop logistics, reply to bob@self-defi.com.', 'Opt out of workshop emails: '+optOut)
  const subjectLine = 'B.O.B. workshop '+subject[job.kind]
  const text = ['B.O.B. | Building on a Budget',subjectLine,...lines,'Build It. Own It. Control It.','by Self-Defi'].join('\n\n')
  const markup = lines.map(line => '<p>'+line.split(/(https:\/\/[^\s]+)/g).map((part,i) =>
    i%2 && https(part) ? '<a href="'+html(https(part))+'">'+html(part)+'</a>' : html(part)).join('')+'</p>').join('')
  const ics = ['confirmation','reschedule','cancellation'].includes(job.kind) ? calendar(w,time) : null
  const encoded = ics && btoa(Array.from(new TextEncoder().encode(ics), byte=>String.fromCharCode(byte)).join(''))
  return { from:env.EMAIL_FROM, reply_to:env.EMAIL_REPLY_TO, to:[job.email_original], subject:subjectLine, text,
    html:`<div style="font:16px system-ui;color:#171816;background:#f8f6f0;padding:20px"><img src="${html(env.APP_ORIGIN)}/bob-wordmark.png" width="260" alt="B.O.B. Building on a Budget"><p><strong>B.O.B. | Building on a Budget</strong></p><h1 style="font-size:22px">${html(subjectLine)}</h1>${markup}<p>Build It. Own It. Control It.<br>by Self-Defi</p></div>`,
    attachments:encoded ? [{filename:'workshop.ics',content:encoded}] : undefined }
}
export function adminNotification(env: Env, job: AdminNotificationJob) {
  const subject = 'B.O.B. — New Workshop Registration'
  const dashboard = env.APP_ORIGIN+'/admin'
  const date = new Intl.DateTimeFormat('en-US', { timeZone:'America/Phoenix', dateStyle:'long', timeStyle:'short' })
    .format(job.created_at * 1000)+' MST'
  const details = [
    ['Participant name',job.full_name],
    ['Participant email',job.email_original],
    ['Registered',date],
    ['Workshop',job.workshop_title],
    ['Total active registrations',job.active_registrations],
    ['Remaining available seats',job.remaining_seats]
  ] as const
  const text = [subject,...details.map(([label,value])=>label+': '+value),'Administrator dashboard: '+dashboard].join('\n')
  const markup = details.map(([label,value])=>'<dt><strong>'+html(label)+'</strong></dt><dd>'+html(value)+'</dd>').join('')
  return {from:env.EMAIL_FROM,reply_to:env.EMAIL_REPLY_TO,to:[adminNotificationRecipient],subject,text,
    html:'<h1>'+html(subject)+'</h1><dl>'+markup+'</dl><p><a href="'+html(dashboard)+'">Administrator dashboard</a></p>'}
}
export function csv(value: unknown) {
  const cell = String(value ?? '')
  return '"'+(/^[\s\u0000-\u001f\uFEFF]*[=+@-]|^[\t\r\n]/u.test(cell) ? "'" : '')+cell.replace(/"/g,'""')+'"'
}
