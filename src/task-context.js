const ACTIVE_TASK_KEY = 'peidian-active-task-id'
const BROWSER_CLIENT_KEY = 'peidian-browser-client-id'

export function getBrowserClientId() {
  if (typeof window === 'undefined') return ''

  try {
    const existing = window.localStorage.getItem(BROWSER_CLIENT_KEY)
    if (existing) return existing

    const clientId = createBrowserClientId()
    window.localStorage.setItem(BROWSER_CLIENT_KEY, clientId)
    return clientId
  } catch (_err) {
    return ''
  }
}

function createBrowserClientId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID()

  const bytes = new Uint8Array(16)
  window.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function getActiveTaskId() {
  if (typeof window === 'undefined') return ''
  return window.sessionStorage.getItem(ACTIVE_TASK_KEY) || ''
}

export function setActiveTaskId(taskId) {
  if (typeof window === 'undefined') return
  const value = String(taskId || '').trim()
  if (value) window.sessionStorage.setItem(ACTIVE_TASK_KEY, value)
  else window.sessionStorage.removeItem(ACTIVE_TASK_KEY)
}

export function clearActiveTaskId() {
  setActiveTaskId('')
}

export function withActiveTaskId(url) {
  const value = String(url || '')
  const taskId = getActiveTaskId()
  if (!taskId || !value.startsWith('/api/')) return value
  const parsed = new URL(value, 'http://task-context.local')
  if (!parsed.searchParams.has('taskId')) parsed.searchParams.set('taskId', taskId)
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

export function installTaskFetchContext() {
  if (typeof window === 'undefined' || window.__peidianTaskFetchInstalled) return
  const nativeFetch = window.fetch.bind(window)
  window.fetch = (input, init = {}) => {
    const rawUrl = input instanceof Request ? input.url : String(input)
    const url = new URL(rawUrl, window.location.origin)
    if (!url.pathname.startsWith('/api/')) {
      return nativeFetch(input, init)
    }

    const taskId = getActiveTaskId()
    const clientId = getBrowserClientId()
    if (taskId) url.searchParams.set('taskId', taskId)
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init.headers || {}).forEach((value, key) => headers.set(key, value))
    if (taskId) headers.set('X-Task-Id', taskId)
    if (clientId) headers.set('X-Client-Id', clientId)
    const requestInput = input instanceof Request
      ? new Request(url.toString(), input)
      : url.toString()
    return nativeFetch(requestInput, { ...init, headers })
  }
  window.__peidianTaskFetchInstalled = true
}
