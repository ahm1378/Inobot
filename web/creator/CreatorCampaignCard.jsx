import React, { useState } from 'react'
import { Film, Image, Mail, Lock, XCircle, CheckCircle2, Download } from 'lucide-react'

export function CreatorCampaignCard({ creatorCampaign, api, sync }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [activeTab, setActiveTab] = useState('all')

  if (!creatorCampaign) return null
  const {
    id: campaignId,
    brandId,
    brandName,
    revision,
    status,
    prohibitions = [],
    extractorUsed,
    card,
  } = creatorCampaign

  const outputs = Array.isArray(card?.outputs) ? card.outputs : []
  const clipOutputs = outputs.filter(o => o.kind === 'video_clip' || o.kind === 'podcast_audio')
  const slideOutputs = outputs.filter(o => o.kind === 'carousel_slide')
  const emailOutputs = outputs.filter(o => o.kind === 'email_newsletter')

  async function emergencyStop() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/creator/campaigns/${campaignId}/steer`, {
        baseRevision: revision,
        instruction: 'فعلاً هیچ‌کدومو نذار و متوقف کن',
      })
      await sync?.()
    } catch (e) {
      setError(e?.message || 'توقف انجام نشد.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      dir="rtl"
      aria-label="کارت کمپین محتوا"
      className="panel stack"
      style={{
        marginTop: 10,
        padding: 12,
        borderRadius: 12,
        maxWidth: '100%',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      }}
    >
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <strong style={{ fontSize: 13 }}>
          کمپین «{brandName}» · نسخهٔ {Number(revision || 1).toLocaleString('fa-IR')}
        </strong>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {prohibitions.includes('no_publish') && (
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
              پیش‌نمایش خصوصی (منتشرنشده)
            </small>
          )}
          {status !== 'paused_by_owner' && status !== 'cancelled' && (
            <button
              type="button"
              aria-label="توقف فوری کمپین"
              disabled={busy}
              onClick={emergencyStop}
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

      {outputs.length > 0 && (
        <div className="row" role="tablist" style={{ flexWrap: 'wrap', gap: 6 }}>
          {[
            ['all', `همه (${outputs.length.toLocaleString('fa-IR')})`],
            ...(clipOutputs.length ? [['clip', 'کلیپ و صدا']] : []),
            ...(slideOutputs.length ? [['slides', `اسلایدها (${slideOutputs.length.toLocaleString('fa-IR')})`]] : []),
            ...(emailOutputs.length ? [['email', 'ایمیل']] : []),
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              onClick={() => setActiveTab(key)}
              style={{ minHeight: 34, padding: '4px 10px', fontSize: 12 }}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {(activeTab === 'all' || activeTab === 'clip') &&
        clipOutputs.map(clip => (
          <div
            key={clip.assetId}
            className="stack"
            style={{ gap: 6, padding: 8, borderRadius: 8, background: 'rgba(128,128,128,0.08)' }}
          >
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Film size={14} /> {clip.titleFa || 'کلیپ آمادهٔ پخش'} ({clip.durationSec} ثانیه)
              </strong>
              <a href={clip.downloadUrl} download style={{ fontSize: 12 }}>
                <Download size={12} /> دانلود
              </a>
            </div>
            {clip.kind === 'video_clip' ? (
              <video
                controls
                preload="metadata"
                src={clip.previewUrl}
                style={{ width: '100%', maxHeight: 240, borderRadius: 8 }}
              />
            ) : (
              <audio controls preload="metadata" src={clip.previewUrl} style={{ width: '100%' }} />
            )}
            {clip.sourceRangeFa && <small style={{ fontSize: 11 }}>منبع: {clip.sourceRangeFa}</small>}
          </div>
        ))}

      {(activeTab === 'all' || activeTab === 'slides') && slideOutputs.length > 0 && (
        <div className="stack" style={{ gap: 6 }}>
          <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Image size={14} /> پست ورق‌زدنی ({slideOutputs.length.toLocaleString('fa-IR')} اسلاید)
          </strong>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
              gap: 8,
            }}
          >
            {slideOutputs.map(sl => (
              <figure
                key={sl.assetId}
                style={{ margin: 0, padding: 6, borderRadius: 8, background: 'rgba(128,128,128,0.08)' }}
              >
                <img
                  src={sl.previewUrl}
                  alt={sl.altFa || sl.titleFa || 'اسلاید'}
                  style={{ width: '100%', height: 'auto', borderRadius: 6, display: 'block' }}
                />
                <figcaption style={{ fontSize: 11, marginTop: 4 }}>{sl.titleFa}</figcaption>
              </figure>
            ))}
          </div>
        </div>
      )}

      {(activeTab === 'all' || activeTab === 'email') &&
        emailOutputs.map(em => (
          <div
            key={em.assetId}
            className="stack"
            style={{ gap: 4, padding: 8, borderRadius: 8, background: 'rgba(128,128,128,0.08)', fontSize: 12 }}
          >
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Mail size={14} /> موضوع ایمیل: {em.subjectFa}
            </strong>
            <p style={{ margin: '4px 0', whiteSpace: 'pre-wrap' }}>{em.plainTextPreview}</p>
            <a href={em.downloadUrl} download style={{ fontSize: 12 }}>
              <Download size={12} /> دریافت نسخهٔ HTML کامل
            </a>
          </div>
        ))}

      {card?.scheduleInfoFa && (
        <small style={{ fontSize: 11 }}>
          زمان‌بندی: <span>{card.scheduleInfoFa}</span>
        </small>
      )}

      <details style={{ fontSize: 11, opacity: 0.8 }}>
        <summary style={{ cursor: 'pointer' }}>منشأ، استخراج‌گر و ابزارهای استفاده‌شده</summary>
        <p style={{ marginTop: 4 }}>
          <CheckCircle2 size={12} /> استخراج‌گر: <bdi dir="ltr">{extractorUsed}</bdi> · شناسهٔ برند:{' '}
          <bdi dir="ltr">{brandId}</bdi> · اثر بیرونی: ۰
        </p>
      </details>

      {status === 'paused_by_owner' && <small>این کمپین به دستور شما متوقف شده است.</small>}
      {error && (
        <small role="alert" style={{ color: '#dc2626' }}>
          {error}
        </small>
      )}
    </section>
  )
}
