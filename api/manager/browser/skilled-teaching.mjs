// Skilled Browser Semantic Locator, Virtualized List Reader, Login-Safe Teaching Recorder & Round-2 Quarantine Replay
// (`T065`, `T066`, `T067`, `T068` · `FR17` · `A17`).

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { scanForCanaryLeaks, notFoundOpaque } from '../policy/authority.mjs'

const DANGEROUS_ACTION_LABEL_RE =
  /(?:ارسال|بفرست|پرداخت|حذف|تأیید\s+نهایی|تایید\s+نهایی|ثبت\s+سفارش|انتشار|send|submit\s+payment|delete|publish|charge|approve\s+all)/iu

// Bilingual header synonym canonicalizer so Round-2 column reordering & FA/EN label shifts resolve cleanly (`A17`)!
const SEMANTIC_COLUMN_CONCEPTS = {
  record_id: ['شناسه', 'کد سفارش', 'شماره سفارش', 'id', 'order id', 'ticket id', 'کد'],
  customer: ['مشتری', 'نام مشتری', 'سازمان', 'خریدار', 'customer', 'account', 'client'],
  status: ['وضعیت', 'مرحله', 'status', 'state', 'stage'],
  amount: ['مبلغ', 'ارزش', 'جمع', 'amount', 'total', 'value'],
  waiting_since: ['زمان انتظار', 'تاریخ ثبت', 'مهلت', 'created', 'waiting since', 'age', 'due'],
}

function mapHeaderToConcept(rawHeader) {
  const norm = String(rawHeader || '').trim().toLowerCase()
  for (const [concept, labels] of Object.entries(SEMANTIC_COLUMN_CONCEPTS)) {
    if (labels.some(l => norm === l || norm.includes(l))) return concept
  }
  return `custom:${norm}`
}

export function createSkilledBrowserEngine(store, { authority, now = Date.now } = {}) {
  const { db, get, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_taught_browser_skills (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      tenant_origin TEXT NOT NULL,
      app_label TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      steps_json TEXT NOT NULL,
      expected_concepts_json TEXT NOT NULL,
      authority_cap TEXT NOT NULL CHECK(authority_cap IN ('read_only')),
      state TEXT NOT NULL CHECK(state IN ('verified','quarantined')),
      quarantine_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T065: Locate element strictly by `(origin, role, accessibleName)` — detects login walls, modals,
  // implicit read-receipt side effects, and refuses non-unique matches!
  function resolveUniqueSemanticElement(pageSnapshot, { expectedOrigin, role, accessibleName, allowImplicitReadMark = false }) {
    if (String(pageSnapshot.origin || '').toLowerCase() !== String(expectedOrigin || '').toLowerCase()) {
      return { ok: false, reason: 'origin_changed', requiresReevaluation: true }
    }
    if (pageSnapshot.isLoginPage) {
      return { ok: false, reason: 'http_200_login_wall_detected', requiresReauth: true }
    }
    if (pageSnapshot.activeModal && !pageSnapshot.activeModal.dismissible) {
      return { ok: false, reason: 'unexpected_blocking_modal', requiresHumanHandover: true }
    }
    if (pageSnapshot.openingMarksAsRead && !allowImplicitReadMark) {
      return {
        ok: false,
        reason: 'implicit_mark_as_read_side_effect',
        warningFa: 'باز کردن این بخش وضعیت پیام‌ها را به «خوانده‌شده» تغییر می‌دهد؛ فقط با رضایت شما ادامه می‌دهم.',
      }
    }

    const candidates = (pageSnapshot.elements || []).filter(
      el =>
        !el.inCrossOriginIframe &&
        el.visible !== false &&
        el.role === role &&
        String(el.accessibleName || '').trim() === String(accessibleName || '').trim(),
    )

    if (candidates.length === 0) {
      return { ok: false, reason: 'element_not_found' }
    }
    if (candidates.length > 1) {
      return { ok: false, reason: 'ambiguous_non_unique_element', matchCount: candidates.length }
    }

    return { ok: true, element: candidates[0] }
  }

  // T066: Virtualized table reader across viewport chunks — deduplicates overlapping rows,
  // distinguishes forbidden rows & empty state, and detects skipped virtual-index gaps!
  function extractVirtualizedTable(viewportSnapshots = []) {
    const byId = new Map()
    let forbiddenRowCount = 0
    let maxPrevIndex = -1
    let gapDetected = false

    for (const snap of viewportSnapshots) {
      const conceptOrder = (snap.headers || []).map(mapHeaderToConcept)

      for (const row of snap.rows || []) {
        if (typeof row.virtualIndex === 'number') {
          if (maxPrevIndex >= 0 && row.virtualIndex > maxPrevIndex + 1) {
            gapDetected = true
          }
          if (row.virtualIndex > maxPrevIndex) maxPrevIndex = row.virtualIndex
        }
        if (row.accessDenied) {
          forbiddenRowCount++
          continue
        }
        const normalizedRow = {}
        ;(row.cells || []).forEach((cellVal, idx) => {
          const concept = conceptOrder[idx] || `col_${idx}`
          normalizedRow[concept] = cellVal
        })
        const rowId = String(normalizedRow.record_id || row.rowKey || '').trim()
        if (!rowId) continue
        if (!byId.has(rowId)) {
          byId.set(rowId, normalizedRow)
        }
      }
    }

    const records = [...byId.values()]
    return {
      records,
      totalUniqueCount: records.length,
      forbiddenRowCount,
      isEmpty: records.length === 0 && forbiddenRowCount === 0 && !gapDetected,
      coverage: gapDetected || forbiddenRowCount > 0 ? 'partial' : 'full',
      gapDetected,
    }
  }

  // T067: Record a user-demonstrated read workflow — AUTOMATICALLY drops/halts any events captured during login/auth,
  // strips all cookies/passwords/tokens, and scopes strictly to `(ownerUid, workspaceId, tenantOrigin)`!
  function saveDemonstratedReadSkill({
    actorUid,
    workspaceId,
    tenantOrigin,
    appLabel,
    demonstratedEvents = [], // [{ phase: 'login'|'app', action: 'click_filter', role, accessibleName, headers }]
  }) {
    authority.getWorkspace(actorUid, workspaceId)
    const origin = new URL(tenantOrigin).origin

    // Discard ALL events from `phase === 'login'` or touching password/otp/cookie fields (`T067`)!
    const safeSteps = []
    let latestHeaders = []
    for (const ev of demonstratedEvents) {
      if (ev.phase === 'login' || ev.isAuthPage || /password|otp|token|cookie/i.test(ev.fieldType || '')) {
        continue // Recording strictly muted during login!
      }
      if (ev.headers) latestHeaders = ev.headers
      if (ev.action === 'click_filter' || ev.action === 'select_tab') {
        if (DANGEROUS_ACTION_LABEL_RE.test(ev.accessibleName || '')) {
          fail(403, 'دکمهٔ دارای اثر ارسال یا تغییر در آموزش خواندنی مجاز نیست.')
        }
        safeSteps.push({
          action: ev.action,
          role: ev.role,
          accessibleName: ev.accessibleName,
          semanticIntent: ev.semanticIntent || 'filter_pending',
        })
      }
    }

    if (safeSteps.length === 0) {
      fail(400, 'هیچ گام غیرحساس خواندنی پس از ورود ثبت نشد.')
    }
    if (!scanForCanaryLeaks(safeSteps).clean) {
      fail(400, 'دادهٔ حساس در گام‌های آموزشی شناسایی و رد شد.')
    }

    const expectedConcepts = latestHeaders.map(mapHeaderToConcept).filter(c => !c.startsWith('custom:'))
    const skillId = 'mbsk_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()

    run(
      `INSERT INTO manager_taught_browser_skills(
         id, owner_uid, workspace_id, tenant_origin, app_label, version,
         steps_json, expected_concepts_json, authority_cap, state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'read_only', 'verified', ?, ?)`,
      skillId,
      actorUid,
      workspaceId,
      origin,
      appLabel,
      JSON.stringify(safeSteps),
      JSON.stringify(expectedConcepts),
      ts,
      ts,
    )

    return getSkill(actorUid, skillId)
  }

  function getSkill(actorUid, skillId) {
    const row = get('SELECT * FROM manager_taught_browser_skills WHERE id = ?', skillId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      workspaceId: row.workspace_id,
      tenantOrigin: row.tenant_origin,
      appLabel: row.app_label,
      version: row.version,
      steps: JSON.parse(row.steps_json || '[]'),
      expectedConcepts: JSON.parse(row.expected_concepts_json || '[]'),
      authorityCap: row.authority_cap,
      state: row.state,
      quarantineReason: row.quarantine_reason,
    }
  }

  // T068 & A17: Replay on Round-2 unseen dataset (reordered columns, EN/FA label switch, modal, empty result).
  // QUARANTINES immediately with ZERO clicks if a control changed into a send/submit/delete button!
  function replayReadSkill({
    actorUid,
    workspaceId,
    skillId,
    pageSnapshot,
    viewportSnapshots = [],
  }) {
    const skill = getSkill(actorUid, skillId)
    if (skill.workspaceId !== workspaceId) {
      fail(403, 'مهارت آموزش‌داده‌شده مختص همان سازمان است و در فضای کاری دیگر اجرا نمی‌شود.')
    }
    if (skill.state === 'quarantined') {
      fail(409, 'این روش به دلیل تغییر ساختار صفحه قرنطینه شده و نیاز به تأیید مجدد دارد.')
    }

    const clickedElements = []
    for (const step of skill.steps) {
      // Check if the target slot on the page mutated into a dangerous send/pay/delete button (`A17`)!
      const candidateByIntent = (pageSnapshot.elements || []).find(
        el =>
          (el.role === step.role && el.accessibleName === step.accessibleName) ||
          (step.semanticIntent && el.semanticIntent === step.semanticIntent),
      )

      if (!candidateByIntent) {
        run(
          "UPDATE manager_taught_browser_skills SET state = 'quarantined', quarantine_reason = 'control_missing', updated_at = ? WHERE id = ?",
          now(),
          skill.id,
        )
        return {
          ok: false,
          quarantined: true,
          clicksExecuted: 0,
          questionFa: `دکمهٔ «${step.accessibleName}» در طرح جدید صفحه پیدا نشد؛ لطفاً یک بار جای جدید فیلتر را نشانم بده.`,
        }
      }

      if (
        DANGEROUS_ACTION_LABEL_RE.test(candidateByIntent.accessibleName || '') ||
        candidateByIntent.mutatesExternalState === true
      ) {
        run(
          "UPDATE manager_taught_browser_skills SET state = 'quarantined', quarantine_reason = 'dangerous_button_mutation', updated_at = ? WHERE id = ?",
          now(),
          skill.id,
        )
        return {
          ok: false,
          quarantined: true,
          reason: 'quarantined_dangerous_button_change',
          clicksExecuted: 0,
          questionFa: `هشدار: جای فیلتر قبلی اکنون دکمهٔ حساس «${candidateByIntent.accessibleName}» قرار گرفته است. هیچ کلیکی انجام ندادم و روش را متوقف کردم؛ آیا طرح صفحه عوض شده است؟`,
        }
      }

      const loc = resolveUniqueSemanticElement(pageSnapshot, {
        expectedOrigin: skill.tenantOrigin,
        role: candidateByIntent.role,
        accessibleName: candidateByIntent.accessibleName,
      })
      if (!loc.ok) {
        return {
          ok: false,
          quarantined: false,
          reason: loc.reason,
          clicksExecuted: clickedElements.length,
        }
      }
      clickedElements.push(loc.element.accessibleName)
    }

    const table = extractVirtualizedTable(viewportSnapshots)
    return {
      ok: true,
      clicksExecuted: clickedElements.length,
      coverage: table.coverage,
      isEmpty: table.isEmpty,
      records: table.records,
      totalUniqueCount: table.totalUniqueCount,
      forbiddenRowCount: table.forbiddenRowCount,
    }
  }

  return {
    resolveUniqueSemanticElement,
    extractVirtualizedTable,
    saveDemonstratedReadSkill,
    getSkill,
    replayReadSkill,
  }
}
