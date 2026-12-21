import React from 'react'

// Sanitized Morning Summary Card UI (T047 · FR22, FR23 · A08, A16).
export function MorningCard({ card, onOpenRun }) {
  if (!card) return null
  return (
    <section className="devStartCard" dir="rtl" data-testid="dev-morning-card">
      <strong>{card.summaryFa}</strong>
      {(card.items || []).map(item => (
        <div key={item.runId} className="devRunCard" onClick={() => onOpenRun?.(item.runId)}>
          <div className="devCardHeader">
            <strong>{item.projectName}</strong>
            <span className="devBadge">{item.state}</span>
          </div>
          <p className="devGoalText" style={{ fontWeight: 400 }}>
            {item.headlineFa}
          </p>
          <a
            href={item.deepLink}
            onClick={e => {
              if (onOpenRun) {
                e.preventDefault()
                onOpenRun(item.runId)
              }
            }}
            style={{ fontSize: 12 }}
          >
            مشاهدهٔ نتیجه و شواهد ←
          </a>
        </div>
      ))}
    </section>
  )
}
