import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { MemoryGraph } from './index.mjs'

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return { db, graph: new MemoryGraph(db) }
}

test('facts, provenance and index persist on reopening the database', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-graph-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'memory.sqlite')
  const db = new DatabaseSync(file)
  const initial = new MemoryGraph(db).remember('a', { predicate: 'نام', object: 'نیما', source: 'chat-123' })
  db.close()
  const reopened = new DatabaseSync(file)
  t.after(() => reopened.close())
  const graph = new MemoryGraph(reopened)
  assert.deepEqual(graph.recall('a', 'اسمم چیه؟'), [initial])
  assert.deepEqual(graph.recall('a', 'chat-123'), [])
  assert.equal(initial.subject, 'من')
  assert.equal(initial.subjectType, 'person')
  assert.equal(initial.objectType, 'text')
  assert.equal(initial.source, 'chat-123')
  assert.ok(Number.isFinite(Date.parse(initial.createdAt)))
})

test('Persian and Arabic spelling, digits and half spaces normalize without changing owners', t => {
  const { graph } = setup(t)
  const fact = graph.remember('علي', { subject: 'كـيـان', predicate: 'کد', object: 'پیش‌نویس ٤۲' })
  assert.deepEqual(graph.recall('علي', 'کیان'), [fact])
  assert.deepEqual(graph.recall('علي', 'پیش نویس'), [fact])
  assert.deepEqual(graph.recall('علي', '42'), [fact])
  assert.deepEqual(graph.recall('علی', 'کیان'), [])
  const updated = graph.remember('علي', { subject: 'کِیان', predicate: 'كد', object: 'پیش نویس 42', source: 'new' })
  assert.equal(updated.id, fact.id)
  assert.equal(updated.createdAt, fact.createdAt)
  assert.equal(updated.source, 'new')
  assert.deepEqual(graph.list('علي'), [updated])
})

test('recall expands exactly one hop and never crosses owners, types, literal values or the self hub', t => {
  const { graph } = setup(t)
  const colleague = graph.remember('x', { predicate: 'همکار', object: 'سارا', objectType: 'person' })
  const project = graph.remember('x', { subject: 'سارا', predicate: 'پروژه', object: 'آبان', objectType: 'project' })
  const place = graph.remember('x', { subject: 'آبان', subjectType: 'project', predicate: 'محل', object: 'تبریز' })
  graph.remember('x', { subject: 'سارا', subjectType: 'topic', predicate: 'علاقه', object: 'شطرنج' })
  graph.remember('x', { predicate: 'نام', object: 'سارا' })
  graph.remember('y', { subject: 'سارا', predicate: 'شهر', object: 'تهران' })
  assert.deepEqual(graph.recall('x', 'همکارم کیه؟'), [colleague, project])
  assert.deepEqual(graph.recall('x', 'محل'), [place, project])
  assert.deepEqual(graph.recall('x', 'همکار', 1), [colleague])
  assert.deepEqual(graph.recall('x', 'هیچکدام'), [])
  assert.deepEqual(graph.recall('x', 'تهران'), [])
})

test('explicit replacement supersedes all previous values of the matching scoped predicate only', t => {
  const { db, graph } = setup(t)
  const city = { predicate: 'شهر', object: 'کرمان' }
  const old = graph.remember('a', city)
  graph.remember('a', { ...city, object: 'قم' })
  const other = graph.remember('a', { ...city, subject: 'رها', object: 'مشهد' })
  const anotherOwner = graph.remember('b', city)
  const current = graph.remember('a', { ...city, subject: 'خودم', object: 'تهران', replace: true })
  assert.deepEqual(graph.recall('a', 'من'), [current])
  assert.deepEqual(graph.recall('a', 'کرمان'), [])
  assert.deepEqual(graph.list('a'), [current, other])
  assert.equal(graph.forget('a', old.id), false)
  assert.equal(graph.forget('b', current.id), false)
  assert.equal(graph.forget('a', current.id), true)
  assert.equal(graph.clear('a'), 1)
  assert.deepEqual(graph.list('a'), [])
  assert.deepEqual(graph.list('b'), [anotherOwner])
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_terms WHERE owner='a'").get().n, 0)
})

test('a failed index write rolls back the replacement inside a caller transaction', t => {
  const { graph, db } = setup(t)
  db.exec('BEGIN')
  const saved = graph.remember('x', { predicate: 'زبان', object: 'فارسی' })
  db.exec(`CREATE TRIGGER simulate_error BEFORE INSERT ON memory_terms BEGIN SELECT RAISE(ABORT, 'fail'); END`)
  assert.throws(() => graph.remember('x', { predicate: 'زبان', object: 'ترکی', replace: true }), /fail/)
  assert.deepEqual(graph.recall('x', 'فارسی'), [saved])
  db.exec('ROLLBACK')
  assert.deepEqual(graph.list('x'), [])
})

test('search considers old facts, ranks relevance first and breaks ties by freshness', t => {
  const { graph, db } = setup(t)
  const first = graph.remember('a', { predicate: 'رنگ', object: 'قرمز' })
  const recent = graph.remember('a', { predicate: 'رنگ', object: 'آبی' })
  db.prepare("UPDATE memory_facts SET updatedAt='2000-01-01T00:00:00.000Z' WHERE id=?").run(first.id)
  for (let i = 0; i < 205; i++) graph.remember('a', { predicate: 'خبر', object: String(i) })
  assert.equal(graph.list('a', 1000).length, 200)
  assert.equal(graph.recall('a', 'رنگ', 1)[0].id, recent.id)
  assert.equal(graph.recall('a', 'رنگ قرمز', 1)[0].id, first.id)
})

test('rejects invalid input and keeps user-provided SQL syntax as data', t => {
  const { graph } = setup(t)
  const entry = { predicate: 'پروژه', object: "O'Brien; DROP TABLE memory_facts;" }
  for (const owner of ['', undefined, 'a\0b', {}, 7]) assert.throws(() => graph.remember(owner, entry))
  for (const invalid of [{ replace: 'false' }, { object: ' ' }, { subjectType: 'text' }, { subject: '\u202e' },
    { objectType: 'alien' }, { predicate: 'a'.repeat(81) }, { object: 'x'.repeat(2001) }]) {
    assert.throws(() => graph.remember('a', { ...entry, ...invalid }))
  }
  assert.throws(() => graph.recall('a', 'من', -1))
  const saved = graph.remember('a', entry)
  assert.deepEqual(graph.recall('a', "O'Brien"), [saved])
  assert.deepEqual(graph.list("a' OR 1=1 --"), [])
  assert.deepEqual(graph.recall('a', ''), [])
})

test('expiry applies before ranking, self lookup and both ends of a graph traversal', t => {
  const { graph, db } = setup(t)
  const at = Date.parse('2030-01-01T10:00:00Z')
  t.mock.timers.enable({apis:['Date'],now:at-1000})
  const expiresAt = new Date(at).toISOString()
  const link = graph.remember('a',{predicate:'همکار',object:'سارا',objectType:'person',expiresAt})
  const task = graph.remember('a',{subject:'سارا',predicate:'نیاز',object:'کتاب'})
  const active = graph.remember('a',{predicate:'شهر',object:'شیراز'})
  assert.deepEqual(graph.recall('a','همکار'),[link,task])
  assert.deepEqual(graph.expired('a'),[])
  t.mock.timers.tick(1000)
  assert.deepEqual(graph.recall('a','همکار'),[])
  assert.deepEqual(graph.recall('a','نیاز'),[task])
  assert.deepEqual(graph.recall('a','من'),[active])
  assert.deepEqual(graph.list('a'),[active,task])
  assert.deepEqual(graph.expired('a','سارا'),[link])
  assert.deepEqual(graph.expired('b'),[])
  assert.equal(graph.forget('b',link.id),false)
  assert.equal(graph.forget('a',link.id),true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_terms WHERE factId=?').get(link.id).n,0)
  assert.deepEqual(graph.expired('a'),[])
})

test('editing one edge keeps identity, provenance and unrelated facts, and refreshes terms atomically', t => {
  const { graph, db } = setup(t)
  const first = graph.remember('a',{predicate:'محل',object:'یزد',source:'chat/123'})
  const other = graph.remember('a',{predicate:'محل',object:'قم'})
  assert.equal(graph.edit('b',first.id,{object:'اردبیل'}),undefined)
  assert.equal(graph.edit('a',first.id,{object:'قم',replace:true}),undefined)
  assert.deepEqual(graph.get('a',first.id),first)
  const revised = graph.edit('a',first.id,{object:'مشهد',source:'forged',replace:true})
  assert.equal(revised.id,first.id)
  assert.equal(revised.source,first.source)
  assert.equal(revised.createdAt,first.createdAt)
  assert.ok(revised.updatedAt>first.updatedAt)
  assert.deepEqual(graph.recall('a','یزد'),[])
  assert.deepEqual(graph.recall('a','مشهد'),[revised])
  assert.deepEqual(graph.get('a',other.id),other)
  assert.equal(graph.edit('a',first.id,{updatedAt:first.updatedAt,object:'کرمان'}),undefined)
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON memory_terms BEGIN SELECT RAISE(ABORT,'broken'); END")
  assert.throws(()=>graph.edit('a',first.id,{object:'رشت'}),/broken/)
  assert.deepEqual(graph.recall('a','مشهد'),[revised])
})

test('old databases migrate in place and new expiry survives reopening and repeated facts', t => {
  const { graph, db } = setup(t)
  const item = {predicate:'موضوع',object:'نگارش'}
  const old = graph.remember('a',item)
  db.exec('ALTER TABLE memory_facts DROP COLUMN expiresAt; ALTER TABLE memory_facts DROP COLUMN sourceTurn')
  const migrated = new MemoryGraph(db)
  assert.deepEqual(migrated.list('a'),[old])
  for (const expiresAt of [1,'2030-02-31T00:00:00Z','2001','invalid']) {
    assert.throws(()=>migrated.edit('a',old.id,{expiresAt}),TypeError)
  }
  const expiresAt = '2099-12-01T00:00:00.000Z'
  migrated.edit('a',old.id,{expiresAt})
  assert.equal(new MemoryGraph(db).remember('a',item).expiresAt,expiresAt)
})

test('standing rules, ontology categories, 90-day exponential decay and entity degree centrality rank cleanly', t => {
  const { graph, db } = setup(t)
  const baseMs = Date.parse('2026-12-19T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })

  // 1. 90-day smooth exponential decay distinguishes 45-day vs 150-day facts (no 30-day cliff)
  const day150 = graph.remember('u', { predicate: 'گزارش', object: 'نسخه قدیمی بهار' })
  const day45 = graph.remember('u', { predicate: 'گزارش', object: 'نسخه پاییز' })
  db.prepare('UPDATE memory_facts SET updatedAt=? WHERE id=?').run(new Date(baseMs - 150 * 86_400_000).toISOString(), day150.id)
  db.prepare('UPDATE memory_facts SET updatedAt=? WHERE id=?').run(new Date(baseMs - 45 * 86_400_000).toISOString(), day45.id)
  assert.equal(graph.recall('u', 'گزارش', 1)[0].id, day45.id)

  // 2. A 240-day-old standing_rule resists decay and outranks a brand-new casual fact on the same 1-term query
  const rule = graph.remember('u', {
    predicate: 'گزارش',
    object: 'همیشه مبالغ گزارش را به تومان بنویس نه ریال',
    standing: true,
  })
  assert.equal(rule.standing, true)
  assert.equal(rule.category, 'standing_rule')
  db.prepare('UPDATE memory_facts SET updatedAt=? WHERE id=?').run(new Date(baseMs - 240 * 86_400_000).toISOString(), rule.id)
  const casualToday = graph.remember('u', { predicate: 'گزارش', object: 'یادداشت موقت امروز' })
  assert.equal(casualToday.standing, false)
  assert.equal(casualToday.category, 'fact')

  const ranked = graph.recall('u', 'گزارش', 4)
  assert.equal(ranked[0].id, rule.id, 'Standing rule must outrank casual 1-term match even after 240 days')
  assert.deepEqual(graph.standingRules('u').map(r => r.id), [rule.id])

  // 3. Re-mentioning the same (subject, predicate, object) without explicit standing flag preserves standing=true
  const touched = graph.remember('u', {
    predicate: 'گزارش',
    object: 'همیشه مبالغ گزارش را به تومان بنویس نه ریال',
    source: 'chat/999',
  })
  assert.equal(touched.standing, true)
  assert.equal(touched.category, 'standing_rule')

  // 4. Entity degree centrality breaks equal-timestamp ties in favor of well-connected project/person nodes
  const isolated = graph.remember('u', { subject: 'پروژه آلفا', subjectType: 'project', predicate: 'وضعیت', object: 'در انتظار' })
  const hub = graph.remember('u', { subject: 'پروژه بتا', subjectType: 'project', predicate: 'وضعیت', object: 'در حال اجرا' })
  graph.remember('u', { subject: 'پروژه بتا', subjectType: 'project', predicate: 'مدیر', object: 'سارا', objectType: 'person' })
  graph.remember('u', { subject: 'پروژه بتا', subjectType: 'project', predicate: 'مهلت', object: 'دی ۱۴۰۵', category: 'deadline' })
  const sameTs = new Date(baseMs - 10 * 86_400_000).toISOString()
  db.prepare('UPDATE memory_facts SET updatedAt=? WHERE id IN (?, ?)').run(sameTs, isolated.id, hub.id)
  assert.equal(graph.recall('u', 'وضعیت', 1)[0].id, hub.id)

  // 5. Legacy schema migration when category & standing columns are absent
  db.exec('DROP INDEX IF EXISTS memory_standing; ALTER TABLE memory_facts DROP COLUMN category; ALTER TABLE memory_facts DROP COLUMN standing')
  const reopened = new MemoryGraph(db)
  assert.equal(reopened.get('u', isolated.id).category, 'fact')
  assert.equal(reopened.get('u', isolated.id).standing, false)
})
