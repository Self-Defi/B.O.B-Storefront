import { meet } from './model.ts'
import type { Env, Workshop } from './model.ts'

interface CalendarEvent {
  id: string
  conferenceData?: {
    createRequest?: { status?: { statusCode?: string } }
    entryPoints?: Array<{ entryPointType: string; uri: string }>
  }
}
export async function organizerConference(env: Env, w: Workshop) {
  if (!env.GOOGLE_CALENDAR_ID || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET ||
    !env.GOOGLE_REFRESH_TOKEN || !w.organizer_event_id || !w.conference_request_id ||
    w.start_utc === null || w.end_utc === null || w.organizer_calendar_id !== env.GOOGLE_CALENDAR_ID) throw new Error('calendar_config')
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(8000), body:new URLSearchParams({
      client_id:env.GOOGLE_CLIENT_ID, client_secret:env.GOOGLE_CLIENT_SECRET,
      refresh_token:env.GOOGLE_REFRESH_TOKEN, grant_type:'refresh_token'
    })
  })
  if (!tokenResponse.ok) throw new Error('calendar_auth')
  const {access_token} = await tokenResponse.json<{access_token:string}>()
  const eventUrl = 'https://www.googleapis.com/calendar/v3/calendars/'+encodeURIComponent(w.organizer_calendar_id)+'/events'
  const headers = {'Authorization':'Bearer '+access_token, 'Content-Type':'application/json'}
  const read = () => fetch(eventUrl+'/'+encodeURIComponent(w.organizer_event_id!), {
    redirect:'error', signal:AbortSignal.timeout(8000), headers
  })
  let response = await read()
  if (response.status === 404) {
    response = await fetch(eventUrl+'?conferenceDataVersion=1&sendUpdates=none', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8000), headers, body:JSON.stringify({
        id:w.organizer_event_id, summary:w.title, visibility:'private',
        start:{dateTime:new Date(w.start_utc*1000).toISOString(),timeZone:w.timezone},
        end:{dateTime:new Date(w.end_utc*1000).toISOString(),timeZone:w.timezone},
        conferenceData:{createRequest:{requestId:w.conference_request_id,conferenceSolutionKey:{type:'hangoutsMeet'}}}
      })
    })
    if (response.status === 409) response = await read()
  }
  if (!response.ok) throw new Error('calendar_event')
  const event = await response.json<CalendarEvent>()
  const link = event.conferenceData?.entryPoints?.find(p=>p.entryPointType==='video')?.uri
  if (meet(link)) return link
  if (event.conferenceData?.createRequest?.status?.statusCode === 'failure') throw new Error('calendar_conference')
  return null
}
