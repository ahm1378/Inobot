import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import test from 'node:test'
import { selectSkills, skills } from './index.mjs'

const ids = (text, role) => selectSkills(text, role).map(skill => skill.id)

test('all packaged skills are discoverable, immutable and bounded in size', () => {
  const dirs = readdirSync(new URL('./', import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert.deepEqual(skills.map(skill => skill.id).sort(), dirs)
  for (const skill of skills) {
    assert.deepEqual(Object.keys(skill).sort(), ['id', 'instructions', 'title'])
    assert.ok(Object.isFrozen(skill))
    assert.ok(skill.instructions.length > 0 && skill.instructions.length <= 550)
  }
})

test('Persian, Arabic letter variants and English select relevant skills', () => {
  const examples = [
    ['منابع معتبر دربارهٔ این خبر را پیدا کن', 'research'],
    ['در وب جست‌وجو کن', 'research'],
    ['ایمیل‌های امروز رو خلاصه کن', 'inbox'],
    ['ایمیلامو نشون بده', 'inbox'],
    ['بازبینی کد و یافتن باگ را انجام بده', 'code-review'],
    ['Write a Python function that adds two numbers', 'code'],
    ['یادت بمونه من فارسی رو ترجیح می‌دم', 'memory'],
    ['لطفا پوشهٔ روی لپ‌تاپم رو بخون', 'computer'],
    ['فردا ساعت ۹ یادم بنداز', 'schedule'],
    ['یه ایمیل برای سارا بنویس', 'draft'],
    ['گزينه‌ها را مقايسه كن', 'compare'],
    ['صورت‌جلسهٔ دیروز رو خلاصه کن', 'meeting'],
    ['List a roadmap for this project', 'plan'],
  ]
  for (const [query, expected] of examples) assert.deepEqual(ids(query), [expected], query)
})

test('combines skills, breaking ties by role without including more than three', () => {
  assert.deepEqual(ids('روی لپ‌تاپم این کد رو بررسی کن').sort(), ['code-review', 'computer'])
  assert.deepEqual(ids('Compare the sources. Draft a reply.', 'writer'), ['draft', 'research', 'compare'])
  const chosen = selectSkills('Gmail inbox weekly summary, draft a reply, compare sources on my laptop')
  assert.equal(new Set(chosen).size, 3)
  assert.ok(chosen.every(skill => skills.includes(skill)))
  assert.deepEqual(ids('ادامه بده', 'researcher'), ['research'])
  assert.deepEqual(ids('ادامه بده', 'writer'), ['draft'])
  assert.deepEqual(ids('ادامه بده', 'developer'), ['code'])
})

test('avoids substring matches and untrusted routes', () => {
  assert.deepEqual(ids('سلام، حالت چطوره؟'), [])
  assert.deepEqual(ids('The presenter is describing a process'), [])
  assert.deepEqual(ids('   ', 'developer'), [])
  assert.deepEqual(ids('../../private/SKILL.md', '__proto__'), [])
  assert.deepEqual(ids({ text: 'inbox' }, 'writer'), [])
})
