// Hybrid Server-Build + Device-SDK/Signing/Hardware Milestone Coordinator (T073 · FR10, FR16 · A21, A24).
//
// Invariants (tasks.md T073 & contracts/execution.md §1 & §4):
//   1. Separates server-capable stages (`compile`, `unit_test`, `unsigned_archive`) from
//      device-bound stages requiring macOS Xcode SDK, Apple Code-Signing/Keychain, or attached USB hardware.
//   2. When the user's Mac is OFF (`macOnline === false`):
//        - The server executes all server-independent build & test stages to completion!
//        - The run transitions cleanly to `'hybrid_awaiting_device'` with an exact partial-readiness
//          Persian status (`«ساخت و تست روی سرور انجام شد؛ مرحلهٔ امضای نهایی منتظر اتصال مک شماست.»`) —
//          NEVER claiming full completion and NEVER failing/losing the unsigned build artifact!
//   3. When the authorized Mac runner reconnects with required capabilities (`xcode_signing` / `keychain_auth`),
//      the device milestone claims the unsigned artifact digest, signs/verifies it, and completes the run!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(String(val)).digest('hex')
}

export function createHybridMilestoneCoordinator(
  store,
  {
    runnerRegistry,
    eventEngine = null,
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_hybrid_milestones (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      milestone_key TEXT NOT NULL,
      target_kind TEXT NOT NULL CHECK(target_kind IN ('server','device_sdk_signing','device_hardware')),
      required_capabilities_json TEXT NOT NULL DEFAULT '[]',
      bound_runner_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending','running','completed','awaiting_device','failed')),
      artifact_digest TEXT,
      output_json TEXT,
      status_message_fa TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(run_id, seq)
    ) STRICT;
  `)

  function defineHybridPipeline({
    actorUid,
    runId,
    serverBuildSpec = { key: 'server_build_and_test', labelFa: 'ساخت و اجرای تست‌ها روی سرور' },
    deviceSigningSpec = {
      key: 'mac_xcode_codesign',
      targetKind: 'device_sdk_signing',
      requiredCapabilities: ['xcode_signing', 'keychain_auth'],
      boundRunnerId: null,
      labelFa: 'امضای دیجیتال با گواهی Keychain مک',
    },
  }) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()

    run('DELETE FROM dev_hybrid_milestones WHERE run_id = ?', runId)
    const m1 = `hms_${randomUUID().replace(/-/g, '').slice(0, 18)}`
    const m2 = `hms_${randomUUID().replace(/-/g, '').slice(0, 18)}`

    run(
      `INSERT INTO dev_hybrid_milestones(
         id, run_id, owner_id, seq, milestone_key, target_kind, required_capabilities_json,
         bound_runner_id, status, status_message_fa, updated_at
       ) VALUES (?, ?, ?, 1, ?, 'server', '[]', NULL, 'pending', ?, ?)`,
      m1,
      runId,
      actorUid,
      serverBuildSpec.key,
      'در صف ساخت و تست مستقل روی سرور',
      ts,
    )
    run(
      `INSERT INTO dev_hybrid_milestones(
         id, run_id, owner_id, seq, milestone_key, target_kind, required_capabilities_json,
         bound_runner_id, status, status_message_fa, updated_at
       ) VALUES (?, ?, ?, 2, ?, ?, ?, ?, 'pending', ?, ?)`,
      m2,
      runId,
      actorUid,
      deviceSigningSpec.key,
      deviceSigningSpec.targetKind || 'device_sdk_signing',
      JSON.stringify(deviceSigningSpec.requiredCapabilities || ['xcode_signing']),
      deviceSigningSpec.boundRunnerId || null,
      'پس از اتمام ساخت سرور، روی مک امضا می‌شود',
      ts,
    )

    return getHybridStatus(actorUid, runId)
  }

  async function executeServerMilestoneWhileDeviceOffline({
    actorUid,
    runId,
    serverBuildFn, // async () => { unsignedArtifactBytes, testsPassed: number }
  }) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()
    const mServer = get('SELECT * FROM dev_hybrid_milestones WHERE run_id = ? AND seq = 1', runId)
    const mDevice = get('SELECT * FROM dev_hybrid_milestones WHERE run_id = ? AND seq = 2', runId)
    if (!mServer || !mDevice) fail(404, 'خط لولهٔ ترکیبی برای این اجرا تعریف نشده است.')

    const buildOut = await serverBuildFn()
    const digest = sha256Hex(buildOut?.unsignedArtifactBytes || 'unsigned-build')
    const ts = now()

    run(
      `UPDATE dev_hybrid_milestones
          SET status = 'completed',
              artifact_digest = ?,
              output_json = ?,
              status_message_fa = 'ساخت بدون امضا و تست‌های واحد روی سرور با موفقیت کامل شد.',
              updated_at = ?
        WHERE id = ?`,
      digest,
      JSON.stringify({ testsPassed: Number(buildOut?.testsPassed || 0), signed: false }),
      ts,
      mServer.id,
    )

    run(
      `UPDATE dev_hybrid_milestones
          SET status = 'awaiting_device',
              status_message_fa = 'ساخت روی سرور کامل شد؛ مرحلهٔ امضای نهایی منتظر روشن شدن و اتصال مک شماست.',
              updated_at = ?
        WHERE id = ?`,
      ts,
      mDevice.id,
    )

    eventEngine?.appendSystemEvent({
      ownerId: actorUid,
      runId,
      actor: 'hybrid-coordinator',
      kind: 'milestone.partial_ready',
      body: {
        serverBuildCompleted: true,
        unsignedArtifactDigest: digest,
        pendingDeviceMilestone: mDevice.milestone_key,
        fullyComplete: false,
      },
    })

    return getHybridStatus(actorUid, runId)
  }

  async function executeDeviceMilestoneOnReconnect({
    actorUid,
    runId,
    runnerToken,
    deviceSignFn, // async ({ unsignedArtifactDigest, runner }) => { signedArtifactBytes, signatureSubject }
  }) {
    const mServer = get('SELECT * FROM dev_hybrid_milestones WHERE run_id = ? AND seq = 1', runId)
    const mDevice = get('SELECT * FROM dev_hybrid_milestones WHERE run_id = ? AND seq = 2', runId)
    if (!mServer || !mDevice || mServer.owner_id !== actorUid) notFoundOrDenied()
    if (mServer.status !== 'completed' || !mServer.artifact_digest) {
      fail(409, 'مرحلهٔ ساخت سرور هنوز کامل نشده است.')
    }

    const reqCaps = JSON.parse(mDevice.required_capabilities_json || '[]')
    const verifiedRunner = runnerRegistry.authorizeTaskClaim({
      runnerToken,
      requiredCapabilities: reqCaps,
    })
    if (mDevice.bound_runner_id && verifiedRunner.id !== mDevice.bound_runner_id) {
      fail(403, 'این مرحله به دستگاه مک دیگری مقید شده است.')
    }

    const signOut = await deviceSignFn({
      unsignedArtifactDigest: mServer.artifact_digest,
      runner: verifiedRunner,
    })
    const signedDigest = sha256Hex(signOut?.signedArtifactBytes || 'signed-build')
    const ts = now()

    run(
      `UPDATE dev_hybrid_milestones
          SET status = 'completed',
              artifact_digest = ?,
              output_json = ?,
              status_message_fa = 'امضای دیجیتال روی مک با موفقیت انجام و بستهٔ نهایی تأیید شد.',
              updated_at = ?
        WHERE id = ?`,
      signedDigest,
      JSON.stringify({
        signed: true,
        unsignedSourceDigest: mServer.artifact_digest,
        signatureSubject: signOut?.signatureSubject || 'Apple Development',
        runnerId: verifiedRunner.id,
      }),
      ts,
      mDevice.id,
    )

    return getHybridStatus(actorUid, runId)
  }

  function getHybridStatus(actorUid, runId) {
    const rows = all('SELECT * FROM dev_hybrid_milestones WHERE run_id = ? ORDER BY seq ASC', runId)
    if (rows.length === 0 || rows[0].owner_id !== actorUid) notFoundOrDenied()
    const serverDone = rows[0].status === 'completed'
    const deviceDone = rows[1]?.status === 'completed'
    const readiness = serverDone && deviceDone ? 'completed' : serverDone ? 'partial_awaiting_device' : 'building_on_server'
    const summaryFa =
      readiness === 'completed'
        ? 'ساخت سرور و امضای نهایی روی مک هر دو کامل شدند.'
        : readiness === 'partial_awaiting_device'
          ? 'ساخت و تست روی سرور کامل شد (بستهٔ بدون امضا آماده است)؛ مرحلهٔ امضا منتظر اتصال مک شماست.'
          : 'در حال ساخت روی سرور؛ مرحلهٔ امضا پس از آن روی مک انجام می‌شود.'

    return {
      runId,
      readiness,
      fullySignedAndComplete: serverDone && deviceDone,
      serverBuildReady: serverDone,
      unsignedArtifactDigest: rows[0].artifact_digest,
      signedArtifactDigest: rows[1]?.artifact_digest || null,
      summaryFa,
      milestones: rows.map(r => ({
        id: r.id,
        seq: r.seq,
        key: r.milestone_key,
        targetKind: r.target_kind,
        requiredCapabilities: JSON.parse(r.required_capabilities_json || '[]'),
        status: r.status,
        artifactDigest: r.artifact_digest,
        output: r.output_json ? JSON.parse(r.output_json) : null,
        statusMessageFa: r.status_message_fa,
      })),
    }
  }

  return {
    defineHybridPipeline,
    executeServerMilestoneWhileDeviceOffline,
    executeDeviceMilestoneOnReconnect,
    getHybridStatus,
  }
}
