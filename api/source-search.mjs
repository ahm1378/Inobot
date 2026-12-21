import { parseFragment } from 'parse5'
import { z } from 'zod'
import { fail } from './store.mjs'

const endpoints = {
  crossref: 'https://api.crossref.org/works',
  github: 'https://api.github.com/search/repositories',
  wiki_fa: 'https://fa.wikipedia.org/w/api.php',
  wiki_en: 'https://en.wikipedia.org/w/api.php',
}
const maxBytes = 512 * 1024
const unsafe = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u
const sensitive = value => /-----BEGIN [^-]*PRIVATE KEY|\b(?:sk-|AIza|gh[pousr]_|github_pat_|AKIA)[\w-]{14,}|\b\d{7,12}:[\w-]{30,}|\bBearer\s+\S{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|api[_ -]?key|token|secret|authorization|رمز عبور)\s*[:=]\s*\S+|\S@\S+\.\S+/iu.test(value)
const address = /(?:[a-z][a-z\d+.-]{0,20}:\/\/|www\.|(?:javascript|mailto|data):)\S+/iu
const publicTerm = value => {
  if (!value.isWellFormed() || unsafe.test(value) || !/[\p{L}\p{N}]/u.test(value)) return false
  const term = value.normalize('NFKC').replace(/[\p{Cf}]/gu, '')
  return !sensitive(term) && !address.test(term) && !/(?:%[\da-f]{2}|\p{N}{10,})/iu.test(term)
}

export const searchSchema = z.strictObject({
  source: z.enum(Object.keys(endpoints)),
  query: z.string().trim().min(1).max(200).refine(publicTerm),
})

function requestURL({ source, query }) {
  const url = new URL(endpoints[source])
  const params = source === 'github' ? { q: query, per_page: 5 }
    : source === 'crossref' ? { query, rows: 5, select: 'DOI,title,issued,abstract' }
    : { action: 'query', list: 'search', srsearch: query, srnamespace: 0, srlimit: 5,
        srprop: 'snippet', format: 'json', formatversion: 2 }
  url.search = new URLSearchParams(params)
  return url
}

// Bound markup parsing independently of the transport limit. Return text nodes
// only, never provider markup, attributes, embedded URLs or script contents.
function plain(value, limit) {
  if (typeof value !== 'string' || !value) return ''
  const pending = [parseFragment(value.slice(0, 4096))]
  const parts = []
  while (pending.length) {
    const node = pending.pop()
    if (node.nodeName === '#text') parts.push(node.value)
    else if (!['script', 'style', 'svg', 'iframe', 'template', 'object'].includes(node.tagName)) {
      for (let i = (node.childNodes?.length || 0) - 1; i >= 0; i--) pending.push(node.childNodes[i])
    }
  }
  const text = parts.join(' ').replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/gu, ' ')
    .replace(/\s+/gu, ' ').trim().toWellFormed()
  if (sensitive(text.normalize('NFKC').replace(/\p{Cf}/gu, '')) || address.test(text)) return ''
  return text.length <= limit ? text : text.slice(0, limit - 1).toWellFormed() + '…'
}

function metadata(source, item) {
  if (!item || typeof item !== 'object') return
  if (source === 'github') {
    const title = item.full_name
    if (item.private || (item.visibility && item.visibility !== 'public') ||
        typeof title !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[\w.-]{1,100}$/i.test(title) ||
        /\/\.{1,2}$/.test(title) || sensitive(title)) return
    const hit = { title, url: 'https://github.com/' + title }
    const license = item.license?.spdx_id
    if (typeof license === 'string' && /^[a-z\d.+-]{1,64}$/i.test(license) && !sensitive(license)) hit.license = license
    if (Number.isSafeInteger(item.stargazers_count) && item.stargazers_count >= 0) hit.stars = item.stargazers_count
    const excerpt = plain(item.description, 360)
    if (excerpt) hit.excerpt = excerpt
    return hit
  }
  if (source === 'crossref') {
    const doi = item.DOI
    if (typeof doi !== 'string' || doi.length > 256 || !/^10\.\d{4,9}\/[-._;()/:a-z\d]+$/i.test(doi) ||
        doi.split('/').some(s => !s || s === '.' || s === '..') || sensitive(doi)) return
    const title = Array.isArray(item.title) && plain(item.title[0], 240)
    if (!title) return
    const hit = { title, url: 'https://doi.org/' + doi }
    const year = (item.issued ?? item.published)?.['date-parts']?.[0]?.[0]
    if (Number.isInteger(year) && year >= 1000 && year < 3000) hit.year = year
    const excerpt = plain(item.abstract, 360)
    if (excerpt) hit.excerpt = excerpt
    return hit
  }
  if (!Number.isSafeInteger(item.pageid) || item.pageid <= 0 || (item.ns != null && item.ns !== 0)) return
  const title = plain(item.title, 240)
  if (!title) return
  const hit = { title, url: new URL(endpoints[source]).origin + '/w/index.php?curid=' + item.pageid }
  const excerpt = plain(item.snippet, 360)
  if (excerpt) hit.excerpt = excerpt
  return hit
}

export async function searchSources(args, { fetch = globalThis.fetch } = {}) {
  const parsed = searchSchema.safeParse(args)
  if (!parsed.success) fail(400, 'یک منبع مجاز و عبارت عمومی تا ۲۰۰ نویسه وارد کن. نشانی، رمز یا کلید رو نفرست.')
  const { source } = parsed.data
  const url = requestURL(parsed.data)
  const signal = AbortSignal.timeout(12000)
  let response
  try {
    signal.throwIfAborted()
    response = await fetch(url.href, {
      method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
      headers: { Accept: 'application/json', 'User-Agent': 'HamrahReader/1.0 (+https://app.inobot.example)' },
    })
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) ||
        !/^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i.test(response.headers.get('content-type') || '') ||
        Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw Error()
    }
    let bytes = 0
    const chunks = []
    for await (const chunk of response.body) {
      signal.throwIfAborted()
      if ((bytes += chunk.byteLength) > maxBytes) throw Error()
      chunks.push(chunk)
    }
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    const items = source === 'crossref' ? payload.message?.items : source === 'github' ? payload.items : payload.query?.search
    if (payload.error || !Array.isArray(items)) throw Error()
    const results = []
    for (const item of items.slice(0, 5)) {
      const hit = metadata(source, item)
      if (hit && !results.some(other => other.url === hit.url)) results.push(hit)
    }
    return { source, results }
  } catch {
    if (signal.aborted) fail(504, 'مهلت جست‌وجو تمام شد.')
    if (response?.status === 429) fail(429, 'تعداد جست‌وجوها زیاد شده. کمی بعد دوباره امتحان کن.')
    fail(502, 'پاسخ قابل استفاده‌ای از منبع جست‌وجو دریافت نشد.')
  }
}
