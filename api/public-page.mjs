import { Resolver } from 'node:dns/promises'
import https from 'node:https'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import ipaddr from 'ipaddr.js'
import { fail } from './store.mjs'

const maxBytes = 1024 * 1024
const invalid = () => fail(400, 'فقط لینک مستقیم یک صفحهٔ عمومی با HTTPS قابل خواندن است.')
const tooLarge = () => fail(413, 'صفحه برای خواندن بیش از حد بزرگ است.')
const clean = value => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim()

function target(raw) {
  // Check the authority before URL normalization can hide credentials, a port,
  // encoded characters, an alternative spelling of an IP or a backslash.
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\/[a-z\d.-]+(?:[/?]|$)/i.test(raw) ||
      /[\s\\#\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(raw) || !URL.canParse(raw)) invalid()
  const url = new URL(raw)
  const host = url.hostname
  if (url.username || url.password || url.port || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(raw.split('?')[0]) ||
      [...url.searchParams.keys()].some(key => /^(?:auth|authorization|access[_-]?token|token|password|api[_-]?key|secret|signature|x-amz-signature)$/i.test(key))) invalid()
  if (host.length > 253 || isIP(host) || !host.includes('.') ||
      host.split('.').some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) ||
      /\.(?:arpa|local|localhost|localdomain|internal|intranet|lan|home|corp|private|onion|test|invalid|example|svc|cluster)$/.test(host)) invalid()
  return url
}

export async function resolvePublic(host, signal) {
  // Query absolute names without the host's search suffix or hosts file.
  const resolver = new Resolver({ timeout: 3000, tries: 1 })
  const cancel = () => resolver.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const answers = await Promise.all([resolver.resolve4(host + '.'), resolver.resolve6(host + '.')]
      .map(query => query.catch(error => {
        if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return []
        throw error
      })))
    const addresses = answers.flat()
    if (!addresses.length) invalid()
    const own = new Set(Object.values(networkInterfaces()).flat().map(i => ipaddr.parse(i.address).toString()))
    for (const address of addresses) {
      if (!isIP(address) || address.includes('%')) invalid()
      const ip = ipaddr.parse(address)
      // Reject mixed private/public answers, mapped and translation addresses,
      // non-global IPv6 ranges, local interfaces and Azure's platform address.
      if (ip.range() !== 'unicast' || own.has(ip.toString()) || address === '168.63.129.16' ||
          (ip.kind() === 'ipv6' && !ip.match(ipaddr.parse('2000::'), 3))) invalid()
    }
    return addresses[0]
  } finally {
    signal.removeEventListener('abort', cancel)
    resolver.cancel()
  }
}

async function requestPublic(url, address, signal, browser=false, pdf=false) {
  const family = isIP(address)
  const response = await new Promise((resolve, reject) => {
    const request = https.get({
      hostname: url.hostname, servername: url.hostname, port: 443, path: url.pathname + url.search,
      agent: false, rejectUnauthorized: true, signal, maxHeaderSize: 16384, family, autoSelectFamily: false,
      lookup: (hostname, options, done) => {
        if (hostname !== url.hostname || options.all) return done(new Error('Unexpected DNS lookup'))
        done(null, address, family)
      },
      headers: { ...(browser?{'User-Agent':'Mozilla/5.0 (compatible; HamrahReader/1.0; +https://app.inobot.example)'}:{}), Accept: pdf?'application/pdf':browser?'*/*':'text/html, text/plain, text/markdown, text/csv, application/json, application/xhtml+xml', 'Accept-Encoding': 'identity' },
    }, resolve)
    request.once('error', reject)
    request.once('upgrade', (_res, socket) => { socket.destroy(); reject(new Error('Unexpected protocol switch')) })
  })
  return response
}

// Same address pinning, size/time bounds and redirect rules as the text reader.
export async function paperBytes(raw) {
  const url=target(browserURL(raw)),signal=AbortSignal.timeout(18000)
  const limit=12*1024*1024
  let response
  try{
    const address=await resolvePublic(url.hostname,signal)
    response=await requestPublic(url,address,signal,false,true)
    if(response.statusCode!==200||!/^application\/pdf(?:$|;)/i.test(response.headers['content-type']||''))throw Error()
    if(Number(response.headers['content-length'])>limit)tooLarge()
    const chunks=[]
    let size=0
    for await(const part of response){
      if((size+=part.length)>limit)tooLarge()
      chunks.push(part)
    }
    const bytes=Buffer.concat(chunks)
    if(!bytes.subarray(0,5).equals(Buffer.from('%PDF-')))throw Error()
    return bytes
  }catch(e){
    if(e.public)throw e
    fail(422,'نسخهٔ پی‌دی‌اف باز نشد. لینک مستقیم و عمومی مقاله رو وارد کن.')
  }finally{response?.destroy()}
}

async function download(url, address, signal) {
  const response=await requestPublic(url,address,signal)
  try {
    const media = response.headers['content-type'] || ''
    const type = media.split(';')[0].trim().toLowerCase()
    const html = type === 'text/html' || type === 'application/xhtml+xml'
    if (response.statusCode !== 200) fail(502, 'صفحه باز نشد. لینک مستقیم و بدون تغییر مسیر را امتحان کن.')
    if ((!html && !/^(?:text\/(?:plain|csv|markdown)|application\/(?:[a-z\d.-]+\+)?json)$/.test(type)) ||
        (response.headers['content-encoding'] || 'identity').toLowerCase() !== 'identity') {
      fail(415, 'فقط صفحهٔ متنی و دادهٔ قابل خواندن پشتیبانی می‌شود.')
    }
    if (Number(response.headers['content-length']) > maxBytes) tooLarge()
    const chunks = []
    let size = 0
    for await (const chunk of response) {
      if ((size += chunk.length) > maxBytes) tooLarge()
      chunks.push(chunk)
    }
    const charset = media.match(/;\s*charset\s*=\s*["']?([\w-]+)/i)?.[1] || 'utf-8'
    return { html, source: new TextDecoder(charset).decode(Buffer.concat(chunks)) }
  } finally {
    response.destroy()
  }
}

// Parse untrusted markup off the main thread. A pathological tree cannot hold
// the chat server's event loop past the request deadline. No scripts or fetches.
if (workerData?.kind === 'public-page') {
  const { parse } = await import('parse5')
  const stack = [parse(workerData.source)]
  const omitted = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'nav', 'footer', 'form'])
  const pieces = []
  let title = ''
  while (stack.length) {
    const node = stack.pop()
    if (node.tagName === 'title') {
      title ||= node.childNodes[0]?.value || ''
    } else if (node.nodeName === '#text') {
      if (node.value.trim()) pieces.push(node.value.trim())
    } else if (!omitted.has(node.tagName) && !node.attrs?.some(a => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value === 'true'))) {
      for (let i = (node.childNodes?.length || 0) - 1; i >= 0; i--) stack.push(node.childNodes[i])
    }
  }
  parentPort.postMessage({ title: title.replace(/\s+/gu, ' '), text: pieces.join(' ').replace(/\s+/gu, ' ') })
}

async function extract(source, signal) {
  const parser = new Worker(new URL(import.meta.url), {
    execArgv: [], workerData: { kind: 'public-page', source },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
  })
  const stop = () => parser.terminate()
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await new Promise((resolve, reject) => {
      parser.once('message', resolve)
      parser.once('error', reject)
      parser.once('exit', () => reject(new Error('Parser exited')))
    })
  } finally {
    signal.removeEventListener('abort', stop)
    await parser.terminate()
  }
}

export async function readPage({ url }) {
  const page = target(url)
  const signal = AbortSignal.timeout(12_000)
  try {
    const address = await resolvePublic(page.hostname, signal)
    signal.throwIfAborted()
    const { html, source } = await download(page, address, signal)
    signal.throwIfAborted()
    const result = html ? await extract(source, signal) : { title: '', text: source }
    signal.throwIfAborted()
    const text = clean(result.text)
    if (!text) fail(422, 'متن قابل خواندنی در این صفحه پیدا نشد.')
    return { title: clean(result.title).slice(0, 200) || page.hostname, url, text: text.slice(0, 8000), truncated: text.length > 8000 }
  } catch (error) {
    if (signal.aborted) fail(504, 'مهلت خواندن صفحه تمام شد.')
    if (error.public) throw error
    fail(502, 'امکان خواندن این صفحه نبود.')
  }
}

// Browser clients never supply cookies, authorization headers, methods, IP
// addresses or request bodies. Every redirect has to pass DNS validation again.
const mediaTypes={
  document:/^(?:text\/(?:html|plain|markdown|csv)|application\/(?:xhtml\+xml|json))$/,
  stylesheet:/^text\/css$/, image:/^image\/(?:png|jpe?g|gif|webp|avif|svg\+xml|x-icon)$/,
  font:/^(?:font\/(?:woff2?|ttf|otf)|application\/font-woff)$/,
  script:/^(?:text|application)\/(?:javascript|ecmascript)$/
}
export function browserURL(raw){
  if(typeof raw!=='string'||raw.length>2048||/[\s\\\p{Cc}]/u.test(raw))invalid()
  const url=target(raw.split('#')[0])
  if(url.hostname==='app.inobot.example'||url.hostname.endsWith('.inobot.example')||
    [...url.searchParams.keys()].some(k=>/^(?:pass|passwd|key|auth_token|id_token|jwt|session|code|credential)$/i.test(k)))invalid()
  return url.href
}
export async function browserAsset(raw,kind,signal){
  if(!Object.hasOwn(mediaTypes,kind))invalid()
  const url=new URL(browserURL(raw))
  const address=await resolvePublic(url.hostname,signal)
  signal.throwIfAborted()
  const response=await requestPublic(url,address,signal,true)
  try{
    if([301,302,303,307,308].includes(response.statusCode)&&response.headers.location){
      return {location:browserURL(new URL(response.headers.location,url).href)}
    }
    const media=response.headers['content-type']||''
    const type=media.split(';')[0].trim().toLowerCase()
    const cap=kind==='document'?2300000:1200000
    if(response.statusCode!==200 || !mediaTypes[kind].test(type)||
       (response.headers['content-encoding']||'identity').toLowerCase()!=='identity'||
       /^attachment/i.test(response.headers['content-disposition']||'')) invalid()
    if(Number(response.headers['content-length'])>cap)tooLarge()
    let size=0
    const chunks=[]
    for await(const part of response){
      if((size+=part.length)>cap)tooLarge()
      chunks.push(part)
    }
    const headers={'content-type':media,'referrer-policy':'no-referrer','x-content-type-options':'nosniff'}
    for(const key of ['content-security-policy','access-control-allow-origin'])
      if(response.headers[key])headers[key]=response.headers[key]
    return {headers,body:Buffer.concat(chunks)}
  }finally{response.destroy()}
}
