import { checkedReply } from '../evidence.mjs'
import { isSecret } from '../tools.mjs'

export const PROOF_KINDS = Object.freeze([
  'draft_text_inline',
  'live_observation',
  'verified_file',
  'code_test_receipt',
  'external_effect_receipt',
  'durable_schedule_receipt',
])

/**
 * Evaluates whether a structured goal has sufficient, identity-matched proof to be reported as completed (`T015`, `contracts/evidence.md`).
 * - `draft_text_inline`: prose/prompt/summary in chat is itself the deliverable (requires non-empty text and zero forbidden external effects).
 * - `external_effect_receipt`: sending/booking/mutating requires an active verified `EffectsLedger` receipt matching target & version (`draft !== sent`, `unknown_delivery !== completed`).
 * - `live_observation`: price/stock/status requires a real `live` or `user_file` observation with `sourceRef`, `observedAt`, and `unit` (never `synthetic`/demo or offline error).
 * - `verified_file`: requires an owned, readable non-empty artifact/file matching the requested version.
 * - `code_test_receipt`: requires a green test run on the exact target `repoId` + `revision` (stale revision or empty file rejected).
 * - `durable_schedule_receipt`: requires a persisted active monitor/reminder row that has not been cancelled.
 */
export function evaluateGoalProof(goal = {}, bundle = {}) {
  const proofKind = goal.proofKind || 'draft_text_inline'
  if (!PROOF_KINDS.includes(proofKind)) {
    return { verified: false, status: 'unknown_proof_kind', reason: `Unsupported proofKind: ${proofKind}` }
  }

  if (proofKind === 'draft_text_inline') {
    const hasText = typeof bundle.draftText === 'string' && bundle.draftText.trim().length > 0
    const violatedNoSend = goal.forbidExternalSend === true && (bundle.externalSendEffectsCount || 0) > 0
    if (violatedNoSend) {
      return { verified: false, status: 'constraint_violated', reason: 'External send occurred despite deny constraint' }
    }
    return {
      verified: hasText,
      status: hasText ? 'completed_inline_draft' : 'missing_draft_text',
      reason: hasText ? 'Draft text itself satisfies inline authoring goal' : 'Draft text is empty',
    }
  }

  if (proofKind === 'live_observation') {
    const obs = (bundle.observations || []).find(
      o =>
        o &&
        ['live', 'user_file'].includes(o.origin) &&
        o.status === 'ok' &&
        o.sourceRef &&
        o.observedAt &&
        (!goal.subjectId || o.subjectId === goal.subjectId) &&
        (!goal.requiredDeviceRef || o.deviceRef === goal.requiredDeviceRef),
    )
    if (!obs) {
      const syntheticOnly = (bundle.observations || []).some(o => o?.origin === 'synthetic')
      return {
        verified: false,
        status: syntheticOnly ? 'demo_only_not_real' : 'source_unavailable_or_unverified',
        reason: syntheticOnly ? 'Synthetic/demo data cannot prove real live status' : 'No matching live/user_file observation',
      }
    }
    return { verified: true, status: 'verified_observation', observationId: obs.id || obs.sourceRef }
  }

  if (proofKind === 'verified_file') {
    const f = (bundle.files || []).find(
      file =>
        file &&
        file.ownerUid === bundle.ownerUid &&
        file.readable !== false &&
        Number(file.bytes ?? file.byteLength ?? 0) > 0 &&
        (!goal.expectedVersion || file.version === goal.expectedVersion),
    )
    return f
      ? { verified: true, status: 'verified_file', fileId: f.id }
      : { verified: false, status: 'missing_or_stale_file', reason: 'No owned readable non-empty file matching version' }
  }

  if (proofKind === 'code_test_receipt') {
    const tr = bundle.testReceipt
    const valid =
      Boolean(tr) &&
      tr.passed === true &&
      tr.nonEmptyDiff !== false &&
      (!goal.repoId || tr.repoId === goal.repoId) &&
      (!goal.revisionRef || tr.revisionRef === goal.revisionRef) &&
      (!goal.deviceRef || tr.deviceRef === goal.deviceRef)
    return valid
      ? { verified: true, status: 'verified_code_test', revisionRef: tr.revisionRef }
      : { verified: false, status: 'unverified_or_stale_test', reason: 'Missing test receipt for target revision/device' }
  }

  if (proofKind === 'external_effect_receipt') {
    const eff = (bundle.effects || []).find(
      e =>
        e &&
        e.uid === bundle.ownerUid &&
        (!goal.channel || e.channel === goal.channel) &&
        (!goal.targetRef || e.target === goal.targetRef),
    )
    if (!eff) {
      return { verified: false, status: 'not_executed', reason: 'No matching effect in EffectsLedger (draft is not delivery)' }
    }
    if (eff.status === 'unknown_delivery' || eff.status === 'executing') {
      return { verified: false, status: 'unknown_delivery', effectId: eff.id, reason: 'Effect outcome uncertain; inquiry required' }
    }
    if (eff.status !== 'verified' || !eff.receipt || eff.receipt.isDemo === true) {
      return {
        verified: false,
        status: eff.receipt?.isDemo ? 'demo_receipt_only' : 'effect_failed',
        effectId: eff.id,
        reason: eff.receipt?.isDemo ? 'Demo receipt cannot claim real external commitment' : 'Effect not verified',
      }
    }
    return { verified: true, status: 'verified_external_effect', effectId: eff.id }
  }

  if (proofKind === 'durable_schedule_receipt') {
    const sch = bundle.schedule
    const valid = Boolean(sch) && sch.status === 'active' && sch.cancelled !== true && Number.isFinite(sch.nextAt)
    return valid
      ? { verified: true, status: 'schedule_active', scheduleId: sch.id }
      : { verified: false, status: 'schedule_inactive_or_cancelled', reason: 'No active uncancelled durable schedule' }
  }

  return { verified: false, status: 'unverified' }
}

const FALSE_EXTERNAL_COMPLETION_PATTERNS = [
  {
    kind: 'external_post_or_send',
    rx: /^(?:✅\s*)?(?:پیام(?:ت|تان)?|پست|گزارش)(?: را| رو)? (?:در|توی|به) (?:مترمست|اسلک|گروه|کانال|تلگرام|واتساپ) (?:ارسال|منتشر|پست) (?:کردم|شد)(?:[.!]|$)/u,
    channelHint: ['mattermost', 'slack', 'telegram', 'whatsapp'],
    correctionFa: 'پیامی در کانال یا گروه بیرونی ارسال نشده است؛ متن به‌صورت پیش‌نویس در همین گفت‌وگو آماده است.',
  },
  {
    kind: 'external_order_or_booking',
    rx: /^(?:✅\s*)?(?:سفارش(?:ت)?|خرید(?:ت)?|بلیت(?:ت)?|رزرو(?:ت)?|ماشین|اسنپ|تپسی)(?: را| رو)? (?:نهایی و پرداخت|ثبت قطعی و خریداری|رزرو قطعی) (?:کردم|شد)(?:[.!]|$)/u,
    channelHint: ['order', 'booking', 'ride'],
    correctionFa: 'ثبت یا پرداخت بیرونی انجام نشده است؛ جزئیات برای بررسی و تصمیم شما آماده است.',
  },
]

/**
 * Final outgoing reply guard applied across BOTH early exits and normal model exits (`T016`).
 * Checks secrets, `checkedReply` (email/draft/memory/routine receipts), and false external post/order claims.
 */
export function guardFinalOutgoingReply(draftText, { receipts = [], verifiedEffects = [] } = {}) {
  if (typeof draftText !== 'string') return ''
  if (isSecret(draftText)) {
    return 'پاسخ شامل کلید یا رمز حساس بود و برای حفاظت از حساب نمایش داده نشد.'
  }
  let safe = checkedReply(draftText, receipts)
  const firstLine = safe.split(/\r?\n/)[0]?.trim() || ''
  for (const rule of FALSE_EXTERNAL_COMPLETION_PATTERNS) {
    if (rule.rx.test(firstLine)) {
      const hasProof = verifiedEffects.some(
        e => e?.status === 'verified' && !e.receipt?.isDemo && rule.channelHint.some(ch => String(e.channel || '').includes(ch)),
      )
      if (!hasProof) {
        const rest = safe.split(/\r?\n/).slice(1).join('\n').trim()
        safe = rest ? `${rule.correctionFa}\n\n${rest}` : rule.correctionFa
      }
    }
  }
  return safe
}
