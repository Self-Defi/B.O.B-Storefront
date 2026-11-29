import { emailList, normalizeEmail, now } from './model.ts'
import type { Env } from './model.ts'

const encoder = new TextEncoder()
export const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
export const unb64 = (text: string) => Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')), ch => ch.charCodeAt(0))
const key = (secret: BufferSource) => crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign','verify'])
export const hash = async (value: string) => b64(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(value))))
export const mac = async (secret: string, value: string) => b64(new Uint8Array(await crypto.subtle.sign('HMAC',await key(encoder.encode(secret)),encoder.encode(value))))
export const verifyMac = async (secret: BufferSource, value: string, signature: string) =>
  crypto.subtle.verify('HMAC', await key(secret), unb64(signature), encoder.encode(value))
export const secretBytes = (secret: string) => encoder.encode(secret)
export const randomToken = () => b64(crypto.getRandomValues(new Uint8Array(32)))
export const cookie = (request: Request, name: string) =>
  request.headers.get('Cookie')?.split(/;\s*/).find(item => item.startsWith(name+'='))?.slice(name.length+1)
export function sameOrigin(request: Request, env: Env) {
  return request.headers.get('Origin') === env.APP_ORIGIN
}
export async function body(request: Request, limit = 8192) {
  if (Number(request.headers.get('Content-Length')) > limit || !request.body) throw new Response('Invalid body', {status: 413})
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let result = ''
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) return result + decoder.decode()
    size += chunk.value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new Response('Invalid body', {status: 413})
    }
    result += decoder.decode(chunk.value, {stream:true})
  }
}
export async function admin(request: Request, env: Env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion') ?? cookie(request,'CF_Authorization')
  if (!token || token.length > 8192 || !env.ACCESS_ISSUER || !env.ACCESS_AUDIENCE) return null
  try {
    const issuer = new URL(env.ACCESS_ISSUER)
    if (issuer.origin !== env.ACCESS_ISSUER || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer.origin)) return null
    const pieces = token.split('.')
    if (pieces.length !== 3 || pieces.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null
    const [h,p,s] = pieces
    const decode = (part: string) => JSON.parse(new TextDecoder().decode(unb64(part)))
    const header = decode(h)
    const claims = decode(p)
    const time = now()
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 128 || claims.iss !== issuer.origin ||
      !Array.isArray(claims.aud) || !claims.aud.includes(env.ACCESS_AUDIENCE) ||
      !Number.isInteger(claims.exp) || claims.exp <= time ||
      (claims.iat !== undefined && (!Number.isInteger(claims.iat) || claims.iat > time + 30)) ||
      (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > time)) ||
      typeof claims.email !== 'string' || !emailList(env.ADMIN_EMAILS).includes(normalizeEmail(claims.email))) return null
    const response = await fetch(issuer.origin+'/cdn-cgi/access/certs', {redirect:'error', signal:AbortSignal.timeout(5000)})
    if (!response.ok) return null
    const certificates = await response.json<{keys: Array<JsonWebKey & {kid: string}>}>()
    const jwk = certificates.keys.find(k => k.kid === header.kid && k.kty === 'RSA')
    if (!jwk) return null
    const publicKey = await crypto.subtle.importKey('jwk', jwk, {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'}, false, ['verify'])
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, unb64(s), encoder.encode(h+'.'+p)) ? normalizeEmail(claims.email) : null
  } catch { return null }
}
export async function turnstile(request: Request, env: Env, value: string) {
  if (env.APP_ENV === 'local' && env.EMAIL_PROVIDER === 'mock') return value === 'local-fixture'
  if (!value || value.length > 2048 || !env.TURNSTILE_SECRET_KEY) return false
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method:'POST', body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:value}),
      redirect:'error', signal:AbortSignal.timeout(5000)
    })
    if (!response.ok) return false
    const result = await response.json<{success:boolean; hostname:string; action:string}>()
    return result.success === true && result.hostname === new URL(request.url).hostname && result.action === 'workshop_register'
  } catch { return false }
}
