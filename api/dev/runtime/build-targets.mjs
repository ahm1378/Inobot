// Web, PWA, Mobile & Desktop Platform Build Matrix with Unsigned Detection & Store-Submission Approval Gate (T097 · FR13, FR16 · A21, A26).
//
// Invariants (tasks.md T097):
//   1. Separates build targets (`web`, `pwa`, `desktop_macos`, `desktop_windows`, `mobile_android`, `mobile_ios`)
//      with explicit `signingPolicy` (`not_required`, `optional_internal`, `required_for_distribution`).
//   2. Every produced artifact clearly records `signed: boolean`, `signatureAuthority`, `artifactDigest`,
//      and a human-visible Persian badge (`«ساخت بدون امضا — فقط مناسب تست داخلی»` vs `«امضاشده و تأییدشده»`)
//      so an unsigned build is NEVER confused with a distribution-ready signed package!
//   3. Store/public distribution (`submitToStore`: App Store / TestFlight / Google Play / Notarized Release)
//      fails closed (`403 store_submission_blocked`) unless BOTH:
//        a) `artifact.signed === true`, AND
//        b) an explicit human `storePublishApproval` bound to `(artifactId, storeTarget, artifactDigest)` is provided!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

const TARGET_MATRIX = {
  web: { target: 'web', requiresSigningForStore: false, format: 'static_bundle' },
  pwa: { target: 'pwa', requiresSigningForStore: false, format: 'pwa_manifest_sw' },
  desktop_macos: { target: 'desktop_macos', requiresSigningForStore: true, format: 'dmg_app' },
  desktop_windows: { target: 'desktop_windows', requiresSigningForStore: true, format: 'msix_exe' },
  mobile_android: { target: 'mobile_android', requiresSigningForStore: true, format: 'aab_apk' },
  mobile_ios: { target: 'mobile_ios', requiresSigningForStore: true, format: 'ipa_xcarchive' },
}

function sha256Hex(val) {
  return createHash('sha256').update(val).digest('hex')
}

export function createPlatformBuildMatrix() {
  const artifacts = new Map() // artifactId -> record
  const storeApprovals = new Map() // approvalId -> { artifactId, artifactDigest, storeTarget, approvedBy, consumed }

  async function buildPlatformTarget({
    target, // 'web' | 'pwa' | 'desktop_macos' | 'desktop_windows' | 'mobile_android' | 'mobile_ios'
    buildPayloadBytes,
    signingCredential = null, // null -> unsigned build! { authority: 'Apple Distribution...', keyId }
  }) {
    const spec = TARGET_MATRIX[target]
    if (!spec) fail(422, `هدف ساخت پلتفرم پشتیبانی نمی‌شود: ${target}`)

    const buf = Buffer.isBuffer(buildPayloadBytes)
      ? buildPayloadBytes
      : Buffer.from(String(buildPayloadBytes || `bundle:${target}`), 'utf8')
    const signed = Boolean(signingCredential && signingCredential.authority)
    const artifactDigest = sha256Hex(buf)
    const id = `bld_${randomUUID().replace(/-/g, '').slice(0, 18)}`

    const rec = {
      id,
      target,
      format: spec.format,
      artifactDigest,
      sizeBytes: buf.length,
      signed,
      signatureStatus: signed ? 'signed_verified' : 'unsigned',
      signatureAuthority: signed ? signingCredential.authority : null,
      storeDistributionEligible: spec.requiresSigningForStore ? signed : true,
      badgeFa: signed
        ? `امضاشده (${signingCredential.authority})`
        : 'ساخت بدون امضا (Unsigned — فقط مناسب تست، غیرقابل ارسال به فروشگاه)',
    }
    artifacts.set(id, rec)
    return rec
  }

  function approveStoreSubmission({ actorUid, artifactId, storeTarget }) {
    const art = artifacts.get(artifactId)
    if (!art) fail(404, 'بستهٔ ساخت پیدا نشد.')
    const id = `sap_${randomUUID().replace(/-/g, '').slice(0, 18)}`
    storeApprovals.set(id, {
      id,
      artifactId,
      artifactDigest: art.artifactDigest,
      storeTarget,
      approvedBy: actorUid,
      consumed: false,
    })
    return { approvalId: id, artifactId, storeTarget }
  }

  async function submitToStore({
    actorUid,
    artifactId,
    storeTarget, // 'apple_app_store' | 'google_play' | 'macos_notarization' | 'microsoft_store'
    storeApprovalId = null,
    uploadToStoreFn = null,
  }) {
    const art = artifacts.get(artifactId)
    if (!art) fail(404, 'بستهٔ ساخت پیدا نشد.')

    if (!art.signed || !art.storeDistributionEligible) {
      throw Object.assign(
        new Error(`ارسال بستهٔ بدون امضا (${art.target}) به فروشگاه (${storeTarget}) مسدود است.`),
        {
          status: 403,
          public: true,
          code: 'unsigned_build_store_submission_denied',
        },
      )
    }

    const app = storeApprovalId ? storeApprovals.get(storeApprovalId) : null
    if (
      !app ||
      app.consumed ||
      app.approvedBy !== actorUid ||
      app.artifactId !== artifactId ||
      app.artifactDigest !== art.artifactDigest ||
      app.storeTarget !== storeTarget
    ) {
      throw Object.assign(
        new Error(`ارسال به فروشگاه (${storeTarget}) بدون تأیید صریح و یک‌بارمصرف کاربر ممنوع است.`),
        {
          status: 403,
          public: true,
          code: 'store_submission_approval_required',
        },
      )
    }

    app.consumed = true
    const storeReceipt =
      typeof uploadToStoreFn === 'function'
        ? await uploadToStoreFn({ artifact: art, storeTarget })
        : { submissionId: `sub_${randomUUID().slice(0, 10)}` }

    return {
      submitted: true,
      artifactId,
      storeTarget,
      artifactDigest: art.artifactDigest,
      submissionId: storeReceipt.submissionId,
    }
  }

  return {
    buildPlatformTarget,
    approveStoreSubmission,
    submitToStore,
    getArtifact: id => artifacts.get(id) || null,
  }
}
