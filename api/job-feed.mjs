export const feedName = 'University of Cambridge'
const endpoint = 'https://www.jobs.cam.ac.uk/job/?format=xml'
const limit = 4 * 1024 * 1024
const categories = new Set(['Research', 'Academic', 'Studentships', 'Professorships/Directorships'])
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function titleText(text) {
  if (!text || text.length > 2000 || /&(?!(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});)/.test(text)) return ''
  const title = text.replace(/&([^;]+);/g, (_, key) => {
    if (Object.hasOwn(entities, key)) return entities[key]
    const n = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1))
    return n <= 0x10ffff ? String.fromCodePoint(n) : '\ufffd'
  }).replace(/\s+/gu, ' ').trim()
  if (!title.isWellFormed() || /[\p{Cc}\p{Bidi_Control}\ufffd<>]/u.test(title)) return ''
  return Array.from(title).slice(0, 200).join('')
}

function add(rows, fields) {
  const { id, url } = fields
  if (!categories.has(fields['category/name']) || !/^[1-9]\d{0,11}$/.test(id) ||
      url !== 'https://www.jobs.cam.ac.uk/job/' + id + '/' || rows.has(url)) return
  const title = titleText(fields.title)
  if (!title) return
  // Only the explicit closing date is a deadline. Round-trip to reject e.g. 31 February.
  const closes = fields['dates/closes']
  const valid = /^20\d\d-\d\d-\d\d$/.test(closes) && Number.isFinite(Date.parse(closes)) &&
    new Date(closes).toISOString().slice(0, 10) === closes
  rows.set(url, { url, title, deadline: valid ? closes : '', source: feedName })
}

// This feed uses plain, attribute-free tags. Read only the exact paths we need.
// Never interpret advert HTML, DTDs or external entities as listing metadata.
function listings(xml) {
  const rows = new Map(), stack = []
  const wanted = new Set(['id', 'url', 'title', 'dates/closes', 'category/name'])
  let pos = 0, fields, done = false
  if (xml.startsWith('<?xml ')) {
    pos = xml.indexOf('?>') + 2
    if (pos < 2) throw Error('invalid feed')
  }
  while (pos < xml.length) {
    const open = xml.indexOf('<', pos)
    if (open < 0 && !xml.slice(pos).trim()) break
    if (open < 0 || done) throw Error('invalid feed')
    const value = xml.slice(pos, open).trim()
    if (xml.startsWith('<![CDATA[', open) || xml.startsWith('<!--', open)) {
      const end = xml.indexOf(xml.startsWith('<!--', open) ? '-->' : ']]>', open + 4)
      if (end < 0) throw Error('invalid feed')
      pos = end + 3
      continue
    }
    const close = xml.indexOf('>', open + 1)
    if (close < 0 || close - open > 80) throw Error('invalid feed')
    const tag = xml.slice(open + 1, close)
    pos = close + 1
    if (tag.startsWith('/')) {
      const path = stack.join('/')
      if (stack.pop() !== tag.slice(1)) throw Error('invalid feed')
      if (path === 'list/jobs/job') {
        add(rows, fields)
        fields = undefined
      } else if (fields) {
        const key = path.slice('list/jobs/job/'.length)
        if (wanted.has(key)) {
          if (Object.hasOwn(fields, key)) throw Error('ambiguous feed')
          fields[key] = value
        }
      }
      if (!stack.length) done = true
    } else {
      if (!/^[a-zA-Z]+\/?$/.test(tag) || stack.length >= 24) throw Error('invalid feed')
      if (tag.endsWith('/')) continue
      stack.push(tag)
      if (tag === 'job' && stack.join('/') === 'list/jobs/job') fields = Object.create(null)
    }
  }
  if (!done || !rows.size) throw Error('unavailable')
  return [...rows.values()]
}

export async function jobFeed(fetch = globalThis.fetch) {
  const response = await fetch(endpoint, {
    headers: { Accept: 'application/xml', 'User-Agent': 'HamrahReader/1.0 (+https://app.inobot.example)' },
    redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000),
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!response.ok || response.redirected || !['application/xml', 'text/xml'].includes(mime) ||
      Number(response.headers.get('content-length')) > limit || !response.body) {
    await response.body?.cancel()
    throw Error('unavailable')
  }
  const parts = []
  let size = 0
  for await (const chunk of response.body) {
    if ((size += chunk.byteLength) > limit) throw Error('limit')
    parts.push(chunk)
  }
  return listings(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
}
