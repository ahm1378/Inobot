import React, { useState } from 'react'

const STATUS_LABELS = {
  open: 'پیشنهاد آماده',
  monitoring: 'در حال پیگیری',
  manual_handoff: 'ادامه با شما',
  awaiting_confirmation: 'منتظر تأیید شما',
  unknown_delivery: 'نتیجه نامعلوم — در انتظار استعلام',
  needs_clarification: 'نیاز به یک انتخاب کوتاه',
  closed_with_receipt: 'انجام و تطبیق شد',
  cancelled: 'متوقف شد',
}

export function DailyCaseCard({ dailyCase, api, sync, notify }) {
  const [busy, setBusy] = useState(false)
  if (!dailyCase || !dailyCase.caseId) return null

  const statusLabel = STATUS_LABELS[dailyCase.status] || dailyCase.statusLabelFa || 'پروندهٔ روزمره'
  const options = Array.isArray(dailyCase.options) ? dailyCase.options : []
  const evidence = Array.isArray(dailyCase.evidence) ? dailyCase.evidence : []
  const warnings = Array.isArray(dailyCase.warnings) ? dailyCase.warnings : []

  async function stopTracking() {
    if (busy) return
    setBusy(true)
    try {
      await api(`/api/daily/cases/${encodeURIComponent(dailyCase.caseId)}/stop`, { reason: 'user_stop' })
      notify?.('پیگیری متوقف شد و اعلان‌های در صف لغو شدند.')
      await sync?.()
    } catch (err) {
      notify?.(err.message || 'توقف انجام نشد.')
    } finally {
      setBusy(false)
    }
  }

  async function confirmReminder() {
    if (busy) return
    setBusy(true)
    try {
      await api(`/api/daily/cases/${encodeURIComponent(dailyCase.caseId)}/confirm-reminder`, {})
      notify?.('یادآور واقعی در زمان‌بند همراه ثبت شد.')
      await sync?.()
    } catch (err) {
      notify?.(err.message || 'ثبت یادآور انجام نشد.')
    } finally {
      setBusy(false)
    }
  }

  async function checkMonitorNow() {
    if (busy) return
    setBusy(true)
    try {
      const out = await api('/api/daily/monitors/check-now', {})
      notify?.(
        out?.deliveredAlerts?.length
          ? 'شرط پایش محقق شد و اعلان جدید در گفتگو ثبت شد.'
          : 'قیمت/نرخ زنده هم‌اکنون بررسی شد (هنوز از مرز شرط عبور نکرده است).',
      )
      await sync?.()
    } catch (err) {
      notify?.(err.message || 'بررسی آنی انجام نشد.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="panel stack dailyCaseCard"
      dir="rtl"
      aria-label={dailyCase.titleFa || 'کارت پروندهٔ روزمره'}
      style={{
        marginTop: 10,
        padding: '12px 14px',
        gap: 10,
        maxWidth: '100%',
        boxSizing: 'border-box',
        overflowWrap: 'anywhere',
      }}
    >
      <div
        className="row"
        style={{
          flexWrap: 'wrap',
          gap: 8,
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <strong style={{ fontSize: 14, minWidth: 0 }}>{dailyCase.titleFa || 'پروندهٔ روزمره'}</strong>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {dailyCase.isDemo && (
            <span
              className="dailyDemoBadge"
              style={{
                fontSize: 11,
                padding: '2px 8px',
                borderRadius: 999,
                background: 'rgba(217, 119, 6, 0.16)',
                border: '1px solid rgba(217, 119, 6, 0.45)',
                fontWeight: 600,
              }}
            >
              {dailyCase.demoBadgeFa || 'دموی آزمایشی'}
            </span>
          )}
          <span
            className="dailyStatusBadge"
            style={{
              fontSize: 11,
              padding: '2px 8px',
              borderRadius: 999,
              border: '1px solid var(--line, rgba(128,128,128,0.3))',
            }}
          >
            {statusLabel}
          </span>
        </div>
      </div>

      {dailyCase.headlineFa && (
        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.65 }}>{dailyCase.headlineFa}</p>
      )}

      {dailyCase.questionFa && (
        <div
          role="region"
          aria-label="سؤال تکمیلی"
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            border: '1px dashed var(--line, rgba(128,128,128,0.4))',
            fontSize: 13,
          }}
        >
          <strong>یک سؤال کوتاه: </strong>
          <span>{dailyCase.questionFa}</span>
        </div>
      )}

      {options.length > 0 && (
        <ol
          style={{
            margin: 0,
            paddingRight: 18,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 13,
          }}
        >
          {options.map((opt, idx) => (
            <li key={opt.id || idx} style={{ lineHeight: 1.6 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'baseline' }}>
                <strong>{opt.titleFa}</strong>
                {opt.priceLabelFa && <span>· {opt.priceLabelFa}</span>}
                {opt.badgeFa && <small className="muted">({opt.badgeFa})</small>}
                {opt.url && /^https:\/\//i.test(opt.url) && (
                  <a
                    href={opt.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ fontSize: 12, textDecoration: 'underline' }}
                  >
                    مشاهده در منبع ↗
                  </a>
                )}
              </div>
              {opt.reasonFa && <div className="muted" style={{ fontSize: 12.5 }}>{opt.reasonFa}</div>}
              {opt.rejectionOrRiskFa && (
                <div style={{ fontSize: 12, opacity: 0.88 }}>ریسک/محدودیت: {opt.rejectionOrRiskFa}</div>
              )}
            </li>
          ))}
        </ol>
      )}

      {warnings.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
          {warnings.map((w, i) => (
            <div key={i} role="note">⚠️ {w}</div>
          ))}
        </div>
      )}

      {evidence.length > 0 && (
        <details style={{ fontSize: 12.5 }}>
          <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
            مدرک و جزئیات بررسی ({evidence.length.toLocaleString('fa-IR')})
          </summary>
          <ul style={{ margin: '6px 0 0', paddingRight: 16, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {evidence.map((ev, idx) => (
              <li key={idx}>
                <span>{ev.labelFa || ev}</span>
                {ev.observedAtFa && <small className="muted"> · زمان مشاهده: {ev.observedAtFa}</small>}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div
        className="row"
        style={{
          flexWrap: 'wrap',
          gap: 8,
          marginTop: 2,
          alignItems: 'center',
        }}
      >
        {dailyCase.handoffUrl && /^https:\/\//i.test(dailyCase.handoffUrl) && (
          <a
            href={dailyCase.handoffUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="ghost"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '6px 12px',
              borderRadius: 8,
              textDecoration: 'none',
              fontSize: 12.5,
              maxWidth: '100%',
            }}
          >
            {dailyCase.handoffLabelFa || 'باز کردن پیوند رسمی (ادامه با شما)'}
          </a>
        )}
        {dailyCase.pdfDownloadUrl && dailyCase.pdfDownloadUrl.startsWith('/api/daily/files/') && (
          <a
            href={dailyCase.pdfDownloadUrl}
            download
            className="ghost"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '6px 12px',
              borderRadius: 8,
              textDecoration: 'none',
              fontSize: 12.5,
              maxWidth: '100%',
            }}
          >
            دانلود فایل PDF پاک‌سازی‌شده
          </a>
        )}
        {dailyCase.proposedReminder && !dailyCase.reminderScheduled?.scheduled && (
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={confirmReminder}
            style={{ fontSize: 12.5, padding: '6px 12px' }}
          >
            فعال‌سازی یادآور ({dailyCase.proposedReminder.labelFa || 'زمان‌بندی'})
          </button>
        )}
        {dailyCase.reminderScheduled?.scheduled && (
          <span className="muted" style={{ fontSize: 12 }}>
            ✓ یادآور واقعی ثبت شد
          </span>
        )}
        {dailyCase.status === 'monitoring' && (
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={checkMonitorNow}
            style={{ fontSize: 12.5, padding: '6px 12px' }}
          >
            بررسی آنی قیمت/نرخ زنده
          </button>
        )}
        {['monitoring', 'open', 'awaiting_confirmation'].includes(dailyCase.status) && (
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={stopTracking}
            style={{ fontSize: 12.5, padding: '6px 12px' }}
          >
            توقف پیگیری
          </button>
        )}
      </div>
    </section>
  )
}
