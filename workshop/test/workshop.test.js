import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import worker from '../src/index.ts'
import { startTime } from '../src/model.ts'
import { run } from '../src/outbox.ts'
import { calendar, csv } from '../src/presentation.ts'
import { b64, mac } from '../src/security.ts'

const title = 'Synthetic workshop'
const origin = 'https://workshops-staging.self-defi.com'
const epoch = 1800000000
const meet = 'https://meet.google.com/abc-defg-hij'
const fixture = 'fixture-pilot'
const registerPath = '/api/workshops/'+fixture+'/register'
const issuer = 'https://example.cloudflareaccess.com'

function setup(t, {capacity=25, offset=100000, environment={}, adminNotifications=true} = {}) {
  const sql = new DatabaseSync(':memory:')
  t.after(()=>sql.close())
  for (const path of readdirSync(new URL('../migrations/',import.meta.url)).sort()) {
    if (adminNotifications || !/^000[56]_/.test(path)) sql.exec(readFileSync(new URL('../migrations/'+path,import.meta.url),'utf8'))
  }
  sql.prepare(`INSERT INTO workshops(id,slug,title,status,capacity,start_utc,end_utc,timezone,meet_url,approved_at,created_at,updated_at)
    VALUES(?,?,?,'published',?,?,?,'America/Phoenix',?,?,?,?)`).run(
    fixture,fixture,title,capacity,epoch+offset,epoch+offset+3000,meet,epoch,epoch,epoch)
  function statement(query, values=[]) {
    const compiled = sql.prepare(query)
    return {
      bind: (...bound) => statement(query,bound),
      first: async () => compiled.get(...values)??null,
      all: async () => ({results:compiled.all(...values)}),
      run: async () => /^SELECT\b/i.test(query) ? {results:compiled.all(...values),meta:{changes:0}} :
        ({meta:{changes:Number(compiled.run(...values).changes)}})
    }
  }
  const DB = {
    prepare: statement,
    async batch(statements) {
      sql.exec('BEGIN')
      const operations = statements.map(s=>s.run())
      try {
        const results = await Promise.all(operations)
        sql.exec('COMMIT')
        return results
      } catch(error) {
        sql.exec('ROLLBACK')
        throw error
      }
    }
  }
  const pending = []
  const ctx = {waitUntil:promise=>pending.push(promise)}
  const env = {APP_ENV:'local',APP_ORIGIN:origin, EMAIL_PROVIDER:'mock', EMAIL_FROM:'B.O.B. | Building on a Budget <bob@self-defi.com>',
    EMAIL_REPLY_TO:'bob@self-defi.com',ALLOW_LIVE_SENDS:'false',TOKEN_SIGNING_KEY:'local-test-signing',
    SUPPRESSION_HMAC_KEY:'local-test-suppression',DAILY_QUOTA:'90',MONTHLY_QUOTA:'2800',RETENTION_DAYS:'0',
    SANDBOX_URL:'https://github.com/Self-Defi/BOB-Sandbox/discussions', CONSULTATION_URL:'https://self-defi.com/consult',
    ...environment, DB}
  let time = epoch
  t.mock.method(Date,'now',()=>time*1000)
  const request = (path, init={}) => worker.fetch(new Request(origin+path,init),env,ctx)
  const submit = (email, token='local-fixture', name='Synthetic Tester', ip='192.0.2.1') => request(registerPath,{
    method:'POST',body:new URLSearchParams({email,full_name:name,'cf-turnstile-response':token}),
    headers:{Origin:origin,'CF-Connecting-IP':ip}
  })
  const jobs = () => sql.prepare('SELECT * FROM email_jobs ORDER BY due_at,kind').all()
  const counts = () => sql.prepare('SELECT count(*) AS count FROM registrations').get().count
  const tick = (stamp) => { time = stamp; return run(env,stamp,undefined,()=>stamp) }
  return {sql,env,request,submit,jobs,counts,tick,wait:()=>Promise.all(pending.splice(0))}
}
const session = (response) => response.headers.get('Set-Cookie').split(';')[0]

test('draft is closed and public workshop does not expose Meet',async t=>{
  const {request,submit} = setup(t)
  const draft = await request('/workshop/agentic-income-lesson-1')
  assert.match(await draft.text(),/Registration is closed/)
  const form = await request('/workshop/'+fixture)
  const markup = await form.text()
  assert.match(markup,/Full name/)
  assert.doesNotMatch(markup,/meet\.google\.com/)
  assert.equal((await submit('a@example.test','invalid')).status,400)
  assert.equal((await request('/confirmation')).status,404)
  assert.equal((await request('/calendar.ics')).status,404)
  assert.equal((await request(registerPath,{method:'POST',headers:{Origin:origin},body:new URLSearchParams({full_name:'a'.repeat(9000)})})).status,413)
})

test('final-seat and duplicate races create one receipt and one outbox',async t=>{
  const {submit,request,jobs,counts,wait} = setup(t,{capacity:1})
  const responses = await Promise.all([submit('A+test@example.test'),submit('b@example.test'),submit(' a+test@Example.test ')])
  await wait()
  assert.equal(counts(),1)
  const accepted = responses.filter(r=>r.status===303)
  assert.equal(accepted.length,1)
  assert.equal(accepted[0].headers.get('Location'),'/confirmation')
  for (const duplicate of responses.filter(r=>r.status!==303)) {
    assert.equal(duplicate.headers.get('Set-Cookie'),null)
    assert.match(await duplicate.text(),/If a seat was available/)
  }
  assert.deepEqual(jobs().map(j=>[j.kind,j.state,j.attempts]),[
    ['confirmation','accepted',1],['reminder24','queued',0],['reminder1','queued',0]
  ])
  const headers = {Cookie:session(accepted[0])}
  const receipt = await request('/confirmation',{headers})
  assert.equal(receipt.headers.get('Referrer-Policy'),'no-referrer')
  assert.match(receipt.headers.get('Cache-Control'),/no-store/)
  assert.match(await receipt.text(),new RegExp(meet))
  const file = await request('/calendar.ics',{headers})
  assert.match(await file.text(),/DTSTART:[0-9T]+Z\r\n/)
  assert.equal((await request('/confirmation?email=a@example.test')).status,404)
})

test('normalized duplicates at available capacity and rate limits',async t=>{
  const {submit,counts,wait} = setup(t)
  const results = await Promise.all([submit('Name+alias@example.test'),submit(' name+alias@EXAMPLE.test ')])
  assert.equal(results.filter(r=>r.status===303).length,1)
  assert.equal(counts(),1)
  for (let i=0;i<13;i++) assert.equal((await submit('a@example.test','bad')).status,400)
  assert.equal((await submit('a@example.test')).status,429)
  await wait()
})

test('cron sends around 24h and 1h, honors pause, and sends follow-up only when held',async t=>{
  const {sql,submit,jobs,wait,tick} = setup(t)
  await submit('a@example.test')
  await wait()
  const start = epoch+100000
  await tick(start-86400+60)
  sql.exec("UPDATE workshops SET automation_paused=1 WHERE id='fixture-pilot'")
  await tick(start-3600+60)
  assert.equal(jobs().find(j=>j.kind==='reminder1').state,'queued')
  sql.exec("UPDATE workshops SET automation_paused=0 WHERE id='fixture-pilot'")
  await tick(start-3600+120)
  await tick(start+3100)
  assert.equal(jobs().length,3)
  sql.prepare("UPDATE workshops SET status='held',updated_at=? WHERE id=?").run(start+3100,fixture)
  await tick(start+3100)
  assert(jobs().every(j=>j.state==='accepted'))
})

test('late registration skips passed windows and a delayed cron suppresses stale jobs',async t=>{
  const {submit,jobs,wait,tick} = setup(t,{offset:4000})
  await submit('a@example.test')
  await wait()
  assert.deepEqual(jobs().map(j=>j.kind),['confirmation','reminder1'])
  await tick(epoch+1001)
  assert.equal(jobs()[1].state,'suppressed')
})

test('reschedule updates private receipt and replaces jobs, cancellation retains calendar UID',async t=>{
  const {request,sql,submit,jobs,wait,tick} = setup(t)
  const accepted = await submit('a@example.test')
  const headers = {Cookie:session(accepted)}
  await wait()
  const first = await (await request('/calendar.ics',{headers})).text()
  const uid = /^UID:.*$/m.exec(first)[0]
  sql.prepare('UPDATE workshops SET schedule_revision=1,start_utc=?,end_utc=?,updated_at=? WHERE id=?')
    .run(epoch+200000,epoch+203000,epoch+10,fixture)
  await tick(epoch+11)
  const updated = await (await request('/calendar.ics',{headers})).text()
  assert(updated.includes(uid))
  assert.match(updated,/SEQUENCE:1/)
  assert.equal(jobs().filter(j=>j.kind.startsWith('reminder') && j.state==='suppressed').length,2)
  assert.equal(jobs().filter(j=>j.kind==='reschedule' && j.state==='accepted').length,1)
  sql.prepare("UPDATE workshops SET status='cancelled',schedule_revision=2,updated_at=? WHERE id=?").run(epoch+20,fixture)
  await tick(epoch+21)
  const cancellation = await (await request('/calendar.ics',{headers})).text()
  assert(cancellation.includes(uid))
  assert.match(cancellation,/STATUS:CANCELLED/)
  assert.match(cancellation,/SEQUENCE:2/)
  assert.doesNotMatch(cancellation,/meet\.google\.com/)
  assert.equal(jobs().filter(j=>j.kind==='cancellation' && j.state==='accepted').length,1)
})

test('unlinkable public opt-out GET is read-only and signed POST suppresses remaining jobs',async t=>{
  const {request,sql,env,submit,jobs,wait,tick} = setup(t)
  await submit('a@example.test')
  await wait()
  const id = sql.prepare('SELECT id FROM registrations').get().id
  const token = id+'.'+await mac(env.TOKEN_SIGNING_KEY,'unsubscribe:'+id)
  assert.equal((await request('/unsubscribe')).status,200)
  assert.equal(jobs()[1].state,'queued')
  assert.equal((await request('/unsubscribe',{
    method:'POST',headers:{Origin:origin},body:new URLSearchParams({token})
  })).status,200)
  await tick(epoch+100000-86400)
  assert.equal(jobs()[1].state,'suppressed')
})

test('signed webhook is replay safe and late delivery cannot clear bounce suppression',async t=>{
  const key = 'synthetic-webhook-key'
  const {request,sql,env,submit,counts,jobs,wait} = setup(t,{environment:{EMAIL_WEBHOOK_SECRET:'whsec_'+btoa(key)}})
  await submit('a@example.test')
  await wait()
  const provider = jobs()[0].provider_id
  async function event(id,type) {
    const raw = JSON.stringify({type,data:{email_id:provider},created_at:new Date(epoch*1000).toISOString()})
    const signature = await mac(key,id+'.'+epoch+'.'+raw)
    return request('/webhooks/email',{method:'POST',body:raw,headers:{
      'svix-id':id,'svix-timestamp':String(epoch),'svix-signature':'v1,'+signature
    }})
  }
  assert.equal((await event('evt_bounce','email.bounced')).status,204)
  assert.equal((await event('evt_bounce','email.bounced')).status,204)
  assert.equal((await event('evt_delivered','email.delivered')).status,204)
  assert.equal((await request('/webhooks/email',{method:'POST',body:'{}'})).status,401)
  assert.equal(jobs()[0].state,'bounced')
  assert.equal(sql.prepare('SELECT count(*) count FROM suppressions').get().count,1)
  assert.equal(sql.prepare('SELECT count(*) count FROM provider_events').get().count,2)
  assert.equal(counts(),1)
  assert(env.EMAIL_WEBHOOK_SECRET.startsWith('whsec_'))
})

test('staging provider retries 429 and 5xx, reuses payload after timeout, and expires uncertain leases',async t=>{
  const {sql,submit,jobs,wait,tick} = setup(t,{environment:{
    APP_ENV:'staging', EMAIL_PROVIDER:'resend', ALLOW_LIVE_SENDS:'true',
    ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',ADMIN_EMAILS:'operator@example.test',
    TURNSTILE_SITE_KEY:'synthetic',TURNSTILE_SECRET_KEY:'synthetic',RESEND_API_KEY:'synthetic',
    EMAIL_WEBHOOK_SECRET:'synthetic',GITHUB_SIGNUP_VIDEO_URL:'https://example.test/video',
    TEST_RECIPIENT_ALLOWLIST:'a@example.test'
  }})
  const sends = []
  const outcomes = [429,503,'timeout',200]
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if (url.includes('/siteverify')) return Response.json({success:true,hostname:new URL(origin).hostname,action:'workshop_register'})
    sends.push([init.headers['Idempotency-Key'],init.body])
    const outcome = outcomes.shift()
    if (outcome==='timeout') throw new Error('timeout')
    return outcome===200?Response.json({id:'provider-1'}):new Response(null,{status:outcome,headers:{'Retry-After':'120'}})
  })
  assert.equal((await submit('a@example.test')).status,303)
  await wait()
  assert(jobs()[0].next_attempt_at>=epoch+120)
  await tick(jobs()[0].next_attempt_at)
  await tick(jobs()[0].next_attempt_at)
  assert.equal(jobs()[0].last_error_code,'network_uncertain')
  await tick(jobs()[0].next_attempt_at)
  assert.equal(jobs()[0].state,'accepted')
  assert.equal(sends.length,4)
  assert(sends.every(s=>JSON.stringify(s)===JSON.stringify(sends[0])))
  const reminder = jobs()[1]
  sql.prepare("UPDATE email_jobs SET state='leased',lease_expires_at=?,first_attempt_at=? WHERE id=?")
    .run(reminder.due_at-1,reminder.due_at-86400,reminder.id)
  await tick(reminder.due_at)
  assert.equal(jobs()[1].last_error_code,'reconcile_required')
})

test('Access denies absent, spoofed and expired tokens and audits authorized CSV exports',async t=>{
  const {request,sql,submit,wait,tick,counts} = setup(t,{environment:{
    ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',ADMIN_EMAILS:'operator@example.test'
  }})
  const keys = await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',hash:'SHA-256',modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1])},true,['sign','verify'])
  const jwk = await crypto.subtle.exportKey('jwk',keys.publicKey)
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,issuer+'/cdn-cgi/access/certs')
    assert.equal(options.redirect,'manual')
    return Response.json({keys:[{...jwk,kid:'key'}]})
  })
  const part = x=>b64(new TextEncoder().encode(JSON.stringify(x)))
  async function token(exp, spoof=false, overrides={}) {
    const data = part({alg:'RS256',kid:'key'})+'.'+part({iss:issuer,aud:['audience'],email:'operator@example.test',exp,...overrides})
    const sign = spoof ? new Uint8Array([0]) : new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',keys.privateKey,new TextEncoder().encode(data)))
    return {'Cf-Access-Jwt-Assertion':data+'.'+b64(sign)}
  }
  assert.equal((await request('/admin')).status,403)
  assert.equal((await request('/admin',{headers:{'Cf-Access-Authenticated-User-Email':'operator@example.test'}})).status,403)
  assert.equal((await request('/admin',{headers:await token(epoch+100,true)})).status,403)
  assert.equal((await request('/admin',{headers:await token(epoch-1)})).status,403)
  for (const claims of [{aud:['wrong']}, {iss:'https://different.cloudflareaccess.com'},
    {email:'other@example.test'}, {nbf:epoch+1}, {iat:epoch+31}]) {
    assert.equal((await request('/admin',{headers:await token(epoch+100,false,claims)})).status,403)
  }
  const headers=await token(epoch+100)
  const browserCookie = 'CF_Authorization='+headers['Cf-Access-Jwt-Assertion']
  assert.equal((await request('/admin',{headers:{Cookie:browserCookie}})).status,200)
  assert.equal((await request('/admin',{headers:{Cookie:browserCookie,'Cf-Access-Jwt-Assertion':'invalid'}})).status,403)
  const admin=await request('/admin',{headers})
  assert.equal(admin.status,200)
  await submit('a@example.test','local-fixture','=1+1')
  await wait()
  await tick(epoch)
  const overview=await request('/api/admin/workshops/'+fixture,{headers})
  const detail=await overview.json()
  assert.equal(detail.registration_count,1)
  assert.equal(detail.administrator_notifications[0].state,'accepted')
  assert.match(await (await request('/admin',{headers})).text(),/Administrator notification delivery/)
  const result=await request('/api/admin/workshops/'+fixture+'/export.csv',{headers})
  assert.equal(result.status,200)
  assert.match(await result.text(),/"'=1\+1"/)
  const url='/api/admin/workshops/'+fixture+'/actions'
  const form=JSON.stringify({version:0,confirm:true,action:'pause'})
  const init={method:'POST',headers:{...headers,Origin:origin, 'Content-Type':'application/json'},body:form}
  assert.equal((await request(url,init)).status,403)
  init.headers.Cookie=session(admin)
  init.headers['X-CSRF-Token']=admin.headers.get('X-CSRF-Token')
  assert.equal((await request(url,init)).status,200)
  assert.equal((await request(url,init)).status,409)
  assert.deepEqual(sql.prepare('SELECT action FROM admin_audit ORDER BY rowid').all().map(x=>x.action),['export','pause'])
  const act=(input)=>request(url,{...init,body:JSON.stringify(input)})
  assert.equal((await act({version:1,confirm:true,action:'resume'})).status,200)
  assert.equal((await act({version:2,confirm:true,action:'pause_registration'})).status,200)
  assert.match(await (await request('/workshop/'+fixture)).text(),/Registration is closed/)
  assert.equal(sql.prepare('SELECT automation_paused FROM workshops WHERE id=?').get(fixture).automation_paused,0)
  assert.equal((await act({version:3,confirm:true,action:'resume_registration'})).status,200)
  assert.equal((await act({version:4,confirm:false,action:'meeting',meet_url:'https://meet.google.com/xyz-abcd-xyz'})).status,409)
  assert.equal((await act({version:4,confirm:true,action:'meeting',meet_url:'https://meet.google.com/xyz-abcd-xyz'})).status,200)
  assert.equal(sql.prepare("SELECT count(*) n FROM email_jobs WHERE kind='reschedule'").get().n,1)
  const protectedPage=await (await request('/admin',{headers})).text()
  assert(protectedPage.includes('Launch Google Meet') && protectedPage.includes('Copy meeting link'))
  assert.match(protectedPage,/xyz-abcd-xyz/)
  assert.doesNotMatch(await (await request('/workshop/'+fixture)).text(),/xyz-abcd-xyz/)
  assert.doesNotMatch(await (await request('/api/admin/workshops/'+fixture)).text(),/xyz-abcd-xyz/)
  const normal=sql.prepare("SELECT id FROM registrations WHERE email_key='a@example.test'").get().id
  assert.equal((await act({version:5,confirm:true,action:'remove_test',registration_id:normal})).status,409)
  assert.equal((await submit('selfdefi.bob@gmail.com')).status,303)
  await wait()
  const synthetic=sql.prepare("SELECT id FROM registrations WHERE email_key='selfdefi.bob@gmail.com'").get().id
  assert.equal((await act({version:5,confirm:true,action:'capacity',capacity:1})).status,409)
  assert.equal((await act({version:5,confirm:true,action:'remove_test',registration_id:synthetic})).status,200)
  assert.equal(counts(),2)
  assert.equal(sql.prepare('SELECT removed_at FROM registrations WHERE id=?').get(synthetic).removed_at,epoch)
  assert.equal(sql.prepare('SELECT state FROM admin_email_jobs WHERE registration_id=?').get(synthetic).state,'suppressed')
  assert.equal((await act({version:5,confirm:true,action:'capacity',capacity:1})).status,200)
  assert.doesNotMatch(await (await request('/admin',{headers})).text(),/selfdefi\.bob@gmail\.com/)
  assert.equal((await submit('full@example.test')).headers.get('Set-Cookie'),null)
})

test('calendar escapes and folds Unicode and DST requires the correct offset',()=>{
  assert.equal(startTime('2027-03-14T02:30-05:00','America/New_York'),null)
  assert.equal(startTime('2027-11-07T01:30','America/New_York'),null)
  const a=startTime('2027-11-07T01:30-04:00','America/New_York')
  const b=startTime('2027-11-07T01:30-05:00','America/New_York')
  assert.equal(b-a,3600)
  const content=calendar({id:'test',title:'é'.repeat(80)+',a;b\nc',start_utc:a,end_utc:a+3000,
    status:'published',schedule_revision:2,meet_url:meet},a)
  assert(content.split('\r\n').every(line=>Buffer.byteLength(line)<=75))
  assert.match(content.replace(/\r\n /g,''),/\\,a\\;b\\nc/)
  assert.equal(csv('=1'),'"\'=1"')
})

test('quota exhaustion surfaces a reason and only defers jobs with time left',async t=>{
  const {submit,jobs,wait,tick} = setup(t,{environment:{DAILY_QUOTA:'1'}})
  await submit('a@example.test')
  await wait()
  await submit('b@example.test','local-fixture','Synthetic B')
  await wait()
  const deferred=jobs().find(j=>j.last_error_code==='daily_quota')
  assert.equal(deferred.state,'queued')
  await tick(deferred.next_attempt_at)
  assert.equal(jobs().find(j=>j.id===deferred.id).state,'accepted')
  await tick(epoch+100000-3600)
  assert(jobs().some(j=>j.kind==='reminder1' && j.state==='permanent_failure' && j.last_error_code==='daily_quota'))
})

test('production stays closed with incomplete configuration and staging verifies Turnstile claim fields',async t=>{
  const {env,request,submit,counts}=setup(t,{environment:{
    APP_ENV:'production',EMAIL_PROVIDER:'resend',ALLOW_LIVE_SENDS:'false',
    ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',ADMIN_EMAILS:'operator@example.test',
    TURNSTILE_SITE_KEY:'site-fixture',TURNSTILE_SECRET_KEY:'secret-fixture',
    TEST_RECIPIENT_ALLOWLIST:'a@example.test'
  }})
  assert.match(await (await submit('a@example.test')).text(),/Registration is closed/)
  env.APP_ENV='staging'
  env.EMAIL_PROVIDER='mock'
  let claims={success:true,hostname:'different.example.test',action:'workshop_register'}
  t.mock.method(globalThis,'fetch',async ()=>Response.json(claims))
  assert.equal((await submit('a@example.test')).status,400)
  claims={success:true,hostname:new URL(origin).hostname,action:'wrong_action'}
  assert.equal((await submit('a@example.test')).status,400)
  claims.action='workshop_register'
  const disallowed=await submit('b@example.test')
  assert.equal(disallowed.headers.get('Set-Cookie'),null)
  assert.equal(counts(),0)
  assert.match(await (await request('/workshop/'+fixture)).text(),/Synthetic testing only/)
})

test('follow-up copy and sender are available in HTML and plain text',async t=>{
  const {message}=await import('../src/presentation.ts')
  const {env,sql}=setup(t)
  const w=sql.prepare('SELECT * FROM workshops WHERE id=?').get(fixture)
  const mail=message(env,w,{kind:'followup',email_original:'a@example.test'},origin+'/unsubscribe#fixture',epoch)
  assert.equal(mail.from,'B.O.B. | Building on a Budget <bob@self-defi.com>')
  assert.equal(mail.reply_to,'bob@self-defi.com')
  for (const part of [mail.text,mail.html]) {
    assert.match(part,/one measurable outcome/)
    assert.match(part,/BOB-Sandbox\/discussions/)
    assert.match(part,/Consultation contact/)
    assert.match(part,/Building on a Budget/)
    assert.doesNotMatch(part,/abc-defg-hij/)
  }
})

test('a late scheduled invocation evaluates reminder eligibility at wall-clock time',async t=>{
  const {env,submit,jobs,wait} = setup(t,{offset:4000})
  await submit('a@example.test')
  await wait()
  await run(env,epoch+400,undefined,()=>epoch+1001)
  assert.equal(jobs().find(j=>j.kind==='reminder1').state,'suppressed')
})

test('cron bounds a reminder burst and drains the remainder before expiry',async t=>{
  const {jobs,submit,tick,wait} = setup(t,{offset:4000})
  for (let index=0; index<6; index++) {
    assert.equal((await submit('tester'+index+'@example.test')).status,303)
    await wait()
  }
  await tick(epoch+400)
  const reminders = () => jobs().filter(job=>job.kind==='reminder1' && job.state==='accepted').length
  assert.equal(reminders(),4)
  await tick(epoch+460)
  assert.equal(reminders(),6)
})

test('native form policy preserves same-origin POST and rejected registrations render HTML',async t=>{
  const {env,request,submit,jobs,counts,wait} = setup(t,{environment:{
    APP_ENV:'staging',ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',
    ADMIN_EMAILS:'operator@example.test',TURNSTILE_SITE_KEY:'site-fixture',
    TURNSTILE_SECRET_KEY:'secret-fixture',TEST_RECIPIENT_ALLOWLIST:'a@example.test'
  }})
  let validChallenge=false
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(url,'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    assert.equal(init.redirect,'manual')
    assert.equal(init.body.get('secret'),'secret-fixture')
    return Response.json({success:validChallenge,hostname:new URL(origin).hostname,action:'workshop_register'})
  })
  const form=await request('/workshop/'+fixture)
  assert.equal(form.headers.get('Referrer-Policy'),'same-origin')
  assert.match(await form.text(),new RegExp('action="'+registerPath+'"'))
  for(const source of [null,'null','https://other.example.test']){
    const headers=source===null?{}:{Origin:source}
    const denial=await request(registerPath,{method:'POST',headers,
      body:new URLSearchParams({full_name:'Synthetic Tester',email:'a@example.test'})})
    assert.equal(denial.status,403)
    assert.match(denial.headers.get('Content-Type'),/^text\/html/)
    assert.equal(denial.headers.get('Referrer-Policy'),'no-referrer')
    assert.match(await denial.text(),/Register|Registration/)
  }
  const oversized=await request(registerPath,{method:'POST',headers:{Origin:origin},
    body:new URLSearchParams({full_name:'x'.repeat(9000)})})
  assert.equal(oversized.status,413)
  assert.match(oversized.headers.get('Content-Type'),/^text\/html/)
  assert.equal((await submit('a@example.test','challenge')).status,400)
  assert.equal(counts(),0)
  validChallenge=true
  assert.equal((await submit('other@example.test','challenge')).headers.get('Set-Cookie'),null)
  assert.equal(counts(),0)
  const saved=await submit('a@example.test','challenge')
  assert.equal(saved.status,303)
  assert.equal(saved.headers.get('Location'),'/confirmation')
  assert.match(saved.headers.get('Set-Cookie'),/^__Host-bob-receipt=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Strict/)
  await wait()
  const receipt=await request('/confirmation',{headers:{Cookie:session(saved)}})
  assert.equal(receipt.status,200)
  assert.equal(receipt.headers.get('Referrer-Policy'),'no-referrer')
  assert.match(await receipt.text(),/Registration confirmed/)
  assert.equal((await request('/confirmation')).status,404)
  assert.equal((await submit('A@example.test','challenge')).headers.get('Set-Cookie'),null)
  assert.equal(counts(),1)
  assert.deepEqual(jobs().filter(j=>j.kind==='confirmation').map(j=>j.state),['accepted'])
  assert.equal(env.ALLOW_LIVE_SENDS,'false')
})

test('staging records only bounded rejection codes and offers a fresh form',async t=>{
  const {request,submit,sql,counts,wait}=setup(t,{environment:{
    APP_ENV:'staging',ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',ADMIN_EMAILS:'operator@example.test',
    TURNSTILE_SITE_KEY:'site-fixture',TURNSTILE_SECRET_KEY:'secret-fixture',
    TEST_RECIPIENT_ALLOWLIST:'a@example.test'
  }})
  const valid={success:true,hostname:new URL(origin).hostname,action:'workshop_register'}
  let reply=()=>Response.json(valid)
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(url,'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    assert.equal(init.redirect,'manual')
    return reply()
  })
  const checks=[
    ['name',()=>submit('a@example.test','private-token',''),400,/Check your name/],
    ['email',()=>submit('invalid','private-token'),400,/Check your email address/],
    ['content_type',()=>request(registerPath,{method:'POST',headers:{Origin:origin},body:'text'}),400,/Unsupported submission/],
    ['challenge_missing',()=>submit('a@example.test',''),400,/Complete the security check/],
    ['challenge_expired_or_replayed',()=>{reply=()=>Response.json({success:false,'error-codes':['timeout-or-duplicate']});return submit('a@example.test','private-token')},400,/Security check expired/],
    ['challenge_secret_invalid',()=>{reply=()=>Response.json({success:false,'error-codes':['invalid-input-secret']});return submit('a@example.test','private-token')},503,/Security check could not be verified/],
    ['challenge_hostname',()=>{reply=()=>Response.json({...valid,hostname:'foreign.example.test'});return submit('a@example.test','private-token')},400,/Security check could not be verified/],
    ['challenge_action',()=>{reply=()=>Response.json({...valid,action:'different'});return submit('a@example.test','private-token')},400,/Security check could not be verified/],
    ['challenge_redirect',()=>{reply=()=>new Response(null,{status:307,headers:{Location:'https://unexpected.example.test'}});return submit('a@example.test','private-token')},503,/Security check could not be verified/],
    ['challenge_http_error',()=>{reply=()=>new Response(null,{status:503});return submit('a@example.test','private-token')},503,/Security check could not be verified/],
    ['challenge_provider_rejected',()=>{reply=()=>Response.json({success:false,'error-codes':['private-token']});return submit('a@example.test','private-token')},400,/Security check could not be verified/],
    ['staging_recipient',()=>{reply=()=>Response.json(valid);return submit('other@example.test','private-token')},403,/Test registration details required/],
  ]
  for(const [reason,run,expected,heading] of checks) {
    const response=await run()
    assert.equal(response.status,expected,reason)
    const html=await response.text()
    assert.match(html,heading)
    assert.match(html,/Open a fresh registration form/)
    assert.doesNotMatch(html,/private-token|secret-fixture|a@example\.test/)
    await wait()
    assert.equal(sql.prepare('SELECT count FROM registration_diagnostics WHERE reason=?').get(reason)?.count,1,reason)
  }
  assert.equal(counts(),0)
  const rows=sql.prepare('SELECT * FROM registration_diagnostics').all()
  assert.deepEqual(Object.keys(rows[0]),['minute','reason','count'])
  assert.equal(rows.length,checks.length)
  assert.doesNotMatch(JSON.stringify(rows),/private-token|secret-fixture|example\.test/)
})

test('Resend redirects are never followed and terminal outcomes preserve a safe reason',async t=>{
  const {submit,jobs,wait} = setup(t,{environment:{
    APP_ENV:'staging', EMAIL_PROVIDER:'resend', ALLOW_LIVE_SENDS:'true',
    ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',ADMIN_EMAILS:'operator@example.test',
    TURNSTILE_SITE_KEY:'synthetic',TURNSTILE_SECRET_KEY:'synthetic',RESEND_API_KEY:'synthetic',
    EMAIL_WEBHOOK_SECRET:'synthetic',GITHUB_SIGNUP_VIDEO_URL:'https://example.test/video',
    TEST_RECIPIENT_ALLOWLIST:'a@example.test,b@example.test'
  }})
  const responses = [
    new Response('sensitive provider body',{status:307,headers:{Location:'https://other.example.test/'}}),
    new Response('sensitive provider body',{status:503,headers:{'Retry-After':'864000'}})
  ]
  const sends = []
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if (url.includes('/siteverify')) return Response.json({success:true,hostname:new URL(origin).hostname,action:'workshop_register'})
    assert.equal(url,'https://api.resend.com/emails')
    assert.equal(init.redirect,'manual')
    sends.push(init.headers['Idempotency-Key'])
    return responses.shift()
  })
  for (const email of ['a@example.test','b@example.test']) {
    assert.equal((await submit(email)).status,303)
    await wait()
  }
  const confirmations = jobs().filter(job=>job.kind==='confirmation')
  assert.equal(sends.length,2)
  assert(confirmations.every(job=>job.state==='permanent_failure' && job.attempts===1 && !job.provider_id))
  assert.deepEqual(confirmations.map(job=>job.last_error_code).sort(),[
    'reconcile_required:provider_307','reconcile_required:provider_503'
  ])
})

test('admin notification migration has no backfill and queues once with seat counts at commit',async t=>{
  const {sql,submit,counts,wait} = setup(t,{adminNotifications:false,capacity:3})
  assert.equal((await submit('prior@example.test')).status,303)
  await wait()
  for (const name of ['0005_admin_notifications.sql','0006_admin_dashboard.sql']) {
    sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'))
  }
  const admin = () => sql.prepare('SELECT active_registrations,remaining_seats FROM admin_email_jobs ORDER BY active_registrations').all()
  assert.equal(admin().length,0)
  const results = await Promise.all([submit('new@example.test'),submit('NEW@example.test'),submit('third@example.test')])
  assert.equal(results.filter(r=>r.status===303).length,2)
  await wait()
  assert.equal(counts(),3)
  assert.deepEqual(admin().map(r=>[r.active_registrations,r.remaining_seats]),[[2,1],[3,0]])
})

test('admin notification retries with one stable payload after opt-out and tracks signed delivery separately',async t=>{
  const secret='isolated-admin-webhook-fixture'
  const {sql,env,request,submit,wait,tick,jobs} = setup(t,{environment:{
    APP_ENV:'staging', EMAIL_PROVIDER:'resend', ALLOW_LIVE_SENDS:'true',
    ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:'audience',ADMIN_EMAILS:'operator@example.test',
    TURNSTILE_SITE_KEY:'synthetic',TURNSTILE_SECRET_KEY:'synthetic',RESEND_API_KEY:'synthetic',
    EMAIL_WEBHOOK_SECRET:'whsec_'+btoa(secret),GITHUB_SIGNUP_VIDEO_URL:'https://example.test/video',
    TEST_RECIPIENT_ALLOWLIST:'a@example.test,selfdefi.bob@gmail.com'
  }})
  const adminRequests=[]
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if (url.includes('/siteverify')) return Response.json({success:true,hostname:new URL(origin).hostname,action:'workshop_register'})
    const payload=JSON.parse(init.body)
    if (payload.subject!=='B.O.B. — New Workshop Registration') return new Response(null,{status:422})
    adminRequests.push({key:init.headers['Idempotency-Key'],payload})
    return adminRequests.length===1 ? new Response(null,{status:503}) : Response.json({id:'admin-provider-1'})
  })
  assert.equal((await submit('a@example.test','synthetic','Synthetic <Tester>')).status,303)
  await wait()
  assert.equal(jobs()[0].state,'permanent_failure')
  const {id}=sql.prepare('SELECT id FROM registrations').get()
  const token=id+'.'+await mac(env.TOKEN_SIGNING_KEY,'unsubscribe:'+id)
  await request('/unsubscribe',{method:'POST',headers:{Origin:origin},body:new URLSearchParams({token})})
  assert.equal(jobs().find(j=>j.kind==='reminder24').state,'suppressed')
  const notification=()=>sql.prepare('SELECT * FROM admin_email_jobs').get()
  await tick(epoch+1)
  assert.equal(notification().state,'queued')
  const secondAttempt=notification().next_attempt_at
  await tick(secondAttempt)
  assert.equal(notification().state,'accepted')
  assert.equal(notification().attempts,2)
  assert.deepEqual(adminRequests[0],adminRequests[1])
  const {payload}=adminRequests[0]
  assert.deepEqual(payload.to,['selfdefi.bob@gmail.com'])
  assert.equal(payload.from,'B.O.B. | Building on a Budget <bob@self-defi.com>')
  assert.match(payload.text,/Synthetic <Tester>/)
  assert.match(payload.text,/a@example.test/)
  assert.match(payload.text,/Total active registrations: 1/)
  assert.match(payload.text,/Remaining available seats: 24/)
  assert.match(payload.text,/MST/)
  assert.match(payload.html,/Synthetic &lt;Tester&gt;/)
  assert(payload.html.includes(origin+'/admin'))
  assert(!payload.text.includes('meet.google.com'))
  const event=JSON.stringify({type:'email.delivered',data:{email_id:'admin-provider-1'}})
  const signature=await mac(secret,'admin_event.'+secondAttempt+'.'+event)
  const headers={'svix-id':'admin_event','svix-timestamp':String(secondAttempt),'svix-signature':'v1,'+signature}
  for(let i=0;i<2;i++) assert.equal((await request('/webhooks/email',{method:'POST',headers,body:event})).status,204)
  assert.equal(notification().state,'delivered')
  assert.equal(sql.prepare('SELECT count(*) AS n FROM admin_email_events').get().n,1)
  assert.equal(sql.prepare('SELECT count(*) AS n FROM provider_events').get().n,0)
})
