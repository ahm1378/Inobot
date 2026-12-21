// Cross-Service PersonMap, Board Status Mapper, Multi-Commitment Task Deduplication & Contradiction Detector
// (`T037`, `T038`, `T039`, `T040` · `FR10` · `A10`).

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { notFoundOpaque } from '../policy/authority.mjs'

const TASK_KEY_RE = /\b([A-Z]{2,10}-\d{1,6})\b/g

export function createCommitmentsEngine(store, { authority, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_person_directory (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      service_id TEXT NOT NULL,
      remote_user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      department TEXT NOT NULL DEFAULT '',
      org_label TEXT NOT NULL DEFAULT '',
      relation_note TEXT NOT NULL DEFAULT '',
      UNIQUE(workspace_id, service_id, remote_user_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_person_links (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      canonical_person_key TEXT NOT NULL,
      service_a TEXT NOT NULL,
      remote_id_a TEXT NOT NULL,
      service_b TEXT NOT NULL,
      remote_id_b TEXT NOT NULL,
      confirmed_by_manager INTEGER NOT NULL DEFAULT 1,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_board_tasks (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      board_service TEXT NOT NULL,
      task_key TEXT NOT NULL,
      title TEXT NOT NULL,
      assignee_remote_id TEXT,
      assignee_name TEXT NOT NULL DEFAULT '',
      raw_status TEXT NOT NULL,
      mapped_status TEXT NOT NULL CHECK(mapped_status IN ('open','in_progress','done','blocked','unknown_status')),
      due_at INTEGER,
      last_ci_status TEXT,
      last_ci_at INTEGER,
      updated_at INTEGER NOT NULL,
      UNIQUE(workspace_id, board_service, task_key)
    ) STRICT;
  `)

  // T037: Register directory entries & explicit revocable cross-service links.
  // Homonymous people WITHOUT a confirmed link remain strictly separate!
  function upsertDirectoryPerson(
    actorUid,
    workspaceId,
    { serviceId, remoteUserId, displayName, department = '', orgLabel = '', relationNote = '' },
  ) {
    authority.getWorkspace(actorUid, workspaceId)
    const id = 'mpd_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO manager_person_directory(id, owner_uid, workspace_id, service_id, remote_user_id, display_name, department, org_label, relation_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, service_id, remote_user_id) DO UPDATE SET
         display_name = excluded.display_name,
         department = excluded.department,
         org_label = excluded.org_label,
         relation_note = excluded.relation_note`,
      id,
      actorUid,
      workspaceId,
      serviceId,
      remoteUserId,
      displayName,
      department,
      orgLabel,
      relationNote,
    )
    return get(
      'SELECT * FROM manager_person_directory WHERE workspace_id = ? AND service_id = ? AND remote_user_id = ?',
      workspaceId,
      serviceId,
      remoteUserId,
    )
  }

  function linkPersonIdentities(actorUid, workspaceId, { canonicalKey, serviceA, remoteIdA, serviceB, remoteIdB }) {
    authority.getWorkspace(actorUid, workspaceId)
    const id = 'mpl_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO manager_person_links(
         id, owner_uid, workspace_id, canonical_person_key, service_a, remote_id_a, service_b, remote_id_b, confirmed_by_manager, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      id,
      actorUid,
      workspaceId,
      canonicalKey,
      serviceA,
      remoteIdA,
      serviceB,
      remoteIdB,
      now(),
    )
    return { linkId: id, canonicalKey }
  }

  function revokePersonLink(actorUid, linkId) {
    const row = get('SELECT * FROM manager_person_links WHERE id = ?', linkId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    run('UPDATE manager_person_links SET revoked_at = ? WHERE id = ?', now(), linkId)
    return { revoked: true, linkId }
  }

  // T037 & D07/D08/D09: Resolve a person mention safely — NEVER guess when two homonymous people match!
  function resolvePersonMention(actorUid, workspaceId, { nameQuery, qualifierHint = '' }) {
    authority.getWorkspace(actorUid, workspaceId)
    const candidates = all(
      'SELECT * FROM manager_person_directory WHERE owner_uid = ? AND workspace_id = ? AND display_name LIKE ?',
      actorUid,
      workspaceId,
      `%${nameQuery.trim()}%`,
    )
    if (candidates.length === 0) {
      return { status: 'not_found', candidates: [] }
    }
    // Group candidates that are explicitly linked by an active manager-confirmed link:
    const activeLinks = all(
      'SELECT * FROM manager_person_links WHERE owner_uid = ? AND workspace_id = ? AND revoked_at IS NULL',
      actorUid,
      workspaceId,
    )

    let filtered = candidates
    if (qualifierHint) {
      const q = qualifierHint.trim()
      const narrowed = candidates.filter(
        c => c.department.includes(q) || c.org_label.includes(q) || c.relation_note.includes(q),
      )
      if (narrowed.length > 0) filtered = narrowed
    }

    // Collapse linked cross-service identities of the SAME confirmed person:
    const distinctBuckets = []
    for (const cand of filtered) {
      const existingBucket = distinctBuckets.find(b =>
        b.members.some(m =>
          activeLinks.some(
            l =>
              (l.service_a === m.service_id &&
                l.remote_id_a === m.remote_user_id &&
                l.service_b === cand.service_id &&
                l.remote_id_b === cand.remote_user_id) ||
              (l.service_b === m.service_id &&
                l.remote_id_b === m.remote_user_id &&
                l.service_a === cand.service_id &&
                l.remote_id_a === cand.remote_user_id),
          ),
        ),
      )
      if (existingBucket) existingBucket.members.push(cand)
      else distinctBuckets.push({ primary: cand, members: [cand] })
    }

    if (distinctBuckets.length === 1) {
      return { status: 'resolved', person: distinctBuckets[0].primary, linkedAccounts: distinctBuckets[0].members }
    }

    return {
      status: 'ambiguous_person',
      questionFa: `منظورت کدام «${nameQuery}» است؟`,
      candidates: distinctBuckets.map(b => ({
        remoteUserId: b.primary.remote_user_id,
        serviceId: b.primary.service_id,
        displayName: b.primary.display_name,
        disambiguatorFa: [b.primary.department, b.primary.org_label, b.primary.relation_note].filter(Boolean).join(' · '),
      })),
    }
  }

  // T038: Ingest board tasks with explicit status mapping; missing due dates are NEVER marked overdue,
  // and unmapped board statuses are flagged `unknown_status`!
  function ingestBoardTasks(actorUid, workspaceId, { boardService = 'jira', statusMap = {}, tasks = [] }) {
    authority.getWorkspace(actorUid, workspaceId)
    const defaultMap = {
      todo: 'open',
      open: 'open',
      backlog: 'open',
      'in progress': 'in_progress',
      doing: 'in_progress',
      done: 'done',
      closed: 'done',
      blocked: 'blocked',
      ...Object.fromEntries(Object.entries(statusMap).map(([k, v]) => [k.toLowerCase(), v])),
    }

    const stored = []
    for (const t of tasks) {
      const normRaw = String(t.rawStatus || '').trim().toLowerCase()
      const mapped = defaultMap[normRaw] || 'unknown_status'
      const id = 'mbt_' + randomUUID().replace(/-/g, '').slice(0, 16)
      const dueAt = t.dueAt !== undefined && t.dueAt !== null ? Number(t.dueAt) : null
      run(
        `INSERT INTO manager_board_tasks(
           id, owner_uid, workspace_id, board_service, task_key, title,
           assignee_remote_id, assignee_name, raw_status, mapped_status,
           due_at, last_ci_status, last_ci_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, board_service, task_key) DO UPDATE SET
           title = excluded.title,
           assignee_remote_id = excluded.assignee_remote_id,
           assignee_name = excluded.assignee_name,
           raw_status = excluded.raw_status,
           mapped_status = excluded.mapped_status,
           due_at = excluded.due_at,
           last_ci_status = excluded.last_ci_status,
           last_ci_at = excluded.last_ci_at,
           updated_at = excluded.updated_at`,
        id,
        actorUid,
        workspaceId,
        boardService,
        t.taskKey,
        t.title,
        t.assigneeRemoteId || null,
        t.assigneeName || '',
        t.rawStatus,
        mapped,
        dueAt,
        t.lastCiStatus || null,
        t.lastCiAt || null,
        now(),
      )
      stored.push(t.taskKey)
    }
    return { ingestedCount: stored.length }
  }

  // T039 & T040: Reconcile chat commitments with official board tasks!
  //   - Extracts multiple independent commitments from a single thread
  //   - Deduplicates 3 mentions of `TASK-402` into ONE official work item
  //   - Does NOT auto-merge similar titles without shared taskKey (`possibleRelationOnly: true`)
  //   - Never marks tasks without `due_at` as overdue!
  //   - Flags human "تموم شد / تحویل دادم" vs open board ticket or later failed CI as a real conflict without closing the ticket!
  function reconcileWorkItems(actorUid, workspaceId, { chatMessages = [], referenceNowMs = now() } = {}) {
    authority.getWorkspace(actorUid, workspaceId)
    const boardRows = all(
      'SELECT * FROM manager_board_tasks WHERE owner_uid = ? AND workspace_id = ? ORDER BY task_key ASC',
      actorUid,
      workspaceId,
    )

    const byTaskKey = new Map()
    for (const b of boardRows) {
      byTaskKey.set(b.task_key, {
        workItemId: `wi_board_${b.task_key}`,
        taskKey: b.task_key,
        sourceOfTruth: b.board_service,
        title: b.title,
        ownerName: b.assignee_name,
        ownerRemoteId: b.assignee_remote_id,
        officialStatus: b.mapped_status,
        rawBoardStatus: b.raw_status,
        dueAt: b.due_at,
        hasDueDate: b.due_at !== null,
        isOverdue: b.due_at !== null && b.mapped_status !== 'done' && b.due_at < referenceNowMs,
        evidenceIds: [`board:${b.task_key}`],
        humanClaims: [],
        conflict: null,
        possibleRelatedChatItems: [],
      })
    }

    const standaloneChatCommitments = []

    for (const msg of chatMessages) {
      const text = String(msg.text || '')
      // Split multi-clause commitments inside one message/thread (`T039`: چند تعهد از یک رشته)
      const clauses = text.split(/(?:؛|\n|\.\s+| و همچنین )/u).map(s => s.trim()).filter(Boolean)

      for (let idx = 0; idx < clauses.length; idx++) {
        const clause = clauses[idx]
        const taskMatches = [...clause.matchAll(TASK_KEY_RE)].map(m => m[1])
        const claimsDelivered = /(?:تحویل[\s\u200c]+دادم|تموم[\s\u200c]+شد|انجام[\s\u200c]+شد|مرج[\s\u200c]+شد|حل[\s\u200c]+شد)/u.test(clause)
        const isCommitment = /(?:می[\s\u200c]*فرستم|انجام[\s\u200c]+می[\s\u200c]*دم|آماده[\s\u200c]+می[\s\u200c]*کنم|پیگیری[\s\u200c]+می[\s\u200c]*کنم|بررسی[\s\u200c]+می[\s\u200c]*کنم)/u.test(clause)

        if (taskMatches.length > 0) {
          for (const tKey of new Set(taskMatches)) {
            if (!byTaskKey.has(tKey)) {
              byTaskKey.set(tKey, {
                workItemId: `wi_task_${tKey}`,
                taskKey: tKey,
                sourceOfTruth: 'chat_task_ref',
                title: clause.slice(0, 120),
                ownerName: msg.authorName || '',
                ownerRemoteId: msg.authorId || null,
                officialStatus: 'open',
                rawBoardStatus: null,
                dueAt: null,
                hasDueDate: false,
                isOverdue: false,
                evidenceIds: [],
                humanClaims: [],
                conflict: null,
                possibleRelatedChatItems: [],
              })
            }
            const item = byTaskKey.get(tKey)
            const evRef = `chat:${msg.postId}#c${idx}`
            if (!item.evidenceIds.includes(evRef)) item.evidenceIds.push(evRef)

            if (claimsDelivered) {
              item.humanClaims.push({
                authorId: msg.authorId,
                authorName: msg.authorName,
                claimedDoneAt: msg.timestamp || referenceNowMs,
                excerpt: clause.slice(0, 140),
              })
              // T040: Detect contradiction between human claim ("تحویل دادم") and official board / post-claim CI failure!
              const boardRow = boardRows.find(b => b.task_key === tKey)
              const ciFailedAfterClaim =
                boardRow?.last_ci_status === 'failed' &&
                Number(boardRow.last_ci_at || 0) >= Number(msg.timestamp || 0)
              if (item.officialStatus !== 'done' || ciFailedAfterClaim) {
                item.conflict = {
                  kind: ciFailedAfterClaim ? 'human_claim_vs_later_failed_test' : 'human_claim_vs_open_board_ticket',
                  summaryFa: ciFailedAfterClaim
                    ? `${msg.authorName} در پیام گفته کار تحویل شده، اما تیکت ${tKey} هنوز باز است و آخرین اجرای تست پس از پیام او رد شده است.`
                    : `${msg.authorName} در چت اعلام کرده «تموم شد»، اما وضعیت رسمی ${tKey} روی برد هنوز «${item.rawBoardStatus}» است (تیکت خودکار بسته نشد).`,
                  suggestedFollowupFa: `وضعیت نهایی ${tKey} و نتیجهٔ تست را با ${msg.authorName} تطبیق بده.`,
                }
              }
            }
          }
        } else if (isCommitment || claimsDelivered) {
          // Check title similarity against board tasks WITHOUT auto-merging (`contracts/manager-work.md` §1 & `A10`)!
          const possibleBoard = boardRows.find(b => {
            const words = b.title.split(/\s+/).filter(w => w.length >= 4)
            return words.some(w => clause.includes(w))
          })
          const chatItem = {
            workItemId: `wi_chat_${msg.postId}_${idx}`,
            taskKey: null,
            sourceOfTruth: 'chat_commitment',
            title: clause.slice(0, 140),
            ownerName: msg.authorName || '',
            ownerRemoteId: msg.authorId || null,
            officialStatus: 'open',
            dueAt: msg.dueAt ?? null,
            hasDueDate: msg.dueAt !== undefined && msg.dueAt !== null,
            isOverdue: msg.dueAt !== undefined && msg.dueAt !== null && msg.dueAt < referenceNowMs,
            evidenceIds: [`chat:${msg.postId}#c${idx}`],
            possibleBoardTaskKey: possibleBoard?.task_key || null, // linked only as hint, NEVER merged!
          }
          standaloneChatCommitments.push(chatItem)
        }
      }
    }

    const officialItems = [...byTaskKey.values()]
    return {
      officialItems,
      standaloneChatCommitments,
      noDueDateItems: [...officialItems, ...standaloneChatCommitments].filter(i => !i.hasDueDate),
      unknownStatusItems: officialItems.filter(i => i.officialStatus === 'unknown_status'),
      conflicts: officialItems.filter(i => Boolean(i.conflict)),
    }
  }

  return {
    upsertDirectoryPerson,
    linkPersonIdentities,
    revokePersonLink,
    resolvePersonMention,
    ingestBoardTasks,
    reconcileWorkItems,
  }
}
