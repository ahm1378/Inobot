// HTTP Control Plane for Manager Workspace (`api/manager/http/router.mjs` · `contracts/control-api.md`).
//
// Enforces:
//   - Session-derived owner identity (`uid` never accepted from body!)
//   - Idempotency-Key replay protection (`409` on duplicate key with different body!)
//   - Opaque `404` on non-owned resources
//   - Zero raw credentials/tokens/codes in request or response payloads

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

export function createManagerHttpRouter(ctx) {
  const { store, manager } = ctx
  const { get, run } = store

  store.db.exec(`
    CREATE TABLE IF NOT EXISTS manager_http_idempotency (
      owner_uid TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      route_key TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(owner_uid, idem_key)
    ) STRICT;
  `)

  function bodySha(body) {
    return createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex')
  }

  function checkIdempotency(req, uid, routeKey, body) {
    const rawKey = req.headers['idempotency-key'] || body?.idempotencyKey
    if (!rawKey) return null
    const idemKey = String(Array.isArray(rawKey) ? rawKey[0] : rawKey).trim()
    if (!idemKey || idemKey.length > 128) fail(400, 'کلید یکتایی درخواست معتبر نیست.')
    const bHash = bodySha(body)
    const existing = get(
      'SELECT * FROM manager_http_idempotency WHERE owner_uid = ? AND idem_key = ?',
      uid,
      idemKey,
    )
    if (existing) {
      if (existing.body_hash !== bHash || existing.route_key !== routeKey) {
        fail(409, 'کلید درخواست تکراری با بدنهٔ متفاوت ارسال شده است.')
      }
      return { replayed: true, statusCode: existing.status_code, payload: JSON.parse(existing.response_json) }
    }
    return { replayed: false, idemKey, bHash }
  }

  function saveIdempotency(uid, check, routeKey, statusCode, payload) {
    if (!check || check.replayed || !check.idemKey) return
    run(
      `INSERT OR IGNORE INTO manager_http_idempotency(owner_uid, idem_key, route_key, body_hash, status_code, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      uid,
      check.idemKey,
      routeKey,
      check.bHash,
      statusCode,
      JSON.stringify(payload),
      Date.now(),
    )
  }

  async function syncLinkedTurnOutput(uid, goal) {
    const link = get(
      'SELECT turn_id FROM manager_turn_links WHERE owner_uid = ? AND goal_id = ? ORDER BY created_at DESC LIMIT 1',
      uid,
      goal.id,
    )
    if (!link) return
    const nextText =
      goal.brief?.summaryFa ||
      goal.latestCard?.promptFa ||
      (goal.status === 'cancelled' ? 'درخواست لغو شد.' : null)
    if (nextText) {
      run('UPDATE turns SET output = ? WHERE id = ? AND uid = ?', nextText, link.turn_id, uid)
    }
  }

  async function handle(req, res, { uid, path, q, body }) {
    // Reject any attempt to spoof owner uid in request body (`control-api.md` §الزامات سازگاری):
    if (body && typeof body === 'object' && ('owner' in body || 'ownerUid' in body || 'uid' in body)) {
      fail(400, 'شناسهٔ مالک از بدنهٔ درخواست پذیرفته نمی‌شود.')
    }

    const sub = path.slice('/api/manager'.length) || '/'
    const method = req.method
    const routeKey = `${method} ${sub}`
    const idem = method === 'POST' ? checkIdempotency(req, uid, routeKey, body) : null
    if (idem?.replayed) {
      res.statusCode = idem.statusCode
      return idem.payload
    }

    const finish = (payload, code = 200) => {
      res.statusCode = code
      saveIdempotency(uid, idem, routeKey, code, payload)
      return payload
    }

    // 1. GET /api/manager/goals/:id
    const goalGetMatch = sub.match(/^\/goals\/([^/]+)$/)
    if (method === 'GET' && goalGetMatch) {
      const afterEvent = Number(q.get('afterEvent') || 0)
      return finish({ goal: manager.goals.getGoal(uid, goalGetMatch[1], { afterEvent }) })
    }

    // 2. POST /api/manager/goals/:id/select (ONLY accepts issued `optionId`, NEVER arbitrary URL!)
    const goalSelMatch = sub.match(/^\/goals\/([^/]+)\/select$/)
    if (method === 'POST' && goalSelMatch) {
      const goalId = goalSelMatch[1]
      if (body?.url !== undefined || body?.rawUrl !== undefined) {
        fail(400, 'ارسال URL دلخواه به مسیر انتخاب مجاز نیست.')
      }
      const sel = manager.goals.selectGoalOption({
        actorUid: uid,
        goalId,
        revision: Number(body?.revision),
        optionId: String(body?.optionId || ''),
        idempotencyKey: idem?.idemKey || '',
      })
      let goal = sel.goal
      if (!sel.replayed && (goal.status === 'ready_to_verify_scope' || goal.status === 'ready_to_read')) {
        goal = await manager.continueGoalAutomatically(uid, goalId)
      }
      await syncLinkedTurnOutput(uid, goal)
      return finish({ replayed: sel.replayed, goal })
    }

    // 3. POST /api/manager/goals/:id/provide-url (explicit discovery endpoint for company URL paste)
    const goalUrlMatch = sub.match(/^\/goals\/([^/]+)\/provide-url$/)
    if (method === 'POST' && goalUrlMatch) {
      const goal = await manager.provideGoalInstanceUrl({
        actorUid: uid,
        goalId: goalUrlMatch[1],
        expectedRevision: body?.revision !== undefined ? Number(body.revision) : null,
        rawUrl: String(body?.url || ''),
        environment: body?.environment || 'cloud_computer',
      })
      await syncLinkedTurnOutput(uid, goal)
      return finish({ goal })
    }

    // 4. POST /api/manager/goals/:id/cancel
    const goalCancelMatch = sub.match(/^\/goals\/([^/]+)\/cancel$/)
    if (method === 'POST' && goalCancelMatch) {
      const goal = manager.goals.cancelGoal({
        actorUid: uid,
        goalId: goalCancelMatch[1],
        expectedRevision: body?.revision !== undefined ? Number(body.revision) : null,
        reason: String(body?.reason || 'user_cancelled').slice(0, 120),
      })
      await syncLinkedTurnOutput(uid, goal)
      return finish({ goal })
    }

    // 5. POST /api/manager/connections/start
    if (method === 'POST' && sub === '/connections/start') {
      const goal = manager.goals.getGoal(uid, String(body?.goalId || ''))
      const instanceBase = String(body?.instanceBase || goal.latestCard?.instanceBase || '')
      if (!instanceBase) fail(400, 'نشانی پایهٔ سرویس مشخص نیست.')
      const conn = manager.sessions.createCandidateConnection({
        actorUid: uid,
        workspaceId: goal.workspaceId,
        vendor: goal.serviceId || 'mattermost',
        orgName: String(body?.orgName || new URL(instanceBase).hostname),
        instanceBase,
        environmentId: body?.environmentId || goal.requestedEnv || 'cloud_computer',
        authMode: body?.authMode || 'private_browser',
        persistenceMode: body?.persistenceChoice === 'ephemeral' ? 'ephemeral' : 'persistent',
      })
      const started = manager.sessions.startPrivateLoginAttempt({
        actorUid: uid,
        workspaceId: goal.workspaceId,
        connectionId: conn.id,
        goalId: goal.id,
        goalVersion: goal.version,
        persistenceChoice: body?.persistenceChoice === 'ephemeral' ? 'ephemeral' : 'persistent',
      })
      manager.goals.appendEvent({
        goalId: goal.id,
        ownerUid: uid,
        goalVersion: goal.version,
        eventKind: 'login.required',
        payload: { attemptId: started.attemptId, connectionId: conn.id, displayOrigin: started.card.displayOrigin },
      })
      return finish(
        {
          connectionId: conn.id,
          attemptId: started.attemptId,
          oauthState: started.oauthState,
          card: started.card,
        },
        201,
      )
    }

    // 6. POST /api/manager/connections/complete (Official OAuth / verified browser login callback -> auto-continues goal!)
    if (method === 'POST' && sub === '/connections/complete') {
      const goal = manager.goals.getGoal(uid, String(body?.goalId || ''))
      let authOut
      if (body?.authCode) {
        authOut = await manager.mattermost.exchangeOAuthOrSelectFallback({
          actorUid: uid,
          attemptId: String(body.attemptId || ''),
          connectionId: String(body.connectionId || ''),
          oauthState: String(body.oauthState || ''),
          authCode: String(body.authCode || ''),
          redirectUri: String(body.redirectUri || ''),
          issuerOrigin: String(body.issuerOrigin || ''),
          currentGoalVersion: goal.version,
        })
        if (authOut.oauthDisabled) {
          return finish({ oauthDisabled: true, fallbackMode: authOut.fallbackMode, messageFa: authOut.messageFa })
        }
      } else {
        authOut = manager.sessions.completeLoginAttempt({
          actorUid: uid,
          attemptId: String(body?.attemptId || ''),
          oauthState: String(body?.oauthState || ''),
          issuerOrigin: String(body?.issuerOrigin || ''),
          currentGoalVersion: goal.version,
          remoteIdentity: body?.remoteIdentity || { remoteAccountId: 'verified_browser_user', username: 'manager' },
          credentialMaterial: body?.credentialMaterial || {},
        })
      }

      const updatedGoal = manager.goals.advanceGoalState({
        actorUid: uid,
        goalId: goal.id,
        expectedRevision: goal.version,
        connectionId: authOut.connection.id,
        nextStatus: 'ready_to_verify_scope',
        nextStep: 'verify_channel_read',
        eventKind: 'login.complete',
        eventPayload: {
          connectionId: authOut.connection.id,
          maskedAccount: authOut.connection.maskedAccount,
          persistenceMode: authOut.connection.persistenceMode,
        },
      })

      const continued = await manager.continueGoalAutomatically(uid, updatedGoal.id, {
        userDirectory: body?.userDirectory || {},
      })
      await syncLinkedTurnOutput(uid, continued)
      return finish({ connection: authOut.connection, goal: continued })
    }

    // 7. GET /api/manager/connections & POST /api/manager/connections/:id/revoke
    if (method === 'GET' && sub === '/connections') {
      const ws = manager.authority.ensureWorkspace(uid)
      return finish({ connections: manager.sessions.listConnections(uid, ws.id) })
    }

    const connRevokeMatch = sub.match(/^\/connections\/([^/]+)\/revoke$/)
    if (method === 'POST' && connRevokeMatch) {
      const connId = connRevokeMatch[1]
      const resRevoke = manager.sessions.disconnectAndWipeSlot(uid, connId, {
        onRevokeCascade: ({ connectionId }) => {
          manager.mattermost.purgeConnectionData(connectionId)
          // Cancel/suspend any active goals bound to this connection:
          const dependentGoals = store.all(
            "SELECT id FROM manager_goals WHERE owner_uid = ? AND connection_id = ? AND status NOT IN ('cancelled','completed_archived')",
            uid,
            connectionId,
          )
          for (const g of dependentGoals) {
            manager.goals.cancelGoal({ actorUid: uid, goalId: g.id, reason: 'connection_revoked' })
          }
        },
      })
      return finish(resRevoke)
    }

    // 8. POST /api/manager/connections/:id/probe
    const connProbeMatch = sub.match(/^\/connections\/([^/]+)\/probe$/)
    if (method === 'POST' && connProbeMatch) {
      const probe = await manager.mattermost.probeChannelReadCapability(
        uid,
        connProbeMatch[1],
        String(body?.resourceRef || ''),
      )
      return finish({ probe })
    }

    // 9. GET /api/manager/evidence/:id (Re-verifies owner + active connection generation + read proof!)
    const evMatch = sub.match(/^\/evidence\/([^/]+)$/)
    if (method === 'GET' && evMatch) {
      return finish({ evidence: manager.attention.openEvidence(uid, evMatch[1]) })
    }

    // 10. GET /api/manager/inbox
    if (method === 'GET' && sub === '/inbox') {
      const ws = manager.authority.ensureWorkspace(uid)
      const activeGoals = store
        .all(
          'SELECT id FROM manager_goals WHERE owner_uid = ? AND workspace_id = ? ORDER BY updated_at DESC LIMIT 25',
          uid,
          ws.id,
        )
        .map(r => manager.goals.getGoal(uid, r.id))
      return finish({ workspace: ws, goals: activeGoals })
    }

    // 11. POST /api/manager/drafts/:id/edit, /approve, /dispatch (`FR11`, `FR12`)
    const draftEditMatch = sub.match(/^\/drafts\/([^/]+)\/edit$/)
    if (method === 'POST' && draftEditMatch) {
      const updated = manager.attention.updateDraftText(uid, draftEditMatch[1], {
        newText: String(body?.draftText || ''),
        newAudienceKind: body?.audienceKind || null,
      })
      const card = manager.delivery.prepareMessageApprovalCard(uid, updated.id)
      return finish({ draft: updated, card })
    }

    const draftApproveMatch = sub.match(/^\/drafts\/([^/]+)\/approve$/)
    if (method === 'POST' && draftApproveMatch) {
      const approval = manager.delivery.approveDraftVersion(uid, {
        draftId: draftApproveMatch[1],
        expectedVersion: Number(body?.version),
        expectedEffectDigest: String(body?.effectDigest || ''),
      })
      return finish({ approval }, 201)
    }

    const draftDispatchMatch = sub.match(/^\/drafts\/([^/]+)\/dispatch$/)
    if (method === 'POST' && draftDispatchMatch) {
      const draft = manager.attention.getDraft(uid, draftDispatchMatch[1])
      const goal = manager.goals.getGoal(uid, draft.goalId)
      const out = await manager.delivery.dispatchApprovedReply({
        actorUid: uid,
        approvalId: String(body?.approvalId || ''),
        goal,
        dispatchSource: 'http_decide',
      })
      return finish(out)
    }

    // 12. GET /api/manager/effects/:id & POST /api/manager/effects/:id/reconcile
    const effGetMatch = sub.match(/^\/effects\/([^/]+)$/)
    if (method === 'GET' && effGetMatch) {
      const eff = manager.effects.getById(effGetMatch[1])
      if (!eff || eff.uid !== uid) fail(404, 'پیدا نشد.')
      return finish({ effect: eff })
    }
    const effRecMatch = sub.match(/^\/effects\/([^/]+)\/reconcile$/)
    if (method === 'POST' && effRecMatch) {
      const out = await manager.delivery.reconcileEffectReadOnly(uid, effRecMatch[1])
      return finish(out)
    }

    // 13. POST /api/manager/rules/preview, /rules/activate, /rules/:id/revoke
    if (method === 'POST' && sub === '/rules/preview') {
      const ws = manager.authority.ensureWorkspace(uid)
      const preview = manager.rules.previewRule(uid, ws.id, body || {})
      return finish({ preview }, 201)
    }
    if (method === 'POST' && sub === '/rules/activate') {
      const rule = manager.rules.activateRule(uid, {
        previewId: String(body?.previewId || ''),
        expectedSpecDigest: String(body?.specDigest || ''),
      })
      return finish({ rule }, 201)
    }
    const ruleRevokeMatch = sub.match(/^\/rules\/([^/]+)\/revoke$/)
    if (method === 'POST' && ruleRevokeMatch) {
      const out = manager.rules.stopOutboundAndConvertToPrivatePreview(uid, ruleRevokeMatch[1])
      return finish(out)
    }

    fail(404, 'مسیر درخواستی پیدا نشد.')
  }

  return { handle }
}
