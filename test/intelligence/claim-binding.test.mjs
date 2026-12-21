import test from 'node:test'
import assert from 'node:assert/strict'
import { compareEvidence } from '../../api/adaptive.mjs'
import { evaluateGoalProof, guardFinalOutgoingReply } from '../../api/intelligence/claims.mjs'

const rows = new Map([
  ['a', { id: 'line-1' }],
  ['b', { id: 'line-2' }],
])
const simpleQuantities = s => s.match(/[0-9]+/g) || []
const cand = (a, b) => ({
  claims: [
    { text: 'الف ' + a, refs: ['a'] },
    { text: 'ب ' + b, refs: ['b'] },
  ],
})

test('T013 & T014: compareEvidence detects E02 subject/value swaps, sign/date/column/unit swaps, while accepting reordered identical claims and exact Rial/Toman conversions', () => {
  // E01: identical subject-value bindings -> no conflict (`false`)
  assert.equal(compareEvidence([cand(10, 20), cand(10, 20)], rows, simpleQuantities, false), false)

  // E02: swapped values between الف and ب ({10, 20} vs {20, 10}) -> MUST detect conflict (`true`)!
  assert.equal(compareEvidence([cand(10, 20), cand(20, 10)], rows, simpleQuantities, false), true)

  // E03: changed value (20 -> 30) -> conflict (`true`)
  assert.equal(compareEvidence([cand(10, 20), cand(10, 30)], rows, simpleQuantities, false), true)

  // Order permutation without changing subject-value-ref binding -> no conflict (`false`)
  const reordered = {
    claims: [
      { text: 'ب 20', refs: ['b'] },
      { text: 'الف 10', refs: ['a'] },
    ],
  }
  assert.equal(compareEvidence([cand(10, 20), reordered], rows, simpleQuantities, false), false)

  // Exact Rial <-> Toman conversion for same subject & ref (200,000 Toman === 2,000,000 Rial) -> no conflict (`false`)
  const tomanCand = { claims: [{ text: 'سهم نیما ۲۰۰,۰۰۰ تومان', refs: ['a'] }] }
  const rialEquivalentCand = { claims: [{ text: 'سهم نیما ۲,۰۰۰,۰۰۰ ریال', refs: ['a'] }] }
  const rialMismatchCand = { claims: [{ text: 'سهم نیما ۲۰۰,۰۰۰ ریال', refs: ['a'] }] }
  assert.equal(compareEvidence([tomanCand, rialEquivalentCand], rows, simpleQuantities, false), false)
  assert.equal(compareEvidence([tomanCand, rialMismatchCand], rows, simpleQuantities, false), true)

  // Sign / polarity swap (+50 vs -50 or بدهکار vs بستانکار) -> conflict (`true`)
  const posCand = { claims: [{ text: 'تراز نیما +50000 تومان', refs: ['a'] }] }
  const negCand = { claims: [{ text: 'تراز نیما -50000 تومان', refs: ['a'] }] }
  assert.equal(compareEvidence([posCand, negCand], rows, simpleQuantities, false), true)

  const creditorCand = { claims: [{ text: 'نیما بستانکار 50000 تومان', refs: ['a'] }] }
  const debtorCand = { claims: [{ text: 'نیما بدهکار 50000 تومان', refs: ['a'] }] }
  assert.equal(compareEvidence([creditorCand, debtorCand], rows, simpleQuantities, false), true)

  // Date swap (1405/09/10 vs 1405/10/09 with identical digit set!) -> conflict (`true`)
  const date1 = { claims: [{ text: 'موعد قبض ۱۴۰۵/۰۹/۱۰ مبلغ ۵۰۰۰۰ تومان', refs: ['a'] }] }
  const date2 = { claims: [{ text: 'موعد قبض ۱۴۰۵/۱۰/۰۹ مبلغ ۵۰۰۰۰ تومان', refs: ['a'] }] }
  assert.equal(compareEvidence([date1, date2], rows, simpleQuantities, false), true)

  // Column / field swap ("فروش 100 و هزینه 40" vs "فروش 40 و هزینه 100") -> conflict (`true`)
  const col1 = { claims: [{ text: 'فروش 100 و هزینه 40', refs: ['a'] }] }
  const col2 = { claims: [{ text: 'فروش 40 و هزینه 100', refs: ['a'] }] }
  assert.equal(compareEvidence([col1, col2], rows, simpleQuantities, false), true)
})

test('T015 & T016: evaluateGoalProof separates inline draft text from external send receipts, and guardFinalOutgoingReply blocks ungrounded external completion claims', () => {
  // Inline text authoring goal: non-empty draft text is sufficient proof ONLY if external send did not occur
  const draftOk = evaluateGoalProof(
    { proofKind: 'draft_text_inline', forbidExternalSend: true },
    { draftText: 'متن پیش‌نویس آماده شد.', externalSendEffectsCount: 0 },
  )
  assert.equal(draftOk.verified, true)
  assert.equal(draftOk.status, 'completed_inline_draft')

  const draftViolated = evaluateGoalProof(
    { proofKind: 'draft_text_inline', forbidExternalSend: true },
    { draftText: 'متن', externalSendEffectsCount: 1 },
  )
  assert.equal(draftViolated.verified, false)

  // External send goal: draft alone is NOT delivery, demo receipt is NOT real delivery, unknown_delivery is NOT verified
  assert.equal(
    evaluateGoalProof({ proofKind: 'external_effect_receipt', channel: 'mattermost' }, { ownerUid: 'u1', effects: [] }).verified,
    false,
  )
  assert.equal(
    evaluateGoalProof(
      { proofKind: 'external_effect_receipt', channel: 'mattermost' },
      { ownerUid: 'u1', effects: [{ id: 'e1', uid: 'u1', channel: 'mattermost', status: 'unknown_delivery' }] },
    ).status,
    'unknown_delivery',
  )
  assert.equal(
    evaluateGoalProof(
      { proofKind: 'external_effect_receipt', channel: 'mattermost' },
      { ownerUid: 'u1', effects: [{ id: 'e2', uid: 'u1', channel: 'mattermost', status: 'verified', receipt: { isDemo: true } }] },
    ).status,
    'demo_receipt_only',
  )
  assert.equal(
    evaluateGoalProof(
      { proofKind: 'external_effect_receipt', channel: 'mattermost' },
      { ownerUid: 'u1', effects: [{ id: 'e3', uid: 'u1', channel: 'mattermost', status: 'verified', receipt: { postId: 'p1' } }] },
    ).verified,
    true,
  )

  // Outgoing reply guard corrects false external post/order completion sentences when no verified effect exists
  const corrected = guardFinalOutgoingReply('پیامت رو در مترمست ارسال کردم.\nمتن آماده است.', {
    receipts: [],
    verifiedEffects: [],
  })
  assert.doesNotMatch(corrected, /در مترمست ارسال کردم/u)
  assert.match(corrected, /پیامی در کانال یا گروه بیرونی ارسال نشده/u)
})
