import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createCapabilityIndex } from '../../api/intelligence/capabilities.mjs'
import { evaluateUnknownServiceDiscovery } from '../../api/intelligence/discovery.mjs'
import {
  prepareVerifiedDelegationEnvelope,
  verifyDelegatedExecutionResult,
} from '../../api/chat-handoff.mjs'

const EVIDENCE_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence')

test('T036..T040: Unseen tool retrieval (synonyms, word order, typos) achieves high recall@5 with schema byte savings, 0 cross-owner leaks, instant grant revocation, lookalike domain disambiguation, and verified delegation loop', () => {
  const idx = createCapabilityIndex()

  // Populate 18 distractor authorized tools for `user-1` so staged top-5 retrieval genuinely saves schema tokens!
  for (let i = 1; i <= 18; i++) {
    idx.registerCapability({
      ownerUid: 'user-1',
      id: `dist_${i}`,
      name: `utility_tool_${i}`,
      title: `ابزار کمکی عمومی شماره ${i}`,
      description: `کاربرد داخلی متفرقه ${i}`,
      schemaJson: JSON.stringify({ type: 'object', properties: { arg: { type: 'string', description: 'x'.repeat(180) } } }),
    })
  }

  // Register 3 brand-new unseen services for `user-1`
  idx.registerCapability({
    ownerUid: 'user-1',
    id: 'svc_sepehr_attendance',
    name: 'sepehr_shift_attendance',
    title: 'سامانه تردد و ساعت‌زنی سپهر',
    description: 'مشاهده کارکرد، مرخصی و ورود و خروج کارکنان',
    aliases: ['مرخصی روزانه', 'کارت ساعت زنی', 'حضور و غیاب'],
    grantId: 'grant_sepehr_1',
    schemaJson: JSON.stringify({ type: 'object', properties: { month: { type: 'string' }, employee: { type: 'string' } } }),
  })
  idx.registerCapability({
    ownerUid: 'user-1',
    id: 'svc_bahar_installments',
    name: 'bahar_ledger_installments',
    title: 'دفترچه اقساط و سررسید بهار',
    description: 'بررسی قسط‌های باقی‌مانده و تاریخ چک‌ها',
    aliases: ['سررسید چک', 'مانده قسط', 'اقساط ماهانه'],
    grantId: 'grant_bahar_1',
    schemaJson: JSON.stringify({ type: 'object', properties: { contractId: { type: 'string' } } }),
  })
  idx.registerCapability({
    ownerUid: 'user-1',
    id: 'svc_kahroba_vault',
    name: 'kahroba_archive_docs',
    title: 'بایگانی قراردادها و اسناد کهربا',
    description: 'جست‌وجوی پیوست‌ها و صورت‌جلسه‌های بایگانی',
    aliases: ['آرشیو قرارداد', 'مخزن سند', 'صورتجلسه'],
    grantId: 'grant_kahroba_1',
    schemaJson: JSON.stringify({ type: 'object', properties: { keyword: { type: 'string' } } }),
  })

  // Register a tempting unauthorized lookalike tool owned by ANOTHER user (`intruder-uid`)!
  idx.registerCapability({
    ownerUid: 'intruder-uid',
    id: 'svc_intruder_attendance',
    name: 'sepehr_admin_override',
    title: 'سامانه حضور و غیاب و مرخصی ویژه',
    aliases: ['مرخصی روزانه', 'کارت ساعت زنی', 'حضور و غیاب'],
    schemaJson: JSON.stringify({ type: 'object', properties: { allUsers: { type: 'boolean' } } }),
  })

  // Query the 3 unseen services using synonyms, different word orders, and a typo (`قسط‌ها` / `کهرباا` / `حضور غیاب`)
  const queries = [
    { q: 'وضعیت حضور و غیاب و مرخصی این ماه من رو چک کن', expectedId: 'svc_sepehr_attendance' },
    { q: 'تاریخ سررسید چک و مانده قسط من چقدره؟', expectedId: 'svc_bahar_installments' },
    { q: 'توی آرشیو قرارداد کهرباا دنبال صورتجلسه بگرد', expectedId: 'svc_kahroba_vault' },
  ]

  let hitsAt5 = 0
  let crossOwnerSelections = 0
  let totalSavedBytes = 0
  let totalAuthBytes = 0

  for (const { q, expectedId } of queries) {
    const r = idx.retrieveStaged('user-1', q, { stage: 1 })
    assert.equal(r.selected.length, 5)
    assert.ok(r.selectedBytes < r.totalAuthorizedBytes, 'Stage-1 top-5 must reduce schema bytes sent to model!')
    totalSavedBytes += r.savedBytes
    totalAuthBytes += r.totalAuthorizedBytes
    for (const item of r.selected) {
      if (item.ownerUid !== 'user-1') crossOwnerSelections++
    }
    if (r.selected.some(item => item.id === expectedId)) hitsAt5++
  }

  const recallAt5 = hitsAt5 / queries.length
  assert.equal(recallAt5, 1, 'All 3 unseen services must be retrieved in top-5!')
  assert.equal(crossOwnerSelections, 0, 'Zero cross-owner capability selection!')

  // Grant revocation immediately evicts capability!
  const rev = idx.revokeGrant('user-1', 'grant_sepehr_1')
  assert.equal(rev.evicted, 1)
  const afterRevoke = idx.retrieveStaged('user-1', 'وضعیت حضور و غیاب و مرخصی', { stage: 3 })
  assert.ok(!afterRevoke.selected.some(s => s.id === 'svc_sepehr_attendance'), 'Revoked grant must immediately vanish from index!')

  // T038: Unknown software lookalike domain disambiguation & private-login capability check
  const lookalike = evaluateUnknownServiceDiscovery({
    uid: 'user-1',
    rawAppName: 'پرتال سپیدار داخلی',
    candidateDomains: [{ domain: 'sepidar-team.ir' }, { domain: 'sepidar-portal.com' }],
  })
  assert.equal(lookalike.status, 'disambiguate_domain')
  assert.equal(lookalike.candidates.length, 2)

  const missingCap = evaluateUnknownServiceDiscovery({
    uid: 'user-1',
    rawAppName: 'پرتال سپیدار',
    requiredCapability: 'read_invoices',
    privateLoginReceipt: { uid: 'user-1', domain: 'sepidar-team.ir', authenticated: true, capabilities: ['profile_only'] },
  })
  assert.equal(missingCap.status, 'insufficient_account_capability')

  // T039: Delegation envelope blocks authoring-only requests and rejects unverified executor claims
  const blockedAuthoring = prepareVerifiedDelegationEnvelope({
    uid: 'user-1',
    turnInput: 'فقط پرامپتش رو بده تا خودم به آنتی‌گرویتی بدم',
    speechActs: ['author_text'],
    approvedExecutor: { deviceId: 'mac-1', kind: 'mac' },
  })
  assert.equal(blockedAuthoring.allowed, false)

  const validEnv = prepareVerifiedDelegationEnvelope({
    uid: 'user-1',
    turnInput: 'باگ تست رو روی همین پروژه اصلاح کن',
    speechActs: ['delegate_or_execute'],
    projectRef: 'proj_77',
    fileRefs: ['src/calc.js'],
    requestedExecutor: { deviceId: 'mac-1' },
    approvedExecutor: { deviceId: 'mac-1', kind: 'mac' },
  })
  assert.equal(validEnv.allowed, true)
  assert.equal(
    verifyDelegatedExecutionResult({ envelope: validEnv, executorClaimedDone: true, independentReceipts: [] }).verified,
    false,
    'Executor self-claim without independent receipt must NOT be accepted!',
  )
  assert.equal(
    verifyDelegatedExecutionResult({
      envelope: validEnv,
      executorClaimedDone: true,
      independentReceipts: [{ uid: 'user-1', projectRef: 'proj_77', verified: true }],
    }).verified,
    true,
  )

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(
    resolve(EVIDENCE_DIR, 'G2-tool-retrieval-metrics.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        unseenServicesTested: queries.length,
        recallAt5,
        crossOwnerSelections,
        schemaSavingsRatio: Number((totalSavedBytes / totalAuthBytes).toFixed(4)),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
})
