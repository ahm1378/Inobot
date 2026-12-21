import React, { useState } from 'react'

// Interactive Line-Diff & Hunk Selector UI Component (T042 · FR17, FR19 · A13, A15).
export function DiffSelector({ parsedDiff, busy = false, onApplySubset }) {
  const allIds = (parsedDiff?.files || []).flatMap(f => f.hunks.map(h => h.id))
  const [selected, setSelected] = useState(() => new Set(allIds))

  if (!parsedDiff?.files?.length) return null

  function toggleHunk(id) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const isPartial = selected.size > 0 && selected.size < allIds.length

  return (
    <div className="devStartCard" dir="rtl" data-testid="dev-diff-selector">
      <div className="devCardHeader">
        <strong style={{ fontSize: 13 }}>
          بررسی خط‌به‌خط Diff ({parsedDiff.fileCount} فایل · +{parsedDiff.totalAdditions} / −
          {parsedDiff.totalDeletions})
        </strong>
        {parsedDiff.hasSensitivePathChanges && (
          <span className="devBadge blocked">مسیر حساس</span>
        )}
      </div>

      {parsedDiff.files.map(file => (
        <div key={file.path} className="devRunCard" style={{ cursor: 'default' }}>
          <div className="devCardHeader" dir="ltr">
            <strong style={{ fontSize: 12 }}>{file.path}</strong>
            <span className="devBadge">{file.status}</span>
          </div>
          {file.hunks.map(hunk => (
            <div key={hunk.id} style={{ marginTop: 4 }}>
              <label className="row" style={{ fontSize: 11, gap: 6 }} dir="ltr">
                <input
                  type="checkbox"
                  checked={selected.has(hunk.id)}
                  onChange={() => toggleHunk(hunk.id)}
                  data-testid={`hunk-check-${hunk.id}`}
                />
                <code>{hunk.header}</code>
              </label>
              <pre className="devPatchPreview" dir="ltr">
                {hunk.lines
                  .map(l => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)
                  .join('\n')}
              </pre>
            </div>
          ))}
        </div>
      ))}

      {isPartial && (
        <p className="devStopReason" data-testid="dev-partial-diff-warning">
          با انتخاب بخشی از تغییرات ({selected.size} از {allIds.length} بخش)، تأیید و نتیجهٔ آزمون نسخهٔ
          قبلی باطل می‌شود و نسخهٔ جدید پیش از تحویل دوباره آزمایش خواهد شد.
        </p>
      )}

      {onApplySubset && isPartial && (
        <button
          type="button"
          className="primary"
          data-testid="dev-apply-partial-diff-btn"
          disabled={busy || selected.size === 0}
          onClick={() => onApplySubset([...selected])}
        >
          ساخت نسخهٔ جدید با بخش‌های انتخابی و آزمون مجدد
        </button>
      )}
    </div>
  )
}
