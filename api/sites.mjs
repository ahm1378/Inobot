import {createHash,randomBytes} from 'node:crypto'
import {Script} from 'node:vm'
import {parse} from 'parse5'
import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

const maxBytes=120*1024
const digest=value=>createHash('sha256').update(value,'utf8').digest('hex')
const invalid=()=>fail(400,'فقط یک صفحهٔ HTML مستقل، بدون فرم، پیوند، دسترسی بیرونی یا اطلاعات محرمانه قابل انتشار است.')
const tags=new Set(('html head body meta title style script main header footer section aside nav article div span p pre code kbd samp var sub sup '+
  'h1 h2 h3 h4 h5 h6 blockquote br hr wbr strong em b i u s del ins small mark time bdi bdo abbr figure figcaption img '+
  'ol ul li dl dt dd table caption colgroup col thead tbody tfoot tr th td label input button select option optgroup output '+
  'fieldset legend progress meter details summary canvas').split(' '))
const graphics=new Set('svg g path circle rect ellipse line polyline polygon text tspan title desc defs lineargradient radialgradient stop clippath mask'.split(' '))
const htmlNS='http://www.w3.org/1999/xhtml',svgNS='http://www.w3.org/2000/svg'
const external=/(?:\b(?:https?|ftp|file|javascript|vbscript|blob|mailto|tel|wss?):|(?:^|[\s"'(=])\/\/[^\s/])/i
const sensitive=text=>isSecret(text) ||
  /\b(?:Bearer\s+\S{8,}|gh[pousr]_[\w-]{16,}|github_pat_[\w-]{16,}|(?:xox[abepors]|xapp)-[\w-]{10,}|AKIA[A-Z\d]{16}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+)|(?:password|passwd|api[_ -]?key|(?:access[_ -]?)?token|secret|authorization|رمز عبور)["']?\s*[:=]\s*\S+/iu.test(text)
const dataImage=/^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z\d+/]+={0,2}$/i

function css(text) {
  const clean=text.replace(/\/\*[\s\S]*?\*\//g,'')
    .replace(/url\(\s*['"]?#[\w.-]+['"]?\s*\)/gi,'')
  if (external.test(clean) || /\\|@(?:import|namespace|font-face|document)|(?:url|image|image-set|src|paint|expression)\s*\(/i.test(clean)) invalid()
}

function script(text) {
  // Syntax check only. No submitted code is evaluated by the server.
  try { new Script(text) } catch { invalid() }
  // Restrict published apps to local calculations and direct DOM updates.
  // Browser-enforced CSP and an opaque sandbox origin apply on every response.
  if (external.test(text) || /\\(?:u(?:00|\{)|x)|\b(?:window|self|globalThis|parent|opener|frames|top|defaultView|ownerDocument|location\w*|history|navigation|navigate|open|postMessage|messageChannel|worker|sharedWorker|serviceWorker|import|navigator|sendBeacon|fetch|XMLHttpRequest|EventSource|WebSocket\w*|WebTransport|RTC\w*|BroadcastChannel|Image|Audio|URL|Blob|Request|cookie|credentials|localStorage|sessionStorage|indexedDB|caches|clipboard|permissions|eval|Reflect|Proxy|constructor|prototype|__proto__|__define\w+|execCommand|createElement\w*|createContextualFragment|DOMParser|innerHTML|outerHTML|insertAdjacentHTML|setAttribute\w*|setHTML\w*|write|writeln|href|src|srcdoc|srcset|action|submit|formAction|alert|prompt|confirm|atob|btoa)\b/i.test(text) ||
      /\b(?:Function|Object|WebAssembly)\b/.test(text)) invalid()
  // Disallow computed access such as document['loc'+'ation']. Literal arrays
  // and numeric indexes are useful for groups of calculator controls.
  const compact=text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n\r]*/g,'')
  if (/(?:[\w$)\]}]|\?\.)\s*\[(?!\s*\d+\s*\])/.test(compact)) invalid()
}

function element(node) {
  const tag=node.tagName.toLowerCase(),svg=node.namespaceURI===svgNS
  if (svg ? !graphics.has(tag) : node.namespaceURI!==htmlNS || !tags.has(tag)) invalid()
  const values=Object.fromEntries(node.attrs.map(a=>[a.name.toLowerCase(),a.value]))
  if (tag==='meta' && !(values.charset?.toLowerCase()==='utf-8' ||
      /^(?:viewport|theme-color|description|color-scheme)$/i.test(values.name))) invalid()
  if (tag==='input' && !/^(?:text|number|range|button|checkbox|radio|date|time|color)$/i.test(values.type??'text')) invalid()
  if (tag==='script' && values.type && !/^(?:(?:application|text)\/javascript)$/i.test(values.type)) invalid()
  for (const attr of node.attrs) {
    const name=attr.name.toLowerCase(),value=attr.value
    if (svg && name==='xmlns' && value===svgNS) continue
    if (name==='src' && tag==='img' && dataImage.test(value)) continue
    if (attr.namespace || attr.prefix || /^(?:on|xmlns|xlink)/i.test(name) ||
        /^(?:href|src|srcdoc|srcset|imagesrcset|data|action|form\w*|target|download|ping|poster|background|manifest|http-equiv|autofocus|autocomplete|contenteditable|nonce|integrity|is|attributionsrc|itemid|itemtype|popover\w*)$/i.test(name) ||
        external.test(value) || sensitive(value)) invalid()
    if (name==='style' || svg) css(value)
    if (tag==='input' && /(?:password|passwd|secret|otp|credit.card|api.key|رمز)/i.test(value)) invalid()
  }
  if (tag==='style' || tag==='script') {
    const text=node.childNodes.map(n=>n.value).join('')
    if (tag==='style') css(text)
    else script(text)
  }
}

export function validateSite(html) {
  if (typeof html!=='string' || !html.trim() || !html.isWellFormed()) invalid()
  if (Buffer.byteLength(html)>maxBytes) fail(413,'حجم صفحه نباید بیشتر از ۱۲۰ کیلوبایت باشه.')
  if (/[\x00-\x08\x0b\x0e-\x1f\u202a-\u202e\u2066-\u2069]/u.test(html) ||
      sensitive(html) || (html.match(/</g)||[]).length>5000) invalid()
  let doc
  try {
    doc=parse(html,{onParseError:e=>{if(e.code!=='missing-doctype')invalid()}})
  } catch { invalid() }
  const stack=[[doc,0]]
  let content=false
  while (stack.length) {
    const [node,depth]=stack.pop()
    if (depth>80) invalid()
    if (node.tagName) {
      element(node)
      if (!['html','head','body','title','meta','style','script'].includes(node.tagName)) content=true
    } else if (node.nodeName==='#text') {
      if (sensitive(node.value)) invalid()
      if (node.parentNode?.tagName==='body' && node.value.trim()) content=true
    }
    for (const child of node.childNodes||[]) stack.push([child,depth+1])
  }
  if (!content || !/<[a-z]/i.test(html)) invalid()
  return digest(html)
}

const headers={
  'Content-Type':'text/html; charset=utf-8',
  'Content-Security-Policy':"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; script-src-attr 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; worker-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
  'Cache-Control':'private, no-store',
  'X-Content-Type-Options':'nosniff',
  'X-DNS-Prefetch-Control':'off',
  'X-Frame-Options':'DENY',
  'X-Robots-Tag':'noindex, nofollow, noarchive',
  'Referrer-Policy':'no-referrer',
  'Cross-Origin-Opener-Policy':'same-origin',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()'
}

// A published page has a separate lifetime from its source conversation.
// Only a digest of its public capability appears in the lookup index.
export function createSites(store,{baseUrl}) {
  const origin=new URL(baseUrl).origin
  store.db.exec(`CREATE TABLE IF NOT EXISTS sites(
    uid TEXT NOT NULL, turn TEXT NOT NULL, locator TEXT UNIQUE NOT NULL, created INTEGER NOT NULL,
    metadata BLOB NOT NULL, content BLOB NOT NULL, PRIMARY KEY(uid,turn)
  ) STRICT`)
  const tag=({uid,turn,locator})=>JSON.stringify(['site',uid,turn,locator])
  function summary(row) {
    if (!row) return null
    const {id,hash}=store.open(tag(row)+'/metadata',row.metadata)
    return {turn:row.turn,url:origin+'/s/'+id,hash}
  }
  function get(uid,turn) {
    return summary(store.get('SELECT uid,turn,locator,metadata FROM sites WHERE uid=? AND turn=?',uid,turn))
  }
  function list(uid) {
    return store.all('SELECT uid,turn,locator,metadata FROM sites WHERE uid=? ORDER BY created DESC,rowid DESC',uid).map(summary)
  }
  function publish(uid,turn,html) {
    if (![uid,turn].every(s=>typeof s==='string' && s.length>0 && s.length<=180)) invalid()
    const hash=validateSite(html)
    const id=randomBytes(24).toString('base64url'), locator=digest(id)
    const key=tag({uid,turn,locator})
    store.run(`INSERT INTO sites(uid,turn,locator,created,metadata,content) VALUES (?,?,?,?,?,?)
      ON CONFLICT(uid,turn) DO NOTHING`,uid,turn,locator,Date.now(),
      store.seal(key+'/metadata',{id,hash}),store.seal(key+'/content',html))
    const result=get(uid,turn)
    if (result?.hash!==hash) fail(409,'برای این پیام قبلاً صفحهٔ دیگری منتشر شده.')
    return result
  }
  function remove(uid,turn) {
    return store.run('DELETE FROM sites WHERE uid=? AND turn=?',uid,turn).changes===1
  }
  function serve(req,res,pathname) {
    if (!['GET','HEAD'].includes(req.method) || !pathname.startsWith('/s/')) return false
    const match=/^\/s\/([a-zA-Z0-9_-]{32})$/.exec(pathname)
    const row=match && store.get('SELECT uid,turn,locator,content FROM sites WHERE locator=?',digest(match[1]))
    for (const [name,value] of Object.entries(headers)) res.setHeader(name,value)
    if (!row) {
      res.statusCode=404
      res.end()
      return true
    }
    const html=store.open(tag(row)+'/content',row.content)
    res.statusCode=200
    res.setHeader('Content-Length',Buffer.byteLength(html))
    res.end(req.method==='HEAD'?undefined:html)
    return true
  }
  return {publish,get,remove,serve,list}
}
