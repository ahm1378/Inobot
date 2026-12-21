import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { searchSchema, searchSources } from '../api/source-search.mjs'

const query = 'هوش مصنوعی &rows=200 #test'
const secret = 'sk-' + 'x'.repeat(30)
const invalid = { status: 400, public: true }
const failed = { status: 502, public: true }

async function lookup(source, payload) {
  const calls = []
  const answer = await searchSources({ source, query }, {
    async fetch(input, options) {
      calls.push({ input, options })
      return Response.json(payload)
    },
  })
  assert.equal(calls.length, 1)
  const { input, options } = calls[0]
  assert.equal(options.method, 'GET')
  assert.equal(options.credentials, 'omit')
  assert.equal(options.redirect, 'error')
  assert.equal(options.referrerPolicy, 'no-referrer')
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'User-Agent'])
  assert.equal(options.body, undefined)
  assert.ok(options.signal instanceof AbortSignal)
  assert.equal(answer.source, source)
  return { url: new URL(input), results: answer.results }
}

test('Crossref query stays in a single parameter and DOI links ignore arbitrary provider URLs', async () => {
  const record = {
    title: ['<i>AI</i> &amp; science'], abstract: '<jats:p>نمونهٔ متن</jats:p><script>hidden</script>',
    DOI: '10.1234/Article.345', URL: 'https://other.invalid/', issued: { 'date-parts': [[2024, 4]] },
  }
  const { url, results } = await lookup('crossref', { message: { items: [
    record, record, { ...record, DOI: '10.1234/../x' }, { ...record, DOI: '10.1234/test?bad=1' },
    { ...record, DOI: '10.1234/Part/B', title: [secret] },
  ] } })
  assert.equal(url.origin + url.pathname, 'https://api.crossref.org/works')
  assert.equal(url.searchParams.get('query'), query)
  assert.deepEqual(url.searchParams.getAll('rows'), ['5'])
  assert.equal(url.hash, '')
  assert.deepEqual(results, [{
    title: 'AI & science', url: 'https://doi.org/10.1234/Article.345', year: 2024, excerpt: 'نمونهٔ متن',
  }])
})

test('GitHub results include public repository metadata only, with bounded titles and snippets', async () => {
  const repo = {
    full_name: 'example/library.js', html_url: 'https://other.invalid/', private: false,
    description: 'A project\u202e ' + 'x'.repeat(600), stargazers_count: 0,
    license: { spdx_id: 'Apache-2.0', url: 'https://other.invalid/license' },
  }
  const { url, results } = await lookup('github', { items: [
    repo, { ...repo, private: true, full_name: 'org/private' }, { ...repo, full_name: 'org/..' },
    { ...repo, full_name: 'org/abc?query' },
    { full_name: 'org/minimal', description: secret, stargazers_count: -1, license: null },
  ] })
  assert.equal(url.origin + url.pathname, 'https://api.github.com/search/repositories')
  assert.equal(url.searchParams.get('q'), query)
  assert.equal(url.searchParams.get('per_page'), '5')
  assert.equal(results.length, 2)
  assert.equal(results[0].url, 'https://github.com/example/library.js')
  assert.equal(results[0].stars, 0)
  assert.equal(results[0].license, 'Apache-2.0')
  assert.equal(results[0].excerpt.length, 360)
  assert.doesNotMatch(JSON.stringify(results), /other\.invalid|\u202e|sk-xxx/)
  assert.deepEqual(results[1], { title: 'org/minimal', url: 'https://github.com/org/minimal' })
})

test('both Wikipedia searches return at most five article IDs on the chosen host with plain text excerpts', async () => {
  const search = Array.from({ length: 10 }, (_, n) => ({
    pageid: n + 1, title: 'Article ' + n, ns: 0,
    snippet: 'Example <span class="searchmatch">text</span> &amp; <a href="https://other.invalid">news</a><script>bad()</script>',
  }))
  for (const language of ['fa', 'en']) {
    const { url, results } = await lookup('wiki_' + language, { query: { search } })
    const origin = 'https://' + language + '.wikipedia.org'
    assert.equal(url.origin + url.pathname, origin + '/w/api.php')
    assert.equal(url.searchParams.get('srsearch'), query)
    assert.equal(url.searchParams.get('srlimit'), '5')
    assert.equal(url.searchParams.get('srnamespace'), '0')
    assert.equal(results.length, 5)
    assert.deepEqual(results[0], {
      title: 'Article 0', excerpt: 'Example text & news', url: origin + '/w/index.php?curid=1',
    })
  }
})

test('malformed article links and snippets are discarded, and no hits is a successful search', async () => {
  const page = { title: 'Article', ns: 0, pageid: 42, snippet: 'https://other.invalid/path' }
  const { results } = await lookup('wiki_en', { query: { search: [
    { ...page, ns: 1 }, { ...page, pageid: '22#click' }, { ...page, pageid: -1 }, null, page,
  ] } })
  assert.deepEqual(results, [{ title: 'Article', url: 'https://en.wikipedia.org/w/index.php?curid=42' }])
  assert.deepEqual((await lookup('github', { items: [] })).results, [])
})

test('the tool schema and the runner reject forged endpoints and sensitive queries before any request', async () => {
  const schema = z.toJSONSchema(searchSchema, { target: 'draft-7' })
  assert.deepEqual(schema.properties.source.enum, ['crossref', 'github', 'wiki_fa', 'wiki_en'])
  assert.equal(schema.properties.query.maxLength, 200)
  assert.equal(schema.additionalProperties, false)
  let requests = 0
  for (const fields of [
    { source: 'constructor' }, { source: 'https://other.invalid/' }, { url: 'https://other.invalid/' },
    ...['', ' ', 'http://other.invalid', 'x'.repeat(201), '\u202equery', 'a\nb', 'a\ud800', secret,
      'example@example.org', 'api_key=sample', 'Bearer abcdefgh', 'github_pat_' + 's'.repeat(26),
      '%73k-' + 'z'.repeat(30), 'رمز عبور = نمونه', '123456789012'].map(query => ({ query })),
  ]) {
    const args = { source: 'github', query, ...fields }
    assert.equal(searchSchema.safeParse(args).success, false)
    await assert.rejects(searchSources(args, { fetch: async () => { requests++ } }), invalid)
  }
  assert.equal(requests, 0)
})

test('redirects, incorrect media, oversized bodies and malformed JSON fail without exposing upstream details', async () => {
  const type = { 'Content-Type': 'application/json' }
  for (const response of [
    Response.redirect('https://other.invalid/'),
    new Response('{"items":[]}'),
    new Response('{"items":[]}', { headers: { ...type, 'Content-Length': '9900000' } }),
    new Response('{"items":[]}' + ' '.repeat(524288), { headers: type }),
    new Response('malformed', { headers: type }),
    Response.json({ error: 'private upstream error' }), Response.json({ other: [] }),
  ]) await assert.rejects(searchSources({ source: 'github', query }, { fetch: async () => response }), failed)
  await assert.rejects(searchSources({ source: 'github', query }, {
    fetch: async () => { throw Object.assign(Error(secret), { public: true, status: 403 }) },
  }), error => error.public && error.status === 502 && !error.message.includes(secret))
  await assert.rejects(searchSources({ source: 'github', query }, {
    fetch: async () => new Response(secret, { status: 429 }),
  }), error => error.public && error.status === 429 && !error.message.includes(secret))
})

test('an expired request deadline produces a safe timeout response', async t => {
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 12000)
    return AbortSignal.abort()
  })
  await assert.rejects(searchSources({ source: 'wiki_fa', query }, {
    fetch: async () => { throw Error('unexpected request') },
  }), { status: 504, public: true })
})
