import { admin, body, cookie, hash, mac, randomToken, sameOrigin, secretBytes, turnstile, verifyMac } from './security.ts'
import { consent, emailList, meet, normalizeEmail, now, ready, schedule, uuid } from './model.ts'
import type { Env, Workshop } from './model.ts'
import { calendar, html, https, page } from './presentation.ts'
import { confirmationRun, run, webhook } from './outbox.ts'
import { manage } from './admin.ts'

const draftSlug = 'agentic-income-lesson-1'
const generic = () => page('Registration request received','<p>If a seat was available and your registration was accepted, check your inbox for workshop details.</p>')
const closed = (w: Workshop) => page(w.title,'<p>'+ (w.status==='cancelled'?'This workshop has been cancelled.':'Registration is closed.') +'</p><p>'+html(w.status==='draft' ? 'Date and time to be announced' : schedule(w))+' · 50 minutes · Google Meet</p>')
const open = (w: Workshop, env: Env, time: number) => w.status==='published' && w.approved_at!==null && !w.automation_paused && !w.registration_paused && (env.APP_ENV==='production' || w.slug!==draftSlug) &&
  w.start_utc!==null && w.start_utc>time && meet(w.meet_url) && ready(env)
const missing = () => page('Page unavailable','<p>Return to the workshop page for current information.</p>',{},404)
const allowedAssets = new Set(['/style.css','/unsubscribe.js','/admin.js','/bob-wordmark.webp','/bob-wordmark.png'])

function form(w: Workshop, env: Env) {
  const video = https(env.GITHUB_SIGNUP_VIDEO_URL)
  const local = env.APP_ENV === 'local'
  const widget = local ? '<input type="hidden" name="cf-turnstile-response" value="local-fixture">' :
    '<div class="cf-turnstile" data-sitekey="'+html(env.TURNSTILE_SITE_KEY)+'" data-action="workshop_register" data-size="compact"></div>'
  return page(w.title,`<p>${html(schedule(w))} · 50 minutes · Google Meet</p>${env.APP_ENV==='production'?'':'<p><strong>Synthetic testing only</strong></p>'}
    <h2>Before the workshop</h2><ul><li>Laptop or desktop computer</li><li>Reliable internet</li><li>Access to an appropriate LLM</li><li>Free GitHub account</li></ul>
    <details><summary>New to GitHub?</summary><p>${video?'<a href="'+html(video)+'">Create a GitHub Account in 2 Minutes (signup at 0:27)</a> · ':''}<a href="https://github.com/signup">GitHub signup</a> · <a href="https://docs.github.com/en/get-started/start-your-journey/creating-an-account-on-github">GitHub’s written guide</a></p></details>
    <form method="post" action="/api/workshops/${html(w.slug)}/register"><label for="full-name">Full name</label><input id="full-name" name="full_name" autocomplete="name" maxlength="120" required>
    <label for="email">Email address</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required>
    <p>${consent}</p>${widget}<button>Register</button></form>`,{'Referrer-Policy':'same-origin'},200,!local)
}

async function register(request: Request, env: Env, ctx: ExecutionContext, w: Workshop, time: number) {
  const db = env.DB
  const record = (reason: string) => {
    if (env.APP_ENV !== 'staging') return
    const minute = Math.floor(time / 60) * 60
    ctx.waitUntil(db.batch([
      db.prepare('DELETE FROM registration_diagnostics WHERE minute < ?').bind(minute - 86400),
      db.prepare(`INSERT INTO registration_diagnostics(minute,reason,count) VALUES(?,?,1)
        ON CONFLICT(minute,reason) DO UPDATE SET count=count+1`).bind(minute,reason)
    ]).catch(() => undefined))
  }
  const reject = (reason: string, title: string, message: string, status=400, headers: HeadersInit={}) => {
    record(reason)
    return page(title,'<p>'+html(message)+'</p><p><a href="/workshop/'+html(w.slug)+'">Open a fresh registration form</a></p>',headers,status)
  }
  if (!open(w,env,time)) {
    record('registration_closed')
    return closed(w)
  }
  if (!sameOrigin(request,env)) return reject('origin','Registration could not be verified',
    'Open the workshop registration page again and resubmit the form.',403)
  const contentType = request.headers.get('Content-Type')?.split(';',1)[0].trim().toLowerCase()
  if (contentType !== 'application/x-www-form-urlencoded') return reject('content_type','Unsupported submission',
    'Submit your registration using the workshop form.')
  if (!request.body) return reject('body_missing','Empty submission','Return to the workshop form and enter your details.')
  let raw: string
  try { raw = await body(request) }
  catch (error) {
    if (!(error instanceof Response) || error.status !== 413) return reject('body_read','Could not read your submission','Please try again.',503)
    return reject('body_too_large','Registration submission is too large','Return to the workshop form and try again.',413)
  }
  const data = new URLSearchParams(raw)
  if (['full_name','email','cf-turnstile-response'].some(field=>data.getAll(field).length>1))
    return reject('duplicate_fields','Could not read your submission','Return to the workshop form and try again.')
  const name = data.get('full_name')?.trim() ?? ''
  const email = data.get('email')?.trim() ?? ''
  const emailKey = normalizeEmail(email)
  if (!name || name.length>120 || /[\u0000-\u001f\u007f]/.test(name))
    return reject('name','Check your name','Enter your full name, up to 120 characters.')
  if (email.length>254 || !/^[^\s@<>,";]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email))
    return reject('email','Check your email address','Enter a valid email address.')
  const bucketWindow = Math.floor(time/600)
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local'
  const bucket = await mac(env.SUPPRESSION_HMAC_KEY!, 'rate:'+w.id+':'+bucketWindow+':'+ip)
  const limit = await db.prepare(`INSERT INTO rate_limits(bucket,attempts,expires_at) VALUES(?,1,?)
    ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 WHERE attempts<15 RETURNING attempts`).bind(bucket,(bucketWindow+1)*600).first()
  if (!limit) return reject('rate_limit','Try again later','Wait ten minutes before trying another submission.',429,{'Retry-After':'600'})
  const challenge = await turnstile(request,env,data.get('cf-turnstile-response')??'')
  if (challenge) {
    if (challenge==='challenge_expired_or_replayed') return reject(challenge,'Security check expired',
      'Complete a new security check before submitting again.')
    if (['challenge_missing','challenge_provider_missing_token','challenge_invalid','challenge_too_long'].includes(challenge))
      return reject(challenge,'Complete the security check','Complete the security check on the form and wait for it to succeed before registering.')
    const unavailable = ['challenge_secret_missing','challenge_secret_invalid','challenge_redirect','challenge_http_error',
      'challenge_invalid_response','challenge_provider_bad_request','challenge_provider_error','challenge_timeout','challenge_network_error'].includes(challenge)
    return reject(challenge,'Security check could not be verified',
      'Open a fresh form and complete the security check again. If it still fails, contact the workshop organizer.',unavailable?503:400)
  }
  if (env.APP_ENV==='staging' && (!/^synthetic\b/i.test(name) || !emailList(env.TEST_RECIPIENT_ALLOWLIST).includes(emailKey))) {
    return reject(!/^synthetic\b/i.test(name)?'staging_name':'staging_recipient','Test registration details required',
      'This preview only accepts an authorized test email and a name starting with Synthetic.',403)
  }
  const secret = randomToken()
  const registration = uuid()
  const result = await db.prepare(`INSERT INTO registrations(id,workshop_id,full_name,email_original,email_key,
      consent_version,consent_at,receipt_hash,receipt_expires_at,created_at,email_hmac)
    SELECT ?,?,?,?,?,?,?,?,?,?,? FROM workshops WHERE id=? AND version=?
    ON CONFLICT(workshop_id,email_key) DO NOTHING`).bind(
    registration,w.id,name,email,emailKey,'2026-11-28-v1',time,await hash(secret),time+3600,time,
    await mac(env.SUPPRESSION_HMAC_KEY!,'email:'+emailKey),w.id,w.version).run()
  if (!result.meta.changes) {
    record('registration_not_created')
    return generic()
  }
  ctx.waitUntil(confirmationRun(env,time,registration).catch(() => undefined))
  return new Response(null,{status:303,headers:{
    Location:'/confirmation','Set-Cookie':'__Host-bob-receipt='+secret+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600'
  }})
}
async function receipt(request: Request, env: Env, time: number, route: string) {
  const token = cookie(request,'__Host-bob-receipt')
  if (!token || !/^[\w-]{43}$/.test(token)) return missing()
  const w = await env.DB.prepare(`SELECT w.* FROM workshops w JOIN registrations r ON r.workshop_id=w.id
    WHERE r.receipt_hash=? AND r.receipt_expires_at>? AND r.removed_at IS NULL`).bind(await hash(token),time).first<Workshop>()
  if (!w || w.status==='draft') return missing()
  if (route==='/calendar.ics') {
    const ics = calendar(w,time)
    return ics ? new Response(ics,{headers:{'Content-Type':'text/calendar; charset=utf-8','Content-Disposition':'attachment; filename="workshop.ics"'}}) : missing()
  }
  if (w.status==='cancelled') return closed(w)
  return page('Registration confirmed',`<h2>${html(w.title)}</h2><p>${html(schedule(w))} · 50 minutes · Google Meet</p>
    <p><a href="${html(w.meet_url)}">Join Google Meet</a> · <a href="/calendar.ics">Add to calendar</a></p><p>For logistics, email <a href="mailto:bob@self-defi.com">bob@self-defi.com</a>.</p>`)
}
async function unsubscribe(request: Request, env: Env, time: number) {
  const contact = '<p>For workshop logistics, email <a href="mailto:bob@self-defi.com">bob@self-defi.com</a>.</p>'
  if (request.method==='GET') return page('Opt out of workshop emails',contact+'<form method="post" action="/unsubscribe"><input type="hidden" name="token"><button disabled>Confirm opt-out</button></form><script src="/unsubscribe.js" defer></script>')
  if (!sameOrigin(request,env) || !env.TOKEN_SIGNING_KEY) return new Response(null,{status:403})
  const token = new URLSearchParams(await body(request)).get('token') ?? ''
  if (!/^[a-f0-9-]{36}\.[\w-]{43}$/.test(token)) return missing()
  const [id,signature] = token.split('.')
  if (!await verifyMac(secretBytes(env.TOKEN_SIGNING_KEY),'unsubscribe:'+id,signature)) return missing()
  await env.DB.prepare('UPDATE registrations SET opt_out_at=coalesce(opt_out_at,?) WHERE id=?').bind(time,id).run()
  return page('Opt-out recorded',contact)
}
async function route(request: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(request.url)
  const method = request.method
  const time = now()
  if (url.origin !== env.APP_ORIGIN) return new Response(null,{status:421})
  if (allowedAssets.has(url.pathname) && ['GET','HEAD'].includes(method)) return env.ASSETS.fetch(request)
  const path = url.pathname
  if (path==='/' && method==='GET') return new Response(null,{status:302,headers:{Location:'/workshop/'+draftSlug}})
  if (path==='/admin' || path.startsWith('/api/admin/')) {
    const actor = await admin(request,env)
    if (actor) return manage(request,env,actor,time)
    return path === '/admin'
      ? page('Administrator access denied','<p>Sign in with the authorized B.O.B. administrator account and try again.</p><p><a href="/cdn-cgi/access/logout">Sign out of Cloudflare Access</a></p>',{},403)
      : Response.json({error:'access_denied'},{status:403})
  }
  if (path==='/webhooks/email' && method==='POST') return webhook(request,env,time)
  if (path==='/unsubscribe' && ['GET','POST'].includes(method)) return unsubscribe(request,env,time)
  if (['/confirmation','/calendar.ics'].includes(path) && method==='GET') return receipt(request,env,time,path)
  const get = method==='GET' && /^\/workshop\/([a-z0-9-]{3,80})$/.exec(path)
  const post = method==='POST' && /^\/api\/workshops\/([a-z0-9-]{3,80})\/register$/.exec(path)
  const match = get || post
  if (!match) return missing()
  const w = await env.DB.prepare('SELECT * FROM workshops WHERE slug=?').bind(match[1]).first<Workshop>()
  if (!w) return missing()
  if (post) return register(request,env,ctx,w,time)
  return open(w,env,time) ? form(w,env) : closed(w)
}
export default {
  async fetch(request,env,ctx) {
    let response: Response
    try { response = await route(request,env,ctx) }
    catch (error) { response = error instanceof Response ? error : page('Temporarily unavailable','<p>Please try again later.</p>',{},503) }
    const headers = new Headers(response.headers)
    headers.set('Cache-Control','no-store, private')
    if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy','no-referrer')
    headers.set('X-Robots-Tag','noindex, nofollow, noarchive')
    headers.set('X-Content-Type-Options','nosniff')
    headers.set('Content-Security-Policy',"default-src 'none'; style-src 'self'; connect-src 'self' https://challenges.cloudflare.com; img-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    return new Response(response.body,{status:response.status,headers})
  },
  async scheduled(controller,env) { await run(env,Math.floor(controller.scheduledTime/1000)) }
} satisfies ExportedHandler<Env>
