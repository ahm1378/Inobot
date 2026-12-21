'use strict'

// Rakazo v0.32.0 browser RPC, not its public bot API. Only the browser's
// same-origin session can resolve a screen. Nothing is sent to the host page.
const byId = id => document.getElementById(id)
const screenBox = byId('screen')
const notice = byId('notice')
const statusText = byId('status')
const login = byId('open')
const retry = byId('retry')
const mode = byId('mode')
const denied = Symbol('denied')
let botId = ''
let timer, controller, frame, streamExpiry, started, currentComputer, currentSpace
let previewUntil = 0

function reset() {
  frame = null
  screenBox.replaceChildren()
  mode.hidden = true
}

function show(message, action = '', tryAgain = false) {
  reset()
  notice.hidden = false
  statusText.textContent = message
  login.hidden = !action
  login.textContent = action
  retry.hidden = !tryAgain
}

function display(label) {
  notice.hidden = true
  mode.textContent = label
  mode.hidden = false
}

function selectedSpace() {
  try { return localStorage.getItem('rakazo:space-id') || '' }
  catch { return '' }
}

// POST /rpc/computer/{status,screenUrl,preview} uses the oRPC JSON envelope.
// No boot, takeover, heartbeat, keyboard, clipboard or control requests.
async function rpc(method, extra, signal) {
  const headers = { 'content-type': 'application/json' }
  if (currentSpace) headers['x-rakazo-space-id'] = currentSpace
  const result = await fetch('/rpc/computer/' + method, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers, body: JSON.stringify({ json: { botId, ...extra } }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
  })
  if ([401, 403, 404].includes(result.status)) throw denied
  if (!result.ok) throw new Error()
  const data = await result.json()
  signal.throwIfAborted()
  return data.json
}

// Only accept Rakazo's sealed, view-only local route. Never frame a provider
// URL or an interactive session, even if returned by an otherwise valid RPC.
function streamUrl(raw) {
  if (typeof raw !== 'string') return null
  const url = new URL(raw, location.origin)
  const match = url.pathname.match(/^\/novnc\/session\/view\/(\d+)\.[a-zA-Z0-9_-]+\/(embed|vnc|vnc_lite)\.html$/)
  if (url.origin !== location.origin || url.username || url.password || url.hash || !match) return null
  const expires = Number(match[1])
  const socket = match[2] === 'embed' ? 'websockify' : url.pathname.replace(/[^/]+$/, 'websockify')
  const expected = { autoconnect: 'true', resize: 'scale', view_only: 'true', path: socket }
  if (url.searchParams.size !== 4 || Object.entries(expected).some(([k, v]) => url.searchParams.get(k) !== v)) return null
  if (!Number.isSafeInteger(expires) || expires <= Date.now() + 15000) return null
  return { href: url.href, expires }
}

function openStream(stream) {
  show('در حال اتصال به صفحه…')
  frame = document.createElement('iframe')
  frame.title = 'نمای زندهٔ رایانه'
  frame.setAttribute('sandbox', 'allow-scripts allow-pointer-lock')
  frame.referrerPolicy = 'no-referrer'
  frame.tabIndex = -1
  frame.inert = true
  frame.hidden = true
  frame.src = stream.href
  streamExpiry = stream.expires
  started = Date.now()
  screenBox.replaceChildren(frame)
}

// The sandboxed noVNC page already reports its connection state. Only use
// that state locally. A blocked or unsupported stream uses still previews.
window.addEventListener('message', event => {
  if (!frame || event.origin !== 'null' || event.source !== frame.contentWindow) return
  const state = event.data?.rakazoScreen
  if (state === 'connected') {
    frame.hidden = false
    display('زنده · فقط نمایش')
  } else if (state === 'failed' || state === 'disconnected') {
    previewUntil = Date.now() + 60000
    restart()
  }
})

async function poll() {
  controller = new AbortController()
  const { signal } = controller
  let delay = 5000
  try {
    const space = selectedSpace()
    if (space !== currentSpace) {
      currentSpace = space
      reset()
      previewUntil = 0
    }
    const status = await rpc('status', {}, signal)
    if (status?.botId !== botId) throw denied
    if (status.runsOnUserMachine) {
      return show('این کار روی دستگاه شخصی انجام می‌شود.', 'باز کردن راکازو')
    }
    if (status.state !== 'running' || !status.screenAvailable) {
      previewUntil = 0
      return show('به‌محض آماده شدن رایانه، صفحه‌اش اینجا نمایش داده می‌شود.', 'باز کردن راکازو')
    }
    if (currentComputer !== status.computerId) {
      reset()
      currentComputer = status.computerId
      previewUntil = 0
    }
    if (frame && streamExpiry > Date.now() + 15000) {
      if (!frame.hidden || Date.now() - started < 15000) return
      previewUntil = Date.now() + 60000
    }
    if (frame) reset()
    if (Date.now() >= previewUntil) {
      const session = await rpc('screenUrl', { preview: true, viewOnly: true }, signal)
      const stream = streamUrl(session?.url)
      if (stream) return openStream(stream)
      previewUntil = Date.now() + 30000
    }
    const snapshot = await rpc('preview', {}, signal)
    const image = snapshot?.image
    if (typeof image !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)) {
      return show('تصویر رایانه هنوز آماده نیست.', 'باز کردن راکازو', true)
    }
    const img = document.createElement('img')
    img.alt = 'آخرین تصویر رایانه'
    img.src = image
    screenBox.replaceChildren(img)
    display('تصویر دوره‌ای · فقط نمایش')
    delay = 4000
  } catch (error) {
    if (signal.aborted) return
    delay = 10000
    if (error === denied) {
      show('با حساب راکازوی همین دستیار وارد شوید و فضای درست را انتخاب کنید.', 'ورود به راکازو', true)
    } else {
      show('اتصال به رایانه برقرار نشد.', 'باز کردن راکازو', true)
    }
  } finally {
    if (!signal.aborted) timer = setTimeout(poll, delay)
  }
}

function stop() {
  controller?.abort()
  clearTimeout(timer)
  reset()
}

function restart() {
  stop()
  if (document.hidden) return
  try { botId = decodeURIComponent(location.hash.slice(1)) }
  catch { botId = '' }
  if (location.origin !== 'https://app.inobot.example:8443' || !/^[a-zA-Z0-9_-]{1,200}$/.test(botId)) {
    return show('نشانی دستیار معتبر نیست.')
  }
  login.href = '/app/' + encodeURIComponent(botId)
  show('در حال بررسی رایانه…')
  poll()
}

retry.addEventListener('click', restart)
document.addEventListener('visibilitychange', restart)
window.addEventListener('storage', event => {
  if (event.key === 'rakazo:space-id' || event.key === null) restart()
})
window.addEventListener('hashchange', restart)
window.addEventListener('pagehide', stop)
window.addEventListener('pageshow', event => { if (event.persisted) restart() })
restart()
