import React, { useState } from 'react'
import { CheckCircle2, Lock, ShieldCheck, ExternalLink, FileText, XCircle } from 'lucide-react'

export function ManagerCard({ managerGoal, api, sync, openComputer }) {
  const [urlInput, setUrlInput] = useState('')
  const [showUrlField, setShowUrlField] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [openedEvidence, setOpenedEvidence] = useState(null)

  if (!managerGoal) return null
  const { id: goalId, version, status, card, brief, prohibitions = [] } = managerGoal

  async function pickOption(opt) {
    if (busy) return
    if (opt.kind === 'enter_org_url') {
      setShowUrlField(true)
      return
    }
    if (opt.kind === 'pick_window' && openComputer) {
      openComputer('')
      return
    }
    setBusy(true)
    setError('')
    try {
      await api(`/api/manager/goals/${goalId}/select`, {
        revision: version,
        optionId: opt.optionId,
      })
      await sync?.()
    } catch (e) {
      setError(e?.message || 'خطا در ثبت انتخاب')
    } finally {
      setBusy(false)
    }
  }

  async function submitOrgUrl(e) {
    e.preventDefault()
    if (busy || !urlInput.trim()) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/manager/goals/${goalId}/provide-url`, {
        revision: version,
        url: urlInput.trim(),
      })
      setUrlInput('')
      setShowUrlField(false)
      await sync?.()
    } catch (e) {
      setError(e?.message || 'نشانی معتبر نیست.')
    } finally {
      setBusy(false)
    }
  }

  async function cancelGoal() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/manager/goals/${goalId}/cancel`, { revision: version })
      await sync?.()
    } catch (e) {
      setError(e?.message || 'لغو انجام نشد.')
    } finally {
      setBusy(false)
    }
  }

  async function viewEvidence(evId) {
    setError('')
    try {
      const res = await api(`/api/manager/evidence/${evId}`)
      setOpenedEvidence(res.evidence)
    } catch (e) {
      setError(e?.message || 'دسترسی به این شاهد ممکن نیست.')
    }
  }

  return (
    <section
      dir="rtl"
      aria-label="کارت همراه مدیر"
      className="panel stack"
      style={{
        marginTop: 10,
        padding: 12,
        borderRadius: 12,
        maxWidth: '100%',
        overflowWrap: 'anywhere',
      }}
    >
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <ShieldCheck size={16} />
          {brief ? `گزارش مستند · ${brief.orgName} / ${brief.channelLabel}` : 'همراه مدیر'}
        </strong>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {prohibitions.includes('no_send') && (
            <small
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 11,
                background: 'rgba(16,185,129,0.12)',
              }}
            >
              <Lock size={12} />
              منع ارسال فعال (فقط گزارش خصوصی)
            </small>
          )}
          {status !== 'cancelled' && (
            <button
              type="button"
              aria-label="توقف فوری"
              disabled={busy}
              onClick={cancelGoal}
              style={{
                minHeight: 36,
                padding: '4px 10px',
                fontSize: 12,
                borderRadius: 8,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <XCircle size={14} /> توقف فوری
            </button>
          )}
        </div>
      </div>

      {card?.instanceBase && (
        <div style={{ fontSize: 12, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
          مقصد: <bdi dir="ltr">{card.instanceBase}</bdi>
        </div>
      )}

      {Array.isArray(card?.recipients) && card.recipients.length > 0 && (
        <div
          role="group"
          aria-label="انتخاب مخاطب هم‌نام"
          className="stack"
          style={{ gap: 6, fontSize: 12, maxWidth: '100%' }}
        >
          <strong>تفکیک مخاطب هم‌نام پیش از ادامه:</strong>
          {card.recipients.map(rec => (
            <div
              key={rec.personId}
              style={{
                padding: '6px 8px',
                borderRadius: 8,
                background: 'rgba(128,128,128,0.08)',
                maxWidth: '100%',
                overflowWrap: 'anywhere',
              }}
            >
              <span>{rec.displayName}</span> · سازمان: <strong>{rec.orgName}</strong> ·{' '}
              <bdi dir="ltr">{rec.handle}</bdi>
            </div>
          ))}
        </div>
      )}

      {card?.draftForItFa && (
        <blockquote
          style={{
            margin: '6px 0',
            padding: '8px 10px',
            borderRadius: 8,
            fontSize: 12,
            background: 'rgba(128,128,128,0.08)',
          }}
        >
          {card.draftForItFa}
        </blockquote>
      )}

      {card?.kind === 'private_login' && (
        <div className="stack" style={{ gap: 8 }}>
          <small>
            محیط اجرا: <strong>{card.environment === 'personal_mac' ? 'فقط مک شخصی' : 'کامپیوتر همراه'}</strong> · دامنه:{' '}
            <bdi dir="ltr">{card.instanceBase}</bdi>
          </small>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {openComputer && (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => openComputer(card.instanceBase)}
                style={{ minHeight: 36 }}
              >
                <Lock size={14} /> ورود خصوصی در صفحهٔ شرکت
              </button>
            )}
            <button type="button" disabled={busy} onClick={cancelGoal} style={{ minHeight: 36 }}>
              <XCircle size={14} /> انصراف
            </button>
          </div>
        </div>
      )}

      {Array.isArray(card?.options) && card.options.length > 0 && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          {card.options.map(opt => (
            <button
              key={opt.optionId}
              type="button"
              disabled={busy}
              onClick={() => pickOption(opt)}
              style={{ minHeight: 36, padding: '6px 12px', fontSize: 13 }}
            >
              {opt.labelFa}
            </button>
          ))}
        </div>
      )}

      {showUrlField && (
        <form onSubmit={submitOrgUrl} className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          <input
            type="url"
            dir="ltr"
            value={urlInput}
            onChange={e => setUrlInput(e.target.value)}
            placeholder="https://chat.company.org"
            aria-label="نشانی تیم شرکت"
            style={{ flex: '1 1 180px', minWidth: 0 }}
            disabled={busy}
          />
          <button type="submit" className="primary" disabled={busy || !urlInput.trim()} style={{ minHeight: 36 }}>
            تأیید نشانی
          </button>
        </form>
      )}

      {brief && (
        <div className="stack" style={{ gap: 8, fontSize: 13 }}>
          {Array.isArray(brief.needsMyReply) && brief.needsMyReply.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              <strong>منتظر پاسخ شما ({brief.needsMyReply.length.toLocaleString('fa-IR')})</strong>
              {brief.needsMyReply.map(item => (
                <div
                  key={item.evidenceId}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'rgba(128,128,128,0.08)',
                  }}
                >
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                    <strong>{item.authorName}</strong>
                    <button
                      type="button"
                      onClick={() => viewEvidence(item.evidenceId)}
                      style={{ fontSize: 12, padding: '2px 8px' }}
                    >
                      <ExternalLink size={12} /> دیدن شاهد
                    </button>
                  </div>
                  <p style={{ margin: '4px 0' }}>{item.excerpt}</p>
                  {item.draftPreview && (
                    <details style={{ fontSize: 12 }}>
                      <summary style={{ cursor: 'pointer' }}>
                        <FileText size={12} /> پیش‌نویس خصوصی آماده‌شده (ارسال‌نشده)
                      </summary>
                      <p style={{ marginTop: 4 }}>{item.draftPreview}</p>
                    </details>
                  )}
                </div>
              ))}
            </div>
          )}

          {openedEvidence && (
            <div
              role="region"
              aria-label="جزئیات شاهد"
              style={{ padding: 8, borderRadius: 8, border: '1px solid rgba(128,128,128,0.25)', fontSize: 12 }}
            >
              <strong>شاهد تأییدشده ({openedEvidence.authorName}):</strong> {openedEvidence.excerpt} ·{' '}
              <bdi dir="ltr">{openedEvidence.remotePostId}</bdi>
            </div>
          )}

          {brief.scopeDisclosureFa && (
            <details style={{ fontSize: 12, opacity: 0.85 }}>
              <summary style={{ cursor: 'pointer' }}>چطور شمردم؟ (محدوده و پوشش)</summary>
              <p style={{ marginTop: 4 }}>
                <CheckCircle2 size={12} /> {brief.scopeDisclosureFa} · تعداد پیام ارسالی: ۰
              </p>
            </details>
          )}
        </div>
      )}

      {status === 'cancelled' && <small>این درخواست لغو شده است.</small>}
      {error && (
        <small role="alert" style={{ color: '#dc2626' }}>
          {error}
        </small>
      )}
    </section>
  )
}
