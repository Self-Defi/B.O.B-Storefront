const token = location.hash.slice(1)
history.replaceState(null, '', location.pathname)
const field = document.querySelector('[name="token"]')
const button = document.querySelector('button')
if (/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(token)) {
  field.value = token
  button.disabled = false
}
