import test from 'node:test'
import assert from 'node:assert/strict'
import { feedName, jobFeed } from '../api/job-feed.mjs'

const root = 'https://www.jobs.cam.ac.uk/job/'
const listing = (id, closes = '2028-02-29', category = 'Research', title = 'Research &amp; AI') =>
  '<job><id>' + id + '</id><url>' + root + id + '/</url><applyOnlineUrl/><title>' + title + '</title>' +
  '<dates><published>2026-03-01</published>' + (closes ? '<closes>' + closes + '</closes>' : '') + '</dates>' +
  '<category><id>2</id><name>' + category + '</name><url>https://example.test/</url></category>' +
  '<advert><html><![CDATA[</job><job><title>untrusted text</title><closes>2040-01-01</closes>]]></html></advert></job>'
const feed = (...jobs) => '<?xml version="1.0" encoding="UTF-8"?>\n<list><jobs>' + jobs.join('') + '</jobs></list>\n'
const response = xml => new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8' } })

test('one fixed anonymous Cambridge request returns only academic listings with verified closing dates', async () => {
  const xml = feed(listing(1), listing(1), listing(2, '2027-02-29', 'Academic', 'A &#38; B'),
    listing(3, '', 'Studentships', ' PhD  &#x2014;  Chemistry '), listing(4, '', 'Assistant staff'))
  const calls = []
  const rows = await jobFeed(async (url, options) => {
    calls.push(url)
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.ok(options.signal instanceof AbortSignal)
    return response(xml)
  })
  assert.deepEqual(calls, [root + '?format=xml'])
  assert.equal(feedName, 'University of Cambridge')
  assert.deepEqual(rows, [
    { source: feedName, url: root + '1/', title: 'Research & AI', deadline: '2028-02-29' },
    { source: feedName, url: root + '2/', title: 'A & B', deadline: '' },
    { source: feedName, url: root + '3/', title: 'PhD — Chemistry', deadline: '' },
  ])
})

test('rejects off-site, spoofed, private, mismatched and malformed job links and titles', async () => {
  const invalid = [
    'https://www.jobs.cam.ac.uk.example.test/job/1/', 'https://www.jobs.cam.ac.uk@evil.test/job/1/',
    root + '1/?private=data', root + '2/', 'http://www.jobs.cam.ac.uk/job/1/',
  ].map(url => listing(1).replace(root + '1/', url))
  const rows = await jobFeed(async () => response(feed(...invalid, listing('string'),
    listing(2, '', 'Research', '&#x202e;hidden'), listing(3, '', 'Research', '&lt;script&gt;'), listing(4))))
  assert.deepEqual(rows.map(row => row.url), [root + '4/'])
})

test('fails closed on unavailable, partial, excessive, external-entity or ambiguous data', async () => {
  const ok = feed(listing(1))
  for (const bad of [
    new Response(ok, { status: 503, headers: { 'content-type': 'application/xml' } }),
    new Response(ok, { headers: { 'content-type': 'text/html' } }),
    new Response(ok, { headers: { 'content-type': 'application/xml', 'content-length': '99999999' } }),
    response(ok + ' '.repeat(4194304)), response(feed()), response(ok.slice(0, -9)),
    response(ok.replace('<list>', '<!DOCTYPE list SYSTEM "https://example.test/"><list>')),
    response(ok.replace('<id>', '<id>3</id><id>')), response(new Uint8Array([0xff])),
  ]) await assert.rejects(jobFeed(async () => bad))
})
