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
      const response = await fetch(form.action, {
        method: form.dataset.method,
        headers: {'Content-Type':'application/json','X-CSRF-Token':csrf},
        body: JSON.stringify(input)
      })
      if (response.ok) {
        location.reload()
        return
      }
      const result = await response.json()
      status.textContent = result.error === 'version_conflict' ?
        'This draft changed. Reload the page before editing.' :
        'Save failed. Check the draft settings and your session.'
    } catch {
      status.textContent = 'Save failed. Check your connection and reload before retrying.'
    } finally {
      button.disabled = false
    }
  })
}
