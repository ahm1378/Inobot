import React from 'react'

/**
 * Verified Recipes Management & Measured-Only Savings Panel (T109 · FR24 · A07, A29).
 * Allows viewing, editing, expiring, and deleting learned recipes, displaying time/cost savings
 * ONLY when backed by real measured comparisons (`savingsBasis === 'measured_only'`).
 */
export default function RecipesPanel({
  recipes = [],
  lang = 'fa',
  onEditRecipe,
  onExpireRecipe,
  onDeleteRecipe,
}) {
  const isFa = lang !== 'en'

  return (
    <section
      className="dev-recipes-panel"
      dir={isFa ? 'rtl' : 'ltr'}
      aria-label={isFa ? 'مهارت‌ها و Recipeهای تأییدشدهٔ پروژه' : 'Verified Project Recipes'}
      style={{ display: 'grid', gap: 10, marginTop: 12 }}
    >
      <h3 style={{ margin: 0, fontSize: 15 }}>
        {isFa ? 'مهارت‌های اجرایی تأییدشده (صرفه‌جویی اندازه‌گیری‌شده)' : 'Verified Executable Recipes'}
      </h3>

      {recipes.length === 0 ? (
        <p style={{ fontSize: 13, opacity: 0.75, margin: 0 }}>
          {isFa ? 'هنوز Recipe تأییدشده‌ای برای این پروژه ثبت نشده است.' : 'No verified recipes yet.'}
        </p>
      ) : (
        recipes.map(rcp => {
          const hasMeasured = rcp.stats?.savingsBasis === 'measured_only'
          const savedUsd = hasMeasured ? (rcp.stats.totalSavedUsdNano / 1e9).toFixed(5) : null
          return (
            <article
              key={rcp.id}
              style={{
                border: '1px solid rgba(148, 163, 184, 0.25)',
                borderRadius: 10,
                padding: 12,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong>
                  {rcp.titleFa} <span style={{ fontSize: 12, opacity: 0.7 }}>v{rcp.version}</span>
                </strong>
                <span style={{ fontSize: 12 }}>
                  {rcp.status === 'active'
                    ? isFa
                      ? '✅ فعال'
                      : '✅ Active'
                    : rcp.status === 'needs_reverification'
                      ? isFa
                        ? '⚠️ نیازمند بازآزمایی (تغییر محیط/ورودی)'
                        : '⚠️ Needs Re-verification'
                      : rcp.status}
                </span>
              </div>

              <div style={{ fontSize: 12, marginTop: 6, opacity: 0.88 }}>
                {hasMeasured
                  ? isFa
                    ? `اجراهای موفق: ${rcp.stats.runsCount} · صرفه‌جویی اندازه‌گیری‌شده: ${Math.round(rcp.stats.totalSavedDurationMs)} میلی‌ثانیه و $${savedUsd}`
                    : `Runs: ${rcp.stats.runsCount} · Measured savings: ${Math.round(rcp.stats.totalSavedDurationMs)}ms & $${savedUsd}`
                  : isFa
                    ? `اجراهای موفق: ${rcp.stats?.runsCount || 0} · آمار صرفه‌جویی: بدون خط پایهٔ اندازه‌گیری‌شده`
                    : `Runs: ${rcp.stats?.runsCount || 0} · Savings: unmeasured`}
              </div>

              <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                {onEditRecipe && (
                  <button type="button" onClick={() => onEditRecipe(rcp)}>
                    {isFa ? 'اصلاح دستور' : 'Edit'}
                  </button>
                )}
                {onExpireRecipe && (
                  <button type="button" onClick={() => onExpireRecipe(rcp.id)}>
                    {isFa ? 'منقضی کردن' : 'Expire'}
                  </button>
                )}
                {onDeleteRecipe && (
                  <button type="button" onClick={() => onDeleteRecipe(rcp.id)}>
                    {isFa ? 'پاک کردن' : 'Delete'}
                  </button>
                )}
              </div>
            </article>
          )
        })
      )}
    </section>
  )
}
