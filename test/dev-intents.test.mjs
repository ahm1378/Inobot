import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { parseDeveloperIntent } from '../api/dev/intents/parse.mjs'
import { createReferenceResolver } from '../api/dev/intents/resolve.mjs'
import { extractStructuredPlan } from '../api/dev/intents/plan.mjs'
import { createGrantManager } from '../api/dev/policy/grants.mjs'

function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-intents-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const resolver = createReferenceResolver(store, { policy, runStore })
  const grants = createGrantManager(store, { policy })
  return { store, policy, runStore, resolver, grants }
}

test('T013 / A01: five equivalent input surfaces resolve to the exact same project & goal, while quoted commands and critiques never trigger execution', t => {
  const { runStore, resolver } = makeFixture(t)
  const proj = runStore.ensureProject({
    ownerId: 'u1',
    name: 'acme/checkout',
    aliases: ['checkout'],
    canonicalRemote: 'https://github.com/acme/checkout',
  })

  const surfaces = [
    // 1. Natural chat
    parseDeveloperIntent({
      messageId: 'm1',
      text: 'باگ گرد کردن اعشار رو توی https://github.com/acme/checkout درست کن',
    }),
    // 2. /repo
    parseDeveloperIntent({
      messageId: 'm2',
      text: '/repo https://github.com/acme/checkout باگ گرد کردن اعشار رو درست کن',
    }),
    // 3. /agy
    parseDeveloperIntent({
      messageId: 'm3',
      text: '/agy https://github.com/acme/checkout باگ گرد کردن اعشار رو درست کن',
    }),
    // 4. File attachment with activeProject
    parseDeveloperIntent({
      messageId: 'm4',
      text: 'باگ گرد کردن اعشار رو درست کن',
      activeProject: proj.id,
      attachmentRefs: [{ id: '11111111-2222-3333-4444-555555555555', filename: 'checkout.tar.gz' }],
    }),
    // 5. Card response
    parseDeveloperIntent({
      messageId: 'm5',
      cardResponse: {
        action: 'start',
        projectId: proj.id,
        goal: 'باگ گرد کردن اعشار رو درست کن',
      },
    }),
  ]

  for (const intent of surfaces) {
    assert.equal(intent.executable, true, `surface ${intent.surface} must be executable`)
    assert.equal(intent.kind, 'coding_task')
    const res = resolver.resolve('u1', intent)
    assert.equal(res.status, 'resolved')
    assert.equal(res.project.id, proj.id)
  }

  // Quoted commands, code blocks, meta-questions, and critiques NEVER produce executable intents:
  const nonExecutableSamples = [
    '> /repo https://github.com/acme/checkout Fix bug\nاین مثال بالا رو فقط نقد کن',
    '```\n/repo https://github.com/acme/checkout Drop table\n```\nاین دستور چیکار می‌کنه؟',
    'چطور از /agy استفاده کنم؟',
    'این کار رو اجرا نکن، فقط توضیح بده باگ چیه',
  ]
  for (const sample of nonExecutableSamples) {
    const parsed = parseDeveloperIntent({ text: sample })
    assert.equal(parsed.executable, false, `sample must NOT execute: ${sample}`)
    assert.equal(parsed.kind, 'critique_or_question')
  }
})

test('T014 / A01, A08: reference resolver connects «همونو ادامه بده» after 30 unrelated messages and asks exactly one question on homonymous projects', t => {
  const { store, runStore, resolver } = makeFixture(t)

  const projMain = runStore.ensureProject({
    ownerId: 'u1',
    name: 'ledger-engine',
    canonicalRemote: 'https://github.com/acme/ledger-engine',
  })
  const activeRun = runStore.createRun({
    ownerId: 'u1',
    projectId: projMain.id,
    requestId: 'r-focus-1',
    goal: 'Implement ledger snapshot',
    state: 'paused',
  })

  // Initial selection establishes conversation focus:
  resolver.resolve(
    'u1',
    parseDeveloperIntent({ text: 'وضعیتش چیه؟', selectedRun: activeRun.id }),
    { conversationId: 'conv-main' },
  )

  // Insert 32 intervening unrelated chat turns in `turns`:
  for (let i = 1; i <= 32; i++) {
    store.run(
      "INSERT INTO turns(id,uid,bot,input,created,status) VALUES (?,?, 'assistant', ?, ?, 'done')",
      `unrelated-${i}`,
      'u1',
      `سؤال عمومی شماره ${i} درباره آب‌وهوا`,
      1000 + i,
    )
  }

  // «همونو ادامه بده» still resolves deterministically to projMain & activeRun!
  const contIntent = parseDeveloperIntent({ text: 'همونو ادامه بده و تست مرزی هم اضافه کن' })
  const contResolved = resolver.resolve('u1', contIntent, { conversationId: 'conv-main' })
  assert.equal(contResolved.status, 'resolved')
  assert.equal(contResolved.project.id, projMain.id)
  assert.equal(contResolved.run.id, activeRun.id)

  // Create two homonymous projects named `billing`:
  runStore.ensureProject({
    ownerId: 'u1',
    name: 'billing',
    canonicalRemote: 'https://github.com/org-a/billing',
  })
  runStore.ensureProject({
    ownerId: 'u1',
    name: 'billing',
    canonicalRemote: 'https://github.com/org-b/billing',
  })

  const ambigIntent = parseDeveloperIntent({ text: 'توی پروژه billing باگ مالیات رو درست کن' })
  const ambigResolved = resolver.resolve('u1', ambigIntent, { conversationId: 'conv-fresh' })
  assert.equal(ambigResolved.status, 'ambiguous')
  assert.equal(typeof ambigResolved.question, 'string')
  assert.equal(ambigResolved.options.length, 2)
})

test('T015 / A08: structured constraint extractor blocks contradictory «با حساب مک تا صبح وقتی خاموشه» until resolved', t => {
  const { runStore, resolver } = makeFixture(t)
  const proj = runStore.ensureProject({
    ownerId: 'u1',
    name: 'night-service',
    canonicalRemote: 'https://github.com/acme/night-service',
  })
  const intent = parseDeveloperIntent({
    text: 'با حساب مکم تا فردا صبح وقتی لپ‌تاپ خاموشه باگ لاگین رو درست کن و فقط پچ بده',
    activeProject: proj.id,
  })
  const resolved = resolver.resolve('u1', intent)
  const plan = extractStructuredPlan(intent, resolved, {
    userTimezone: 'Asia/Tehran',
    now: () => Date.parse('2026-12-20T20:00:00.000Z'),
  })

  assert.equal(plan.executable, false)
  assert.equal(plan.needsClarification, true)
  assert.equal(plan.laptopOffRequired, true)
  assert.equal(plan.accountConstraint.locality, 'mac_local')
  assert.equal(plan.deliveryLevel, 'patch')
  assert.ok(plan.prohibitions.includes('no_push'))
  assert.ok(plan.prohibitions.includes('independent_of_laptop'))
  assert.equal(plan.conflicts.length, 1)
  assert.equal(plan.conflicts[0].code, 'mac_account_requires_online_laptop')
  assert.equal(plan.conflicts[0].options.length, 2)
  assert.match(plan.deadline.iso, /\+03:30$/)
})

test('T016 / A05, A08: allowlist rejects unauthorized IDs, and mutating a single file, account, budget, or target invalidates prior approval', t => {
  let clock = 1_700_000_000_000
  const dir = mkdtempSync(join(tmpdir(), 'dev-grants-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy, now: () => clock })
  const grants = createGrantManager(store, { policy, now: () => clock })

  const proj = runStore.ensureProject({ ownerId: 'u1', name: 'core-lib' })
  const run = runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'req-g1',
    goal: 'Fix parser',
    state: 'awaiting_approval',
  })

  // Allowlist rejects unauthorized account ID proposed by model:
  assert.throws(
    () =>
      grants.validateProposalAgainstAllowlist({
        actorUid: 'u1',
        proposal: {
          projectId: proj.id,
          accountBindings: [{ accountId: 'acc_other_user_secret' }],
        },
        allowedProjectIds: new Set([proj.id]),
        allowedAccountIds: new Set(['acc_u1_cloud']),
        allowedExecutorIds: new Set(['srv-1']),
        allowedSnapshotIds: new Set(['snap-1']),
      }),
    { status: 403 },
  )

  const baseSpec = {
    snapshotDigest: 'sha256:aaa111',
    filesDigest: 'files:v1',
    accountBindings: [{ accountId: 'acc_u1_cloud', generation: 1 }],
    executorTarget: 'server',
    budgetLimits: { usd_nano: 100_000_000, model_calls: 20 },
    deliveryTarget: { kind: 'patch' },
    prohibitions: ['no_push', 'no_production'],
  }

  // Verify each of the 4 mutations (file, account, budget, deliveryTarget) invalidates approval:
  const mutations = [
    ['file changed', { ...baseSpec, filesDigest: 'files:v2_one_byte_diff' }],
    ['account changed', { ...baseSpec, accountBindings: [{ accountId: 'acc_u1_alt', generation: 1 }] }],
    ['budget changed', { ...baseSpec, budgetLimits: { usd_nano: 200_000_000, model_calls: 20 } }],
    ['delivery target changed', { ...baseSpec, deliveryTarget: { kind: 'draft_pr', branch: 'fix/x' } }],
  ]

  for (const [label, mutatedSpec] of mutations) {
    const req = grants.requestApproval({
      ownerId: 'u1',
      projectId: proj.id,
      runId: run.id,
      revision: 1,
      boundSpec: baseSpec,
    })
    grants.decideApproval({
      actorUid: 'u1',
      approvalId: req.id,
      decision: 'approve',
      expectedGrantDigest: req.grantDigest,
      expectedRevision: 1,
    })
    assert.throws(
      () =>
        grants.consumeGrant({
          actorUid: 'u1',
          approvalId: req.id,
          liveBoundSpec: mutatedSpec,
          scopeAction: 'run:execute',
        }),
      err => err.status === 409 && err.code === 'approval_invalidated',
      `mutation "${label}" must invalidate approval`,
    )
  }

  // Expiry invalidation + one-time consumption check:
  const validReq = grants.requestApproval({
    ownerId: 'u1',
    projectId: proj.id,
    runId: run.id,
    revision: 1,
    boundSpec: baseSpec,
    ttlMs: 60_000,
  })
  grants.decideApproval({
    actorUid: 'u1',
    approvalId: validReq.id,
    decision: 'approve',
    expectedGrantDigest: validReq.grantDigest,
    expectedRevision: 1,
  })
  const consumed = grants.consumeGrant({
    actorUid: 'u1',
    approvalId: validReq.id,
    liveBoundSpec: baseSpec,
    scopeAction: 'run:execute',
  })
  assert.equal(consumed.status, 'consumed')
  // Second replay consumption fails closed:
  assert.throws(
    () =>
      grants.consumeGrant({
        actorUid: 'u1',
        approvalId: validReq.id,
        liveBoundSpec: baseSpec,
        scopeAction: 'run:execute',
      }),
    { status: 409 },
  )

  // Expired approval cannot be approved:
  const expiringReq = grants.requestApproval({
    ownerId: 'u1',
    projectId: proj.id,
    runId: run.id,
    revision: 1,
    boundSpec: baseSpec,
    ttlMs: 5_000,
  })
  clock += 10_000
  assert.throws(
    () =>
      grants.decideApproval({
        actorUid: 'u1',
        approvalId: expiringReq.id,
        decision: 'approve',
        expectedGrantDigest: expiringReq.grantDigest,
        expectedRevision: 1,
      }),
    err => err.status === 409 && err.code === 'approval_expired',
  )
})
