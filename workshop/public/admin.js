const csrf = document.querySelector('#admin-csrf').value
for (const form of document.querySelectorAll('form[data-method]')) {
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const status = form.querySelector('[role="status"]')
    const button = form.querySelector('button')
    const input = Object.fromEntries(new FormData(form))
    if (form.dataset.method === 'PATCH') {
      input.version = Number(input.version)
      input.capacity = Number(input.capacity)
      input.reminder_drift_seconds = Number(input.reminder_drift_seconds)
      if (!input.start) {
        delete input.start
        delete input.timezone
      }
      if (!input.meet_url) delete input.meet_url
    }
    button.disabled = true
    status.textContent = 'Saving…'
    try {
      const response = await fetch(form.getAttribute('action'), {
        method: form.dataset.method,
        headers: {'Content-Type':'application/json','X-CSRF-Token':csrf},
        body: JSON.stringify(input)
      })
      if (response.ok) {
        location.reload()
        return
      }
      const result = await response.json()
      const errors = {
        version_conflict: 'This workshop changed. Reload before editing.',
        capacity_below_registrations_or_changed: 'Capacity must cover all active registrations. Reload to see the current count.',
        internal_test_only_or_busy: 'Only eligible internal test registrations can be removed. Try again after any send finishes.',
        private_calendar_confirmation_required: 'Confirm the private organizer calendar has been reconciled.',
        invalid_schedule: 'Check the future start time, UTC offset, and timezone.',
        invalid_meeting: 'Enter a valid Google Meet URL.',
        workshop_not_ended: 'The workshop has not ended.',
        csrf: 'This session expired. Reload and try again.'
      }
      status.textContent = errors[result.error] || 'Save failed. Check the settings and your session.'
    } catch {
      status.textContent = 'Save failed. Check your connection and reload before retrying.'
    } finally {
      button.disabled = false
    }
  })
}

const search = document.querySelector('[data-participant-search]')
if (search) {
  const rows = Array.from(document.querySelectorAll('[data-participant]'))
  const status = document.querySelector('[data-search-status]')
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase()
    for (const row of rows) row.hidden = !row.cells[0].textContent.toLowerCase().includes(query)
    status.textContent = rows.filter(row => !row.hidden).length + ' matching registrations'
  })
}

const copy = document.querySelector('[data-copy-meet]')
if (copy) {
  const status = document.querySelector('[data-copy-status]')
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(copy.dataset.copyMeet)
      status.textContent = 'Meeting link copied.'
    } catch {
      status.textContent = 'Copy the displayed link manually.'
    }
  })
}
