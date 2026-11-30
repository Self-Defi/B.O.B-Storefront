export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  APP_ENV: string
  APP_ORIGIN: string
  ALLOW_LIVE_SENDS: string
  ACCESS_ISSUER?: string
  ACCESS_AUDIENCE?: string
  ADMIN_EMAILS?: string
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  EMAIL_FROM: string
  EMAIL_REPLY_TO: string
  EMAIL_PROVIDER: string
  EMAIL_WEBHOOK_SECRET?: string
  RESEND_API_KEY?: string
  TEST_RECIPIENT_ALLOWLIST?: string
  SANDBOX_URL: string
  GITHUB_SIGNUP_VIDEO_URL?: string
  CONSULTATION_URL?: string
  TOKEN_SIGNING_KEY?: string
  SUPPRESSION_HMAC_KEY?: string
  DAILY_QUOTA: string
  MONTHLY_QUOTA: string
  RETENTION_DAYS: string
  GOOGLE_CALENDAR_ID?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  GOOGLE_REFRESH_TOKEN?: string
}
export interface Workshop {
  id: string
  slug: string
  title: string
  status: 'draft' | 'published' | 'cancelled' | 'held'
  start_utc: number | null
  end_utc: number | null
  timezone: string
  meet_url: string | null
  automation_paused: number
  registration_paused: number
  capacity: number
  schedule_revision: number
  reminder_drift_seconds: number
  version: number
  approved_at: number | null
  organizer_calendar_id: string | null
  organizer_event_id: string | null
  conference_request_id: string | null
}
export interface Job {
  id: string
  kind: 'confirmation' | 'reminder24' | 'reminder1' | 'reschedule' | 'cancellation' | 'followup'
  workshop_id: string
  registration_id: string
  email_original: string
  email_key: string
  revision: number
  attempts: number
  first_attempt_at: number | null
  expires_at: number
}
export interface AdminNotificationJob {
  full_name: string
  email_original: string
  created_at: number
  workshop_title: string
  active_registrations: number
  remaining_seats: number
}
export const adminNotificationRecipient = 'selfdefi.bob@gmail.com'
export const title = 'Agentic Income — Lesson 1: From Problem to Opportunity'
export const consent = 'By registering, you agree to receive a confirmation, up to two reminders, schedule changes or cancellation, and one workshop follow-up. You can opt out at any time.'
export const now = () => Math.floor(Date.now()/1000)
export const normalizeEmail = (value: string) => value.trim().toLowerCase()
export const emailList = (value?: string) => (value ?? '').split(',').map(normalizeEmail).filter(Boolean)
export const uuid = () => crypto.randomUUID()
export const meet = (value: unknown): value is string => typeof value === 'string' && /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(value)
export function schedule(w: Workshop) {
  if (w.start_utc === null) return 'Date and time to be announced'
  return new Intl.DateTimeFormat('en-US', { timeZone: w.timezone, weekday: 'long', month: 'long', day: 'numeric',
    year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'shortOffset' }).format(w.start_utc * 1000) + ' · ' + w.timezone
}
export function startTime(wall: unknown, zone: unknown) {
  if (typeof wall !== 'string' || typeof zone !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(wall)) return null
  const ms = Date.parse(wall)
  if (!Number.isFinite(ms)) return null
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(ms).map(p => [p.type, p.value]))
    return wall.startsWith(parts.year+'-'+parts.month+'-'+parts.day+'T'+parts.hour+':'+parts.minute) ? ms / 1000 : null
  } catch { return null }
}
export function ready(env: Env) {
  if (!env.TOKEN_SIGNING_KEY || !env.SUPPRESSION_HMAC_KEY) return false
  if (env.APP_ENV === 'local' && env.EMAIL_PROVIDER === 'mock') return true
  if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY || !env.ACCESS_ISSUER ||
      !env.ACCESS_AUDIENCE || !emailList(env.ADMIN_EMAILS).length) return false
  if (env.APP_ENV === 'staging' && env.EMAIL_PROVIDER === 'mock') return emailList(env.TEST_RECIPIENT_ALLOWLIST).length > 0
  return ['staging','production'].includes(env.APP_ENV) && env.EMAIL_PROVIDER === 'resend' &&
    !!env.RESEND_API_KEY && !!env.EMAIL_WEBHOOK_SECRET && env.ALLOW_LIVE_SENDS === 'true' &&
    [env.CONSULTATION_URL,env.GITHUB_SIGNUP_VIDEO_URL].every(v => v && /^https:\/\/[^\s]+$/.test(v)) &&
    (env.APP_ENV === 'production' || emailList(env.TEST_RECIPIENT_ALLOWLIST).length > 0)
}
