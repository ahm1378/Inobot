import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../../api/store.mjs'
import { createMemory } from '../../memory/index.mjs'
import { createPreferences } from '../../api/preferences.mjs'
import { createGoalScopedContext } from '../../api/intelligence/context.mjs'

test('T041..T045: Typed memory classes, superseded fact replacement, one-off "فقط همین دفعه" override without mutating persistent preferences, homonymous person disambiguation, and honest no-history reporting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-recall-'))
  const store = openStore(dir)
  try {
    const memory = createMemory(store)
    const preferences = createPreferences(store, memory)
    preferences.enable('u1', true)
    const ctxBuilder = createGoalScopedContext(store, { memory, preferences })

    // 1. Persistent preference learned: informal friendly tone
    preferences.learn('u1', 'همیشه پاسخ هات صمیمی باشه', 'turn-pref-1')
    assert.ok(preferences.context('u1').some(s => /صمیمی/u.test(s)))

    // One-off ephemeral override: "فقط همین دفعه رسمی بنویس" -> applies to current turn ONLY, persistent preference remains 'صمیمی'!
    const turnOverride = preferences.resolveTurnStyle('u1', 'فقط همین دفعه یک نامه رسمی برای بانک بنویس')
    assert.equal(turnOverride.ephemeralTone, 'formal')
    assert.equal(turnOverride.persistedChanged, false)
    assert.ok(preferences.context('u1').some(s => /صمیمی/u.test(s)), 'Persistent preference must NOT be overwritten by one-off exception!')

    // 2. Old vs superseded fact version (`D16`): new office address supersedes old address
    const oldFact = ctxBuilder.recordTypedMemory('u1', {
      memoryClass: 'fact',
      tenant: 'org-alpha',
      subject: 'دفتر شرکت',
      predicate: 'نشانی',
      object: 'خیابان ولیعصر، پلاک ۱۲',
      source: 'user',
    })
    const newFact = ctxBuilder.recordTypedMemory('u1', {
      memoryClass: 'decision',
      tenant: 'org-alpha',
      subject: 'دفتر شرکت',
      predicate: 'نشانی',
      object: 'خیابان مطهری، پلاک ۸۸',
      supersedesId: oldFact.id,
      source: 'user',
    })
    assert.ok(newFact.id)

    const recalledAddr = ctxBuilder.retrieveForGoal('u1', {
      goalQuery: 'نشانی دفتر شرکت کجاست؟',
      tenant: 'org-alpha',
    })
    assert.equal(recalledAddr.activeRecords.length, 1)
    assert.match(recalledAddr.activeRecords[0].object, /مطهری/u)
    assert.ok(!recalledAddr.activeRecords.some(r => /ولیعصر/u.test(r.object)), 'Superseded fact must not be returned as active truth!')

    const otherOrgAddr = ctxBuilder.retrieveForGoal('u1', {
      goalQuery: 'نشانی دفتر شرکت کجاست؟',
      tenant: 'org-beta',
    })
    assert.equal(otherOrgAddr.activeRecords.length, 0, 'Cross-tenant/org shared topic must never leak!')

    // 3. Two homonymous people ("سارا محمدی") in different scopes are disambiguated, never merged!
    ctxBuilder.recordTypedMemory('u1', {
      memoryClass: 'commitment',
      subject: 'سارا محمدی',
      subjectQualifier: 'تیم محصول',
      predicate: 'تحویل مستند',
      object: 'سه‌شنبه ساعت ۱۰',
      source: 'user',
    })
    ctxBuilder.recordTypedMemory('u1', {
      memoryClass: 'commitment',
      subject: 'سارا محمدی',
      subjectQualifier: 'مالی',
      predicate: 'تحویل مستند',
      object: 'پنج‌شنبه ساعت ۱۴',
      source: 'user',
    })
    const homonymRes = ctxBuilder.retrieveForGoal('u1', {
      goalQuery: 'قرار تحویل مستند با سارا محمدی کی بود؟',
    })
    assert.equal(homonymRes.homonymConflict, true)
    assert.equal(homonymRes.disambiguationCandidates.length, 2)

    // 4. Honest no-history when querying an unrecorded topic (`D24`) + strict cross-tenant/owner zero leakage
    const missingRes = ctxBuilder.retrieveForGoal('u1', {
      goalQuery: 'شماره پرواز شیراز من چنده؟',
    })
    assert.equal(missingRes.hasMatchingHistory, false)
    assert.equal(missingRes.activeRecords.length, 0)

    const otherOwnerRes = ctxBuilder.retrieveForGoal('u2', {
      goalQuery: 'نشانی دفتر شرکت کجاست؟',
    })
    assert.equal(otherOwnerRes.activeRecords.length, 0, 'Zero cross-owner leakage')
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
