import React from 'react'

/**
 * Unified Delivery Card for Patch, Draft PR, Changed Files, Private Preview, Tests & Remaining Decisions (T098 · FR17, FR19 · A13, A27).
 * Surfaces live HTTP/digest health per link so a 404 or expired preview is never presented as a healthy delivery.
 */
export default function UnifiedDelivery({
  delivery,
  lang = 'fa',
  onOpenLink,
  onSelectDecision,
}) {
  if (!delivery) return null
  const isFa = lang !== 'en'

  return (
    <section
      className="dev-unified-delivery"
      dir={isFa ? 'rtl' : 'ltr'}
      aria-label={isFa ? 'خلاصهٔ یکپارچهٔ تحویل' : 'Unified Delivery Summary'}
      style={{
        border: '1px solid rgba(148, 163, 184, 0.25)',
        borderRadius: 14,
        padding: 16,
        marginTop: 12,
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <strong style={{ fontSize: 15 }}>
          {delivery.overallDeliveryReady
            ? isFa
              ? '✅ بستهٔ تحویل تأییدشده آماده است'
              : '✅ Verified Deliverable Ready'
            : delivery.brokenLinks?.length > 0
              ? isFa
                ? '⚠️ یکی از لینک‌های تحویل نامعتبر یا منقضی است (۴۰۴/خطا)'
                : '⚠️ Deliverable Link Broken or Expired'
              : isFa
                ? '⏳ نیازمند تصمیم نهایی شما'
                : '⏳ Action Required'}
        </strong>
        <span style={{ fontSize: 12, opacity: 0.8 }}>
          {isFa ? `نسخه ${delivery.revision}` : `Rev ${delivery.revision}`}
        </span>
      </header>

      {delivery.links?.length > 0 && (
        <ul style={{ listStyle: 'none', padding: 0, margin: '12px 0', display: 'grid', gap: 8 }}>
          {delivery.links.map(link => (
            <li
              key={`${link.kind}-${link.url}`}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                padding: '8px 10px',
                borderRadius: 8,
                background: link.healthy ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.1)',
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{link.labelFa}</div>
                <div style={{ fontSize: 11, opacity: 0.78 }}>
                  {link.digestOrSha ? `SHA: ${String(link.digestOrSha).slice(0, 12)} · ` : ''}
                  {link.healthy
                    ? isFa
                      ? 'مجوز و نسخه تأیید شد'
                      : 'Verified'
                    : `${isFa ? 'ناموفق:' : 'Failed:'} ${link.failureReason}`}
                </div>
              </div>
              {link.healthy ? (
                <a
                  href={link.url}
                  onClick={e => {
                    if (onOpenLink) {
                      e.preventDefault()
                      onOpenLink(link)
                    }
                  }}
                  style={{ fontSize: 13, fontWeight: 600 }}
                >
                  {isFa ? 'مشاهده' : 'Open'}
                </a>
              ) : (
                <span style={{ fontSize: 12, color: '#ef4444' }}>
                  {isFa ? 'غیرفعال' : 'Unavailable'}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {delivery.changedFiles?.length > 0 && (
        <div style={{ fontSize: 12, marginTop: 8 }}>
          <strong>{isFa ? `فایل‌های تغییریافته (${delivery.changedFiles.length}):` : `Changed files (${delivery.changedFiles.length}):`}</strong>{' '}
          {delivery.changedFiles.map(f => f.path).join('، ')}
        </div>
      )}

      {delivery.remainingDecisions?.map(dec => (
        <div key={dec.id} style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid rgba(148,163,184,0.2)' }}>
          <div style={{ fontSize: 13, marginBottom: 6 }}>{dec.promptFa}</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {(dec.options || []).map(opt => (
              <button key={opt.id} type="button" onClick={() => onSelectDecision?.(dec.id, opt.id)}>
                {opt.labelFa}
              </button>
            ))}
          </div>
        </div>
      ))}
    </section>
  )
}
