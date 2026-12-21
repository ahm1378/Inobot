import React from 'react'

/**
 * In-Chat Private Browser / Desktop Login & Temporary Manual Takeover Card (T072 · FR06, FR13 · A09, A24).
 * Displays explicit model-vision blackout indicator while the user completes MFA / private login,
 * and resumes agent control only when the user explicitly clicks "پایان کنترل دستی".
 */
export default function PrivateTakeover({
  takeover,
  lang = 'fa',
  onEndTakeover,
}) {
  if (!takeover) return null
  const isFa = lang !== 'en'
  const active = takeover.state === 'user_private_control'

  return (
    <section
      className="dev-takeover-card"
      dir={isFa ? 'rtl' : 'ltr'}
      aria-label={isFa ? 'کنترل خصوصی مرورگر و میزکار' : 'Private Browser & Desktop Takeover'}
      style={{
        border: active ? '1px solid #f59e0b' : '1px solid #10b981',
        borderRadius: 12,
        padding: 14,
        background: active ? 'rgba(245, 158, 11, 0.08)' : 'rgba(16, 185, 129, 0.08)',
        marginTop: 10,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 14 }}>
          {active
            ? isFa
              ? '🔒 کنترل خصوصی دست شماست — دید و ثبت کلیدهای مدل خاموش است'
              : '🔒 Private User Control — Model Vision & Keystrokes Disabled'
            : isFa
              ? '✅ ورود انجام شد — ادامهٔ کار به همراه سپرده شد'
              : '✅ Login Complete — Handed Back to Hamrah'}
        </strong>
        <span style={{ fontSize: 12, opacity: 0.85 }}>
          {takeover.surface.toUpperCase()} {takeover.targetOrigin ? `· ${takeover.targetOrigin}` : ''}
        </span>
      </div>

      {takeover.reasonFa && (
        <p style={{ margin: '8px 0', fontSize: 13, lineHeight: 1.6 }}>
          {takeover.reasonFa}
        </p>
      )}

      {active && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
          <button
            type="button"
            className="primary"
            onClick={() => onEndTakeover?.(takeover.id)}
          >
            {isFa ? 'پایان ورود و ادامه توسط همراه' : 'Finish Login & Resume Agent'}
          </button>
        </div>
      )}
    </section>
  )
}
