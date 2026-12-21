import React, { useEffect, useMemo, useRef, useState } from 'react'
import { StartCard } from './StartCard.jsx'
import './developer.css'

const STATE_LABELS_FA = {
  draft: 'پیش‌نویس',
  preflight: 'بررسی استقلال',
  awaiting_approval: 'منتظر تأیید',
  queued: 'در صف سرور',
  running: 'در حال اجرا',
  verifying: 'در حال آزمون',
  ready: 'آمادهٔ دریافت Patch',
  completed: 'تکمیل‌شده',
  paused: 'متوقف (مکث)',
  blocked: 'مسدود / نیازمند اقدام',
  cancelled: 'لغوشده',
  failed: 'ناموفق',
}

const ACTIVE_STATES = new Set([
  'draft',
  'preflight',
  'awaiting_approval',
  'queued',
  'running',
  'verifying',
  'paused',
  'blocked',
])

const SCROLL_STORAGE_KEY = 'hamrah_dev_inbox_scroll_y'

function makeIdemKey(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function formatPriorityBadge(priority = 100) {
  const p = Number(priority ?? 100)
  if (p <= 50) return 'فوری (P0)'
  if (p <= 100) return 'عادی (P1)'
  return 'پس‌زمینه (P2)'
}

export function buildRedactedShareableRunSummary(item) {
  const projName = item?.project?.name || 'پروژه'
  const stateLabel = STATE_LABELS_FA[item?.state] || item?.state || 'نامشخص'
  const rev = item?.revision ?? 1
  const cleanGoal = String(item?.run?.goal || '')
    .replace(/(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]+|glpat-[A-Za-z0-9_-]+)/g, '[REDACTED]')
    .slice(0, 140)
  return `وضعیت «${projName}»: ${stateLabel} (نسخهٔ ${rev}) — هدف: ${cleanGoal}`
}

async function devFetch(path, { method = 'GET', body = null, idemKey = null, ifMatch = null } = {}) {
  const headers = {}
  if (body) headers['Content-Type'] = 'application/json'
  if (idemKey) headers['Idempotency-Key'] = idemKey
  if (ifMatch !== null && ifMatch !== undefined) headers['If-Match'] = String(ifMatch)
  const res = await fetch(`/api/dev/v1${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({ message: 'خطا در ارتباط با سرور' }))
  if (!res.ok) throw new Error(data.message || data.error || 'عملیات ناموفق بود.')
  return data
}

// Chat-Independent Mobile-First Developer Inbox («کارهای من» · T032 & T113 · FR20, FR22 · A08, A12, A24).
// Supports 20+ history & active runs on slow mobile networks, search, priority sort, filter,
// stale-data indicator, shareable sanitized summary, and scroll position restoration!
export function DeveloperInbox({ initialRunId = '', staleThresholdMs = 20_000, notify }) {
  const [runs, setRuns] = useState([])
  const [filter, setFilter] = useState('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [sortByPriority, setSortByPriority] = useState(true)
  const [selectedId, setSelectedId] = useState(initialRunId || '')
  const [detail, setDetail] = useState(null)
  const [diffView, setDiffView] = useState(null)
  const [steerText, setSteerText] = useState('')
  const [sharedSummary, setSharedSummary] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lastSyncedAt, setLastSyncedAt] = useState(0)
  const [isStale, setIsStale] = useState(false)

  const listScrollRef = useRef(null)
  const pendingScrollRestoreRef = useRef(false)

  async function loadInbox(targetRunId = selectedId) {
    setError('')
    try {
      const stateParam =
        filter === 'all' || filter === 'history' ? '' : `&state=${encodeURIComponent(filter)}`
      const listData = await devFetch(`/runs?limit=60${stateParam}`)
      setRuns(listData.items || [])
      setLastSyncedAt(Date.now())
      setIsStale(false)
      if (targetRunId) {
        const d = await devFetch(`/runs/${encodeURIComponent(targetRunId)}`)
        setDetail(d)
        if (['ready', 'completed'].includes(d.state)) {
          const df = await devFetch(`/runs/${encodeURIComponent(targetRunId)}/diff`).catch(() => null)
          setDiffView(df)
        } else {
          setDiffView(null)
        }
      } else {
        setDetail(null)
      }
    } catch (e) {
      setError(e.message)
      // Keep previously loaded items visible on slow/flaky mobile and mark stale!
      if (runs.length > 0) setIsStale(true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadInbox(selectedId)
    const pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') loadInbox(selectedId)
    }, 5000)
    const staleWatch = setInterval(() => {
      if (lastSyncedAt > 0 && Date.now() - lastSyncedAt > staleThresholdMs) {
        setIsStale(true)
      }
    }, 2000)
    return () => {
      clearInterval(pollTimer)
      clearInterval(staleWatch)
    }
  }, [filter, selectedId, lastSyncedAt, staleThresholdMs])

  // Restore scroll offset when returning from run detail view back to the 20+ run list (`T113` acceptance!):
  useEffect(() => {
    if (!selectedId && pendingScrollRestoreRef.current) {
      const savedY = Number(window.sessionStorage?.getItem(SCROLL_STORAGE_KEY) || 0)
      requestAnimationFrame(() => {
        if (listScrollRef.current) {
          listScrollRef.current.scrollTop = savedY
        }
        window.scrollTo?.(0, savedY)
        pendingScrollRestoreRef.current = false
      })
    }
  }, [selectedId, runs.length])

  function selectRun(runId) {
    if (runId && !selectedId) {
      const currentY =
        (listScrollRef.current && listScrollRef.current.scrollTop) ||
        window.scrollY ||
        document.documentElement.scrollTop ||
        0
      try {
        window.sessionStorage?.setItem(SCROLL_STORAGE_KEY, String(Math.round(currentY)))
      } catch {}
    } else if (!runId && selectedId) {
      pendingScrollRestoreRef.current = true
    }

    setSharedSummary('')
    setSelectedId(runId)
    const url = new URL(window.location.href)
    if (runId) {
      url.searchParams.set('view', 'developer')
      url.searchParams.set('run', runId)
    } else {
      url.searchParams.delete('run')
    }
    window.history.replaceState(null, '', url.pathname + url.search + url.hash)
  }

  async function handleStartCardPrimary(card) {
    setBusy(true)
    try {
      if (card.approvalId) {
        await devFetch(`/approvals/${encodeURIComponent(card.approvalId)}/decide`, {
          method: 'POST',
          idemKey: makeIdemKey('apr'),
          body: {
            decision: 'approve',
            grant_hash: card.grantDigest,
            revision: card.revision,
          },
        })
        notify?.('کار با موفقیت در صف مستقل سرور ثبت شد.')
      } else {
        await devFetch(`/runs/${encodeURIComponent(card.runId)}/preflight`, {
          method: 'POST',
          idemKey: makeIdemKey('pf'),
          body: {},
        })
      }
      await loadInbox(card.runId)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function sendRunCommand(kind, extra = {}) {
    if (!detail) return
    setBusy(true)
    try {
      await devFetch(`/runs/${encodeURIComponent(detail.id)}/commands`, {
        method: 'POST',
        idemKey: makeIdemKey(`cmd_${kind}`),
        ifMatch: detail.version,
        body: { kind, ...extra },
      })
      if (kind === 'steer') setSteerText('')
      await loadInbox(detail.id)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  const filteredRuns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const base = runs.filter(item => {
      if (filter === 'history' && ACTIVE_STATES.has(item.state)) return false
      if (!q) return true
      const hay = `${item.project?.name || ''} ${item.run?.goal || ''} ${item.state || ''}`.toLowerCase()
      return hay.includes(q)
    })

    return [...base].sort((a, b) => {
      const aActive = ACTIVE_STATES.has(a.state) ? 0 : 1
      const bActive = ACTIVE_STATES.has(b.state) ? 0 : 1
      if (aActive !== bActive) return aActive - bActive
      if (sortByPriority) {
        const pa = Number(a.run?.priority ?? 100)
        const pb = Number(b.run?.priority ?? 100)
        if (pa !== pb) return pa - pb
      }
      return Number(b.run?.updatedAt || 0) - Number(a.run?.updatedAt || 0)
    })
  }, [runs, filter, searchQuery, sortByPriority])

  const activeCount = useMemo(() => runs.filter(r => ACTIVE_STATES.has(r.state)).length, [runs])
  const historyCount = runs.length - activeCount

  const usdSpent = detail?.budget?.units?.usd_nano
    ? (detail.budget.units.usd_nano.actual / 1e9).toFixed(4)
    : '0.0000'
  const usdLimit = detail?.budget?.units?.usd_nano?.limit
    ? (detail.budget.units.usd_nano.limit / 1e9).toFixed(2)
    : '0.25'
  const callsUsed = detail?.budget?.units?.model_calls?.actual ?? 0
  const callsLimit = detail?.budget?.units?.model_calls?.limit ?? 60
  const patchArtifact = detail?.artifacts?.find(a => a.kind === 'git_patch')

  return (
    <div className="devInboxRoot" dir="rtl" data-testid="dev-inbox-root">
      {isStale ? (
        <div
          role="status"
          className="devBadge"
          data-testid="dev-stale-badge"
          style={{ marginBottom: 8, background: 'rgba(245, 158, 11, 0.16)', color: '#fbbf24' }}
        >
          به‌روزرسانی کند یا آفلاین (نمایش آخرین وضعیت ذخیره‌شده)
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="devStopReason" data-testid="dev-inbox-error">
          {error}
        </p>
      ) : null}

      {selectedId && detail ? (
        <div className="devRunDetailBox" data-testid="dev-run-detail">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="ghost"
              style={{ alignSelf: 'flex-start', fontSize: 12 }}
              data-testid="dev-back-to-list"
              onClick={() => selectRun('')}
            >
              → بازگشت به فهرست کارها
            </button>
            <button
              type="button"
              className="ghost"
              style={{ fontSize: 12 }}
              data-testid="dev-share-summary-btn"
              onClick={() => setSharedSummary(buildRedactedShareableRunSummary(detail))}
            >
              خلاصهٔ قابل اشتراک
            </button>
          </div>

          {sharedSummary ? (
            <div className="devRunCard" data-testid="dev-share-summary-box" style={{ fontSize: 12 }}>
              {sharedSummary}
            </div>
          ) : null}

          <div className="devRunCard" style={{ cursor: 'default' }}>
            <div className="devCardHeader">
              <strong data-testid="dev-detail-project">{detail.project?.name || 'پروژه'}</strong>
              <span className="devBadge" data-testid="dev-detail-state">
                {STATE_LABELS_FA[detail.state] || detail.state}
              </span>
            </div>
            <p className="devGoalText" data-testid="dev-detail-goal">
              {detail.run?.goal}
            </p>
            <div className="devMetaGrid">
              <span data-testid="dev-detail-version">
                نسخهٔ طرح: {detail.revision} · ویرایش وضعیت: v{detail.version}
              </span>
              <span data-testid="dev-detail-phase">مرحلهٔ فنی: {detail.phase}</span>
              <span data-testid="dev-detail-time">
                به‌روزرسانی: {new Date(detail.run?.updatedAt || Date.now()).toLocaleTimeString('fa-IR')}
              </span>
              <span data-testid="dev-detail-budget">
                بودجه و مصرف: ${usdSpent} از ${usdLimit} ({callsUsed} از {callsLimit} فراخوانی)
              </span>
            </div>

            {detail.preflight?.blockedBy?.length > 0 && (
              <p className="devStopReason" data-testid="dev-detail-blocker">
                مانع فعلی: {detail.preflight.blockedBy.join('، ')}
              </p>
            )}

            {detail.preflight?.canCloseLaptop && (
              <span className="devBadge independent" data-testid="dev-detail-independent-proof">
                مستقل روی سرور · می‌تونی لپ‌تاپت رو ببندی
              </span>
            )}
          </div>

          {(['draft', 'preflight', 'awaiting_approval'].includes(detail.state) ||
            detail.pending_approval) && (
            <StartCard
              card={detail.start_card}
              busy={busy}
              onPrimary={handleStartCardPrimary}
              onCancel={() => sendRunCommand('cancel')}
            />
          )}

          {patchArtifact && (
            <div className="devStartCard" data-testid="dev-patch-delivery-card">
              <strong>خروجی آزمایش‌شده آمادهٔ دریافت است</strong>
              <small>
                حکم آزمون: {detail.verdict?.outcome === 'qualified_pass' ? 'قبولی مشروط' : 'قبول کامل'} ·
                SHA-256: <bdi dir="ltr">{patchArtifact.sha256.slice(0, 12)}…</bdi>
              </small>
              <div className="devCardActions">
                <a
                  className="primary devDownloadBtn"
                  data-testid="dev-download-patch-link"
                  href={`/api/dev/v1/artifacts/${encodeURIComponent(patchArtifact.id)}/download`}
                  download={patchArtifact.filename}
                >
                  دانلود فایل Patch استاندارد
                </a>
              </div>
              {diffView?.patch ? (
                <pre className="devPatchPreview" dir="ltr" data-testid="dev-patch-preview">
                  {diffView.patch.slice(0, 2400)}
                </pre>
              ) : null}
            </div>
          )}

          <div className="devCardActions">
            {['queued', 'running'].includes(detail.state) && (
              <button
                type="button"
                data-testid="dev-cmd-pause"
                disabled={busy}
                onClick={() => sendRunCommand('pause')}
              >
                مکث
              </button>
            )}
            {['paused', 'blocked'].includes(detail.state) && (
              <button
                type="button"
                className="primary"
                data-testid="dev-cmd-resume"
                disabled={busy}
                onClick={() => sendRunCommand('resume')}
              >
                ادامهٔ کار
              </button>
            )}
            {!['completed', 'cancelled', 'failed', 'expired'].includes(detail.state) && (
              <button
                type="button"
                className="danger"
                data-testid="dev-cmd-cancel"
                disabled={busy}
                onClick={() => sendRunCommand('cancel')}
              >
                لغو کار
              </button>
            )}
          </div>

          {!['completed', 'cancelled', 'failed', 'expired'].includes(detail.state) && (
            <form
              className="stack"
              onSubmit={e => {
                e.preventDefault()
                if (steerText.trim()) sendRunCommand('steer', { goal: steerText.trim() })
              }}
            >
              <input
                aria-label="تغییر یا تکمیل دستور"
                placeholder="تغییر یا تکمیل هدف در نسخهٔ جدید…"
                value={steerText}
                onChange={e => setSteerText(e.target.value)}
              />
              <button type="submit" disabled={busy || !steerText.trim()} data-testid="dev-cmd-steer">
                ثبت نسخهٔ جدید هدف
              </button>
            </form>
          )}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="search"
              aria-label="جست‌وجو در کارها و پروژه‌ها"
              placeholder="جست‌وجوی پروژه یا هدف…"
              data-testid="dev-search-input"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              style={{ flex: '1 1 160px', minWidth: 0 }}
            />
            <button
              type="button"
              className="ghost"
              data-testid="dev-priority-toggle"
              style={{ fontSize: 12 }}
              onClick={() => setSortByPriority(v => !v)}
            >
              {sortByPriority ? 'مرتب‌سازی: اولویت' : 'مرتب‌سازی: زمان'}
            </button>
          </div>

          <div className="devFilterBar" role="tablist">
            {[
              ['all', `همه (${runs.length})`],
              ['running', 'در حال اجرا'],
              ['queued', 'در صف'],
              ['ready', 'آمادهٔ تحویل'],
              ['blocked', 'مسدود'],
              ['history', `تاریخچه (${historyCount})`],
            ].map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`devFilterChip${filter === key ? ' active' : ''}`}
                data-testid={`dev-filter-${key}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div
            ref={listScrollRef}
            data-testid="dev-runs-scroll-list"
            style={{ maxHeight: 440, overflowY: 'auto', display: 'grid', gap: 8, paddingRight: 2 }}
          >
            {loading ? (
              <p role="status">در حال بارگذاری صندوق کارهای برنامه‌نویسی…</p>
            ) : filteredRuns.length === 0 ? (
              <p className="muted" data-testid="dev-inbox-empty">
                هنوز کار برنامه‌نویسی فعالی در این فیلتر نداری.
              </p>
            ) : (
              filteredRuns.map(item => (
                <article
                  key={item.id}
                  className="devRunCard"
                  data-testid={`dev-run-card-${item.id}`}
                  onClick={() => selectRun(item.id)}
                >
                  <div className="devCardHeader">
                    <strong>{item.project?.name || 'پروژه'}</strong>
                    <span className="devBadge">{STATE_LABELS_FA[item.state] || item.state}</span>
                  </div>
                  <p className="devGoalText">{item.run?.goal}</p>
                  <small className="muted">
                    {formatPriorityBadge(item.run?.priority)} · نسخهٔ {item.revision} · مرحله: {item.phase} · v{item.version}
                  </small>
                </article>
              ))
            )}
          </div>
        </>
      )}
    </div>
  )
}
