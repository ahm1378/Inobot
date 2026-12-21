// Deterministic Pre-Model Project & Run Reference Resolver (T014 · FR01, FR20 · A01, A08).
//
// Resolution precedence (strictly deterministic, zero LLM calls):
//   1. Explicit `selectedRun` (verified against caller ACL)
//   2. `replyTo` chat turn ID -> `dev_run_links(turn_id)` -> `run_id` & `project_id`
//   3. Explicit `activeProject` ID from UI selector
//   4. `sourceSpec` canonical remote URL or `owner/repo` / project hint against caller's accessible projects
//   5. Explicit project name or alias mentioned in message text (detecting homonymous collisions!)
//   6. Durable conversation selection (`dev_conversation_focus`) so «همونو ادامه بده» resolves accurately
//      even after 30+ intervening unrelated chat messages!
//
// Ambiguity invariant (A08):
//   - If 2+ accessible projects or active runs match equally (e.g. two projects named `billing`),
//     returns `status: 'ambiguous'` with a single crisp question and concrete options — never guessing.

import { migrateUp } from '../runs/schema.mjs'

const ANAPHORA_RE =
  /(?:همون(?:و| رو)?|اون(?:و| رو)?|ادامه(?:\s*اش)?\s*بده|روش\s+کار\s+کن|همین\s+پروژه|پروژهٔ?\s+قبلی|continue\s+(?:it|that)|same\s+(?:project|one|run))/i

export function createReferenceResolver(store, { policy, runStore, now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_conversation_focus (
      owner_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, conversation_id)
    ) STRICT;
  `)

  function accessibleProjects(uid) {
    const owned = all(
      'SELECT * FROM dev_projects WHERE owner_id = ? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY updated_at DESC',
      uid,
    )
    const shared = all(
      `SELECT p.*
         FROM dev_projects p
         JOIN dev_project_acl a ON a.project_id = p.id
        WHERE a.uid = ? AND a.revoked_at IS NULL AND p.deleted_at IS NULL AND p.archived_at IS NULL
        ORDER BY p.updated_at DESC`,
      uid,
    )
    const map = new Map()
    for (const p of [...owned, ...shared]) map.set(p.id, p)
    return [...map.values()]
  }

  function recordFocus(uid, conversationId, { projectId, runId = null }) {
    if (!uid || !conversationId || !projectId) return
    run(
      `INSERT INTO dev_conversation_focus(owner_id, conversation_id, project_id, run_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, conversation_id)
       DO UPDATE SET project_id = excluded.project_id,
                     run_id = COALESCE(excluded.run_id, dev_conversation_focus.run_id),
                     updated_at = excluded.updated_at`,
      uid,
      String(conversationId),
      projectId,
      runId,
      now(),
    )
  }

  function latestRunForProject(uid, projectId) {
    const row = get(
      'SELECT id, state FROM dev_runs WHERE project_id = ? AND archived_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1',
      projectId,
    )
    if (!row) return null
    try {
      return runStore.getRun(uid, row.id)
    } catch {
      return null
    }
  }

  function resolve(uid, intent, { conversationId = 'default' } = {}) {
    const refs = intent?.references || {}
    const projects = accessibleProjects(uid)
    const byId = new Map(projects.map(p => [p.id, p]))

    // 1. Explicit `selectedRun`
    if (refs.selectedRun) {
      const targetRun = runStore.getRun(uid, refs.selectedRun)
      const proj = get('SELECT * FROM dev_projects WHERE id = ?', targetRun.projectId)
      recordFocus(uid, conversationId, { projectId: proj.id, runId: targetRun.id })
      return {
        status: 'resolved',
        via: 'selected_run',
        project: proj,
        run: targetRun,
      }
    }

    // 2. `replyTo` turn link
    if (refs.replyTo) {
      const link = get(
        'SELECT run_id FROM dev_run_links WHERE turn_id = ? ORDER BY created_at DESC LIMIT 1',
        refs.replyTo,
      )
      if (link?.run_id) {
        const targetRun = runStore.getRun(uid, link.run_id)
        const proj = get('SELECT * FROM dev_projects WHERE id = ?', targetRun.projectId)
        recordFocus(uid, conversationId, { projectId: proj.id, runId: targetRun.id })
        return {
          status: 'resolved',
          via: 'reply_to',
          project: proj,
          run: targetRun,
        }
      }
    }

    // 3. Explicit `activeProject`
    if (refs.activeProject) {
      const proj = byId.get(refs.activeProject)
      if (proj) {
        const latestRun = latestRunForProject(uid, proj.id)
        recordFocus(uid, conversationId, { projectId: proj.id, runId: latestRun?.id || null })
        return {
          status: 'resolved',
          via: 'active_project',
          project: proj,
          run: latestRun,
        }
      }
    }

    // 4. `sourceSpec` canonical remote URL or projectHint
    if (intent?.sourceSpec) {
      const src = intent.sourceSpec
      if (src.url) {
        const cleanUrl = src.url.replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()
        const urlMatches = projects.filter(
          p => p.canonical_remote.replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase() === cleanUrl,
        )
        if (urlMatches.length === 1) {
          const proj = urlMatches[0]
          const latestRun = latestRunForProject(uid, proj.id)
          recordFocus(uid, conversationId, { projectId: proj.id, runId: latestRun?.id || null })
          return { status: 'resolved', via: 'canonical_remote', project: proj, run: latestRun }
        }
        if (urlMatches.length > 1) {
          return buildAmbiguityQuestion(urlMatches, uid)
        }
      }
      if (src.projectHint) {
        const hintLower = src.projectHint.toLowerCase()
        const hintMatches = projects.filter(p => matchesProjectNameOrAlias(p, hintLower))
        if (hintMatches.length === 1) {
          const proj = hintMatches[0]
          const latestRun = latestRunForProject(uid, proj.id)
          recordFocus(uid, conversationId, { projectId: proj.id, runId: latestRun?.id || null })
          return { status: 'resolved', via: 'project_hint', project: proj, run: latestRun }
        }
        if (hintMatches.length > 1) {
          return buildAmbiguityQuestion(hintMatches, uid)
        }
      }
      // Brand-new source URL or upload -> create/provision project on Run creation!
      return {
        status: 'new_project',
        via: 'source_spec',
        proposedProject: {
          name: src.projectHint || 'مخزن جدید',
          canonicalRemote: src.url || '',
          sourceKind: src.kind === 'upload' ? 'archive' : 'git',
          uploadId: src.uploadId || null,
          defaultRef: src.ref || 'HEAD',
        },
        project: null,
        run: null,
      }
    }

    // 5. Explicit project name / alias mentioned inside text
    const textLower = String(intent?.rawGoal || intent?.goalSummary || '').toLowerCase()
    if (textLower) {
      const mentioned = projects.filter(p => textMentionsProject(textLower, p))
      if (mentioned.length === 1) {
        const proj = mentioned[0]
        const latestRun = latestRunForProject(uid, proj.id)
        recordFocus(uid, conversationId, { projectId: proj.id, runId: latestRun?.id || null })
        return { status: 'resolved', via: 'text_mention', project: proj, run: latestRun }
      }
      if (mentioned.length > 1) {
        return buildAmbiguityQuestion(mentioned, uid)
      }
    }

    // 6. Anaphora ("همونو ادامه بده", "اون چی شد؟") or status query -> durable conversation focus
    const isStatusOrAnaphora =
      intent?.kind === 'status_query' || ANAPHORA_RE.test(textLower)
    if (isStatusOrAnaphora) {
      const focus = get(
        'SELECT * FROM dev_conversation_focus WHERE owner_id = ? AND conversation_id = ?',
        uid,
        String(conversationId),
      )
      if (focus && byId.has(focus.project_id)) {
        const proj = byId.get(focus.project_id)
        let targetRun = null
        if (focus.run_id) {
          try {
            targetRun = runStore.getRun(uid, focus.run_id)
          } catch {}
        }
        if (!targetRun) targetRun = latestRunForProject(uid, proj.id)
        return {
          status: 'resolved',
          via: 'conversation_focus',
          project: proj,
          run: targetRun,
        }
      }

      // If no conversation focus was recorded yet, check if user has exactly 1 active project/run:
      if (projects.length === 1) {
        const proj = projects[0]
        const latestRun = latestRunForProject(uid, proj.id)
        return { status: 'resolved', via: 'sole_project', project: proj, run: latestRun }
      }
      if (projects.length > 1) {
        return buildAmbiguityQuestion(projects, uid)
      }
    }

    return {
      status: 'unresolved',
      via: 'none',
      question: 'روی کدام مخزن یا پروژه کار کنم؟ لینک Git، فایل فشرده یا یکی از پروژه‌های موجودت رو انتخاب کن.',
      options: projects.slice(0, 6).map(p => ({
        projectId: p.id,
        label: p.name,
        canonicalRemote: p.canonical_remote,
      })),
      project: null,
      run: null,
    }
  }

  function buildAmbiguityQuestion(candidates, uid) {
    const options = candidates.slice(0, 6).map(p => {
      const r = latestRunForProject(uid, p.id)
      return {
        projectId: p.id,
        runId: r?.id || null,
        label: p.canonical_remote ? `${p.name} (${p.canonical_remote})` : `${p.name} [${p.id.slice(0, 10)}]`,
        state: r?.state || null,
      }
    })
    return {
      status: 'ambiguous',
      via: 'homonymous_collision',
      question: 'منظورت کدام‌یک از این پروژه‌هاست؟ فقط یکی رو انتخاب کن تا دقیق روی همون ادامه بدم.',
      options,
      project: null,
      run: null,
    }
  }

  return {
    resolve,
    recordFocus,
    accessibleProjects,
  }
}

function matchesProjectNameOrAlias(projectRow, needleLower) {
  if (!needleLower) return false
  if (projectRow.name.toLowerCase() === needleLower) return true
  if (projectRow.slug.toLowerCase() === needleLower) return true
  try {
    const aliases = JSON.parse(projectRow.aliases_json || '[]')
    return aliases.some(a => String(a).toLowerCase() === needleLower)
  } catch {
    return false
  }
}

function textMentionsProject(textLower, projectRow) {
  const candidates = [projectRow.name, projectRow.slug]
  try {
    candidates.push(...JSON.parse(projectRow.aliases_json || '[]'))
  } catch {}
  for (const raw of candidates) {
    const token = String(raw || '').trim().toLowerCase()
    if (token.length < 2) continue
    if (textLower.includes(token)) return true
  }
  return false
}
