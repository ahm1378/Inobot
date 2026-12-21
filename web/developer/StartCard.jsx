import React, { useState } from 'react'

// Bilingual (FA / EN) 320px-safe Developer Run Start Card (T018 · FR22 · A08).
// Shows destination, server-independence status, stop/blocker reason, money/call caps,
// deliverables, and primary action button with zero horizontal overflow at 320px width.
export function StartCard({
  card,
  initialLang = 'fa',
  busy = false,
  onPrimary,
  onCancel,
}) {
  const [lang, setLang] = useState(initialLang === 'en' ? 'en' : 'fa')
  if (!card) return null

  const copy = lang === 'en' ? card.copy?.en : card.copy?.fa
  const isRtl = lang !== 'en'
  const readiness = card.independence?.readiness || 'checking'
  const badgeClass =
    readiness === 'independent'
      ? 'devBadge independent'
      : readiness === 'blocked'
        ? 'devBadge blocked'
        : 'devBadge'

  return (
    <section
      className="devStartCard"
      dir={isRtl ? 'rtl' : 'ltr'}
      data-testid="dev-start-card"
      data-readiness={readiness}
    >
      <div className="devCardHeader">
        <strong style={{ fontSize: 13 }}>{copy?.title}</strong>
        <button
          type="button"
          className="devLangSwitch"
          data-testid="dev-card-lang-toggle"
          onClick={() => setLang(lang === 'fa' ? 'en' : 'fa')}
        >
          {lang === 'fa' ? 'EN' : 'فارسی'}
        </button>
      </div>

      <p className="devGoalText" data-testid="dev-card-goal">
        {copy?.goal}
      </p>

      <div className="devBadgeRow">
        <span className="devBadge" data-testid="dev-card-destination">
          {copy?.destinationLabel}
        </span>
        <span className={badgeClass} data-testid="dev-card-independence">
          {copy?.independenceBadge}
        </span>
      </div>

      {copy?.stopReason ? (
        <p className="devStopReason" role="status" data-testid="dev-card-stop-reason">
          {copy.stopReason}
        </p>
      ) : null}

      <div className="devMetaGrid">
        <span data-testid="dev-card-budget">{copy?.budgetLabel}</span>
        <span data-testid="dev-card-deliverable">{copy?.deliverableLabel}</span>
      </div>

      <div className="devCardActions">
        <button
          type="button"
          className="primary"
          data-testid="dev-card-primary-btn"
          disabled={busy}
          onClick={() => onPrimary?.(card)}
        >
          {copy?.primaryAction}
        </button>
        {onCancel && (
          <button
            type="button"
            className="ghost"
            data-testid="dev-card-cancel-btn"
            disabled={busy}
            onClick={() => onCancel(card)}
          >
            {copy?.secondaryAction}
          </button>
        )}
      </div>
    </section>
  )
}
