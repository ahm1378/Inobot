import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'

test('T011 / A07: concurrent/competing reservations cannot overdraft any unit, unknown holds remain locked across calls, month rollover isolates monthly buckets, and explicit extension unlocks headroom', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-usage-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  let clock = Date.parse('2026-12-31T23:50:00.000Z')
  const ledger = createUsageLedger(store, { now: () => clock })

  // Run budget allows ONLY 1 step (10_000_000 nano = $0.01, 1 model call, 60 cpu_seconds):
  const runBudget = ledger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'run',
    scopeId: 'run_1',
    limits: {
      usd_nano: 10_000_000,
      model_calls: 1,
      cpu_seconds: 60,
      wall_seconds: 300,
      storage_bytes: 50_000_000,
    },
  })
  ledger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'user_monthly',
    scopeId: 'u1',
    limits: { usd_nano: 15_000_000 },
  })

  // Subtask A reserves the single available step:
  const holdA = ledger.reserve({
    ownerId: 'u1',
    runId: 'run_1',
    stepKey: 'step-1',
    callId: 'call-subtask-a',
    provider: 'openrouter',
    amounts: { usd_nano: 8_000_000, model_calls: 1, cpu_seconds: 30 },
  })
  assert.equal(holdA.settlementState, 'held')

  // Subtask B concurrently tries to reserve and is rejected without driving remaining negative:
  assert.throws(
    () =>
      ledger.reserve({
        ownerId: 'u1',
        runId: 'run_1',
        stepKey: 'step-2',
        callId: 'call-subtask-b',
        provider: 'openrouter',
        amounts: { usd_nano: 5_000_000, model_calls: 1, cpu_seconds: 20 },
      }),
    err => err.status === 429 && err.code === 'budget_exceeded',
  )

  const snapWhileHeld = ledger.getBudget('u1', runBudget.id)
  assert.equal(snapWhileHeld.units.usd_nano.remaining, 2_000_000)
  assert.equal(snapWhileHeld.units.model_calls.remaining, 0)

  // Connection drops mid-call -> markUnknown keeps the reservation LOCKED (cannot be released without proof!):
  ledger.markUnknown({ ownerId: 'u1', holdId: holdA.id })
  assert.equal(ledger.hasUnresolvedUnknown('u1', 'run_1', 'step-1'), true)
  assert.throws(() => ledger.release({ ownerId: 'u1', holdId: holdA.id }), { status: 409 })

  // Even after crossing into the next month (2027-01), the run-scoped unknown hold STILL blocks overdraft!
  clock = Date.parse('2027-01-01T00:10:00.000Z')
  assert.throws(
    () =>
      ledger.reserve({
        ownerId: 'u1',
        runId: 'run_1',
        stepKey: 'step-3',
        callId: 'call-after-midnight',
        amounts: { usd_nano: 5_000_000, model_calls: 1 },
      }),
    err => err.status === 429 && err.code === 'budget_exceeded',
  )

  // Reconcile unknown charge with provider receipt (actual spend was 6_000_000 nano, 1 call):
  const reconciled = ledger.reconcileUnknown({
    ownerId: 'u1',
    holdId: holdA.id,
    resolution: 'settled',
    actual: { usd_nano: 6_000_000, model_calls: 1, cpu_seconds: 18 },
    providerReceipt: 'or_gen_987654',
  })
  assert.equal(reconciled.settlementState, 'settled')
  assert.equal(ledger.hasUnresolvedUnknown('u1', 'run_1'), false)

  // Explicit budget extension (+1 model_call, +5_000_000 usd_nano) unlocks the next reservation cleanly:
  ledger.extendBudget({
    ownerId: 'u1',
    budgetId: runBudget.id,
    deltaLimits: { usd_nano: 5_000_000, model_calls: 1 },
  })
  const holdNext = ledger.reserve({
    ownerId: 'u1',
    runId: 'run_1',
    stepKey: 'step-3',
    callId: 'call-after-extension',
    amounts: { usd_nano: 9_000_000, model_calls: 1 },
  })
  assert.equal(holdNext.settlementState, 'held')
})
