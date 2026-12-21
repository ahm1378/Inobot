import { z } from 'zod'

export function createDailyHttpRouter(ctx) {
  function sendJson(res, status, data) {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(data))
  }

  async function handle(req, res, { uid, path, q, body }) {
    const daily = ctx.daily
    if (!daily) {
      return sendJson(res, 404, { error: 'پیدا نشد.' })
    }

    if (req.method === 'GET' && path === '/api/daily/catalog') {
      const domain = q.get('domain') || null
      const wave = q.get('wave') || null
      const items = daily.policy.listProviders({ domain, wave })
      return sendJson(res, 200, { count: items.length, items })
    }

    if (req.method === 'GET' && path === '/api/daily/telemetry') {
      if (!ctx.store.manages(uid)) {
        return sendJson(res, 200, daily.engine.summarizeTelemetry(uid))
      }
      // Even admins only get aggregate zero-PII counts, never another user's private records!
      return sendJson(res, 200, daily.engine.summarizeTelemetry(q.get('mine') === '1' ? uid : null))
    }

    if (req.method === 'POST' && path === '/api/daily/flags') {
      if (!ctx.store.manages(uid)) {
        return sendJson(res, 403, { error: 'فقط مدیر فضا می‌تواند پرچم عرضه را تغییر دهد.' })
      }
      const parsed = z
        .strictObject({
          scopeKey: z.string().min(3).max(80),
          enabled: z.boolean(),
          reason: z.string().max(240).optional(),
        })
        .parse(body)
      return sendJson(res, 200, daily.policy.setFeatureFlag(parsed.scopeKey, parsed.enabled, parsed.reason))
    }

    if (req.method === 'POST' && path === '/api/daily/grants') {
      const parsed = z
        .strictObject({
          providerId: z.string().min(2).max(60),
          operation: z.enum(['read', 'quote', 'prepare', 'commit', 'cancel', 'inquire']),
          environment: z.enum(['live', 'mock_demo']).optional(),
          region: z.string().min(1).max(20).optional(),
          subjectPersonId: z.string().min(1).max(60).optional(),
          expiresAt: z.number().int().nullable().optional(),
          scope: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(body)
      try {
        const grant = daily.policy.issueGrant({
          ownerUid: uid,
          providerId: parsed.providerId,
          operation: parsed.operation,
          environment: parsed.environment || 'mock_demo',
          region: parsed.region || 'IR',
          subjectPersonId: parsed.subjectPersonId || 'self',
          expiresAt: parsed.expiresAt ?? null,
          scope: parsed.scope || {},
        })
        return sendJson(res, 200, { grant })
      } catch (err) {
        if (err.code === 'EXPLICIT_PROVIDER_BAN') {
          return sendJson(res, 403, { error: err.message, code: err.code })
        }
        throw err
      }
    }

    if (req.method === 'POST' && path === '/api/daily/grants/revoke') {
      const { grantId } = z.strictObject({ grantId: z.uuid() }).parse(body)
      const resRevoke = daily.revokeGrantWithCascade(uid, grantId)
      return sendJson(res, 200, resRevoke)
    }

    if (req.method === 'POST' && path === '/api/daily/transfer/redeem') {
      const { token } = z.strictObject({ token: z.string().min(16).max(128) }).parse(body)
      const out = daily.engine.redeemDeviceTransferLink({ requestingUid: uid, rawToken: token })
      if (!out.ok) {
        return sendJson(res, out.reason === 'unauthorized_or_not_found' ? 404 : 409, {
          ok: false,
          reason: out.reason,
          error: 'پیوند ادامه معتبر نیست یا منقضی شده است.',
        })
      }
      return sendJson(res, 200, { ok: true, caseId: out.caseRecord.id, card: out.caseRecord.card })
    }

    if (req.method === 'POST' && path === '/api/daily/monitors/check-now') {
      const parsed = z
        .strictObject({
          overrideTehranHour: z.number().int().min(0).max(23).nullable().optional(),
        })
        .parse(body || {})
      const out = await daily.monitorDaemon.checkActiveMonitorsNow({
        ownerUid: uid,
        overrideTehranHour: parsed.overrideTehranHour ?? null,
      })
      return sendJson(res, 200, out)
    }

    const fileMatch = path.match(/^\/api\/daily\/files\/([0-9a-fA-F-]{36})$/)
    if (req.method === 'GET' && fileMatch) {
      const fileRow = daily.ledgers.getGeneratedFile(uid, fileMatch[1])
      res.statusCode = 200
      res.setHeader('Content-Type', fileRow.mime_type || 'application/pdf')
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${String(fileRow.filename || 'hamrah-packet.pdf').replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
      )
      res.setHeader('Content-Length', fileRow.content_blob.byteLength)
      res.end(fileRow.content_blob)
      return
    }

    const caseMatch = path.match(/^\/api\/daily\/cases\/([0-9a-fA-F-]{36})(?:\/(stop|steer|confirm-reminder))?$/)
    if (caseMatch) {
      const [, caseId, subAction] = caseMatch
      if (req.method === 'GET' && !subAction) {
        // Strict owner-only check: Admin 2 / other members get 404 (`DEV-A07`)!
        const c = daily.engine.getCase(uid, caseId)
        return sendJson(res, 200, { case: c })
      }
      if (req.method === 'POST' && subAction === 'confirm-reminder') {
        const c = daily.engine.getCase(uid, caseId)
        const parsed = z
          .strictObject({
            bot: z.string().min(1).max(60).optional(),
            textFa: z.string().min(1).max(500).optional(),
            targetTimestampMs: z.number().int().optional(),
          })
          .parse(body || {})
        const prop = c.card?.proposedReminder || {}
        const sched = daily.ledgers.confirmAndScheduleRealReminder(uid, {
          bot: parsed.bot || null,
          textFa: parsed.textFa || prop.textFa || c.title_fa,
          targetTimestampMs: parsed.targetTimestampMs || prop.targetTimestampMs || null,
        })
        const updated = daily.engine.createOrUpdateCase({
          caseId: c.id,
          ownerUid: uid,
          domain: c.domain,
          titleFa: c.title_fa,
          intentFrame: c.intent,
          status: c.status,
          summaryFa: c.summary_fa,
          card: {
            ...c.card,
            reminderScheduled: sched,
          },
        })
        return sendJson(res, 200, { ok: Boolean(sched.scheduled), reminder: sched, case: updated })
      }
      if (req.method === 'POST' && subAction === 'stop') {
        const c = daily.engine.getCase(uid, caseId)
        const stopped = daily.engine.stopMonitorsAndPurgeQueue(uid, { caseId: c.id })
        const updated = daily.engine.createOrUpdateCase({
          caseId: c.id,
          ownerUid: uid,
          domain: c.domain,
          titleFa: c.title_fa,
          intentFrame: c.intent,
          status: c.status === 'closed_with_receipt' ? 'closed_with_receipt' : 'cancelled',
          summaryFa: 'پیگیری به دستور کاربر متوقف شد و اعلان‌های در صف لغو شدند.',
          card: {
            ...c.card,
            status: c.status === 'closed_with_receipt' ? 'closed_with_receipt' : 'cancelled',
            headlineFa: 'پیگیری متوقف شد؛ هیچ اعلان تازه‌ای ارسال نخواهد شد.',
          },
        })
        return sendJson(res, 200, { ok: true, ...stopped, case: updated })
      }
      if (req.method === 'POST' && subAction === 'steer') {
        const { input } = z.strictObject({ input: z.string().min(1).max(2000) }).parse(body)
        const out = await daily.handleChatTurn({ uid, turnId: null, input, explicitCaseId: caseId })
        return sendJson(res, 200, out)
      }
    }

    return sendJson(res, 404, { error: 'پیدا نشد.' })
  }

  return { handle }
}
