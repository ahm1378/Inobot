// Mac & Enterprise Host -> Hamrah Server Handover Orchestrator with Strict Independence Boundary (T063 · FR03, FR04, FR10 · A12, A22).
//
// Enforces the 3 exact states required by T063 acceptance & contracts/execution.md §1:
//   1. Disconnect BEFORE `seal`:
//        readiness = 'transferring' / 'incomplete', canCloseLaptop = false, independent = false.
//        Reports exact remaining chunks/files ("... قطعه هنوز منتقل نشده. فعلاً لپ‌تاپ رو باز نگه دار.").
//   2. Disconnect AFTER `seal` BEFORE durable queue & preflight receipt (`handover.confirmed`):
//        readiness = 'checking' ('sealed_awaiting_confirmation'), canCloseLaptop = false, independent = false.
//        `seal` only certifies source integrity — NEVER server independence!
//   3. AFTER `confirmHandover` commits durable preflight + `dev_steps` queue + `handover.confirmed`:
//        readiness = 'independent', canCloseLaptop = true. The originating Mac or enterprise host
//        can be completely disconnected (`deviceOffline = true`, `deviceCallsDuringRun === 0`) and
//        the server completes the run end-to-end!

import { buildChunkedTransferManifest } from '../snapshots/chunked-transfer.mjs'
import { fail } from '../../store.mjs'

export function createDeviceToServerHandover({
  transferManager,
  preflightManager,
  eventEngine = null,
}) {
  if (!transferManager || !preflightManager) {
    fail(500, 'پیش‌نیازهای سرویس Handover به سرور کامل نیست.')
  }

  function startTransferFromInventory({
    actorUid,
    projectId,
    runId,
    inventory,
    chunkSizeBytes,
  }) {
    const manifest = buildChunkedTransferManifest(inventory, { chunkSizeBytes })
    const session = transferManager.initUpload({
      actorUid,
      projectId,
      baseSha: manifest.baseSha,
      files: manifest.files,
      omissions: manifest.omissions,
    })
    return {
      uploadId: session.uploadId,
      runId,
      manifest,
      missingChunks: session.missingChunks,
      readiness: 'transferring',
      canCloseLaptop: false,
      independent: false,
      userMessageFa:
        session.missingChunks.length > 0
          ? `${session.missingChunks.length} قطعه هنوز منتقل نشده است. فعلاً لپ‌تاپ را باز نگه دار.`
          : 'در حال آماده‌سازی مهر یکپارچگی منبع؛ هنوز لپ‌تاپ را نبند.',
    }
  }

  function uploadChunksBatch({
    actorUid,
    uploadId,
    manifest,
    chunkShasToSend,
  }) {
    let uploadedNow = 0
    let skippedDeduplicated = 0
    for (const sha of chunkShasToSend) {
      const buf = manifest.chunkPayloads.get(sha)
      if (!buf) fail(422, `محتوای قطعه در دستگاه یافت نشد: ${sha}`)
      const res = transferManager.putChunk({
        actorUid,
        uploadId,
        chunkSha256: sha,
        data: buf,
      })
      if (res.deduplicated) skippedDeduplicated++
      else uploadedNow++
    }
    const status = transferManager.getUploadStatus(actorUid, uploadId)
    return {
      uploadId,
      uploadedNow,
      skippedDeduplicated,
      missingChunks: status.missingChunks,
      readiness: 'transferring',
      canCloseLaptop: false,
      independent: false,
      userMessageFa:
        status.missingChunks.length > 0
          ? `${status.missingChunks.length} قطعه هنوز منتقل نشده است. فعلاً لپ‌تاپ را باز نگه دار.`
          : 'همهٔ قطعه‌ها رسید؛ در انتظار Seal و تأیید نهایی سرور. هنوز لپ‌تاپ را نبند.',
    }
  }

  function inspectStatusOnDeviceDisconnect({
    actorUid,
    runId,
    uploadId,
  }) {
    const uploadStatus = transferManager.getUploadStatus(actorUid, uploadId)
    if (uploadStatus.state !== 'sealed' || !uploadStatus.sealedSnapshotId) {
      return {
        phase: 'disconnected_before_seal',
        readiness: uploadStatus.state === 'invalidated' ? 'invalidated' : 'transferring',
        canCloseLaptop: false,
        independent: false,
        missingChunksCount: uploadStatus.missingChunks.length,
        missingChunks: uploadStatus.missingChunks,
        userMessageFa: `${uploadStatus.missingChunks.length} قطعه هنوز منتقل نشده است. انتقال ناقص ماند؛ برای ادامه، دستگاه را وصل کن.`,
      }
    }

    const latestReceipt = preflightManager.getLatestReceipt(actorUid, runId)
    const isConfirmedIndependent = Boolean(
      latestReceipt &&
        latestReceipt.readiness === 'independent' &&
        latestReceipt.canCloseLaptop &&
        latestReceipt.snapshotId === uploadStatus.sealedSnapshotId,
    )

    if (!isConfirmedIndependent) {
      // CRITICAL T063 INVARIANT: Disconnecting AFTER seal but BEFORE durable handover receipt is NOT independent!
      return {
        phase: 'disconnected_after_seal_before_receipt',
        readiness: 'checking',
        canCloseLaptop: false,
        independent: false,
        sealedSnapshotId: uploadStatus.sealedSnapshotId,
        userMessageFa:
          'منبع Seal شده اما رسید پایدار صف سرور (handover.confirmed) هنوز صادر نشده است؛ کار هنوز مستقل از دستگاه نیست.',
      }
    }

    return {
      phase: 'confirmed_server_independent',
      readiness: 'independent',
      canCloseLaptop: true,
      independent: true,
      receiptId: latestReceipt.id,
      sealedSnapshotId: uploadStatus.sealedSnapshotId,
      userMessageFa: latestReceipt.userMessageFa,
    }
  }

  function sealSourceOnly({
    actorUid,
    uploadId,
    liveSourceInventory = null,
  }) {
    const sealed = transferManager.sealUpload({
      actorUid,
      uploadId,
      liveSourceInventory,
    })
    return {
      uploadId,
      sealedSnapshotId: sealed.snapshot.id,
      manifestDigest: sealed.snapshot.manifestDigest,
      // Even after seal, `canCloseLaptop` MUST remain false until `confirmHandover` succeeds!
      readiness: 'checking',
      canCloseLaptop: false,
      independent: false,
      userMessageFa: 'منبع کد با موفقیت Seal شد؛ در حال ثبت پایدار در صف سرور و صدور گواه استقلال.',
    }
  }

  async function confirmServerHandover({
    actorUid,
    runId,
    uploadId,
    requestId,
    profileId,
    gitProfileId = null,
    registryProfileId = null,
    remoteUrl = '',
    registryUrls = [],
    requiresMacVpn = false,
    approvalId = null,
    boundGrantSpec = null,
  }) {
    const uploadStatus = transferManager.getUploadStatus(actorUid, uploadId)
    if (uploadStatus.state !== 'sealed' || !uploadStatus.sealedSnapshotId) {
      throw Object.assign(
        new Error('پیش از Seal کامل منبع، امکان تأیید Handover مستقل وجود ندارد.'),
        { status: 409, public: true, code: 'handover_source_not_sealed' },
      )
    }

    const receipt = await preflightManager.runPreflight({
      actorUid,
      runId,
      requestId,
      snapshotId: uploadStatus.sealedSnapshotId,
      profileId,
      gitProfileId,
      registryProfileId,
      remoteUrl,
      registryUrls,
      requiresMacVpn,
      approvalId,
      boundGrantSpec,
      commitHandover: true,
    })

    // Confirm `handover.confirmed` was durably written to `dev_run_events` when independent:
    let confirmedEventSeq = null
    if (receipt.canCloseLaptop && eventEngine) {
      const page = eventEngine.listEvents(actorUid, runId, { afterSeq: 0, limit: 200 })
      const ev = [...page.events].reverse().find(e => e.kind === 'handover.confirmed')
      if (!ev) {
        fail(500, 'رویداد handover.confirmed در دفتر رویدادها یافت نشد.')
      }
      confirmedEventSeq = ev.seq
    }

    return {
      receipt,
      confirmedEventSeq,
      canCloseLaptop: receipt.canCloseLaptop,
      independent: receipt.readiness === 'independent',
      readiness: receipt.readiness,
      snapshotId: uploadStatus.sealedSnapshotId,
      userMessageFa: receipt.userMessageFa,
    }
  }

  return {
    startTransferFromInventory,
    uploadChunksBatch,
    sealSourceOnly,
    confirmServerHandover,
    inspectStatusOnDeviceDisconnect,
  }
}
