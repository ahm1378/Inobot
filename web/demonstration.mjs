export const destinations = { browser: 'مرورگر وب', computer: 'کامپیوتر شخصی', cloud: 'میزکار همراه' }
export const maxSteps = 24

const navigation = {
  enter: 'Enter', tab: 'Tab', backspace: 'Backspace', escape: 'Escape',
  left: 'پیکان چپ', right: 'پیکان راست', up: 'پیکان بالا', down: 'پیکان پایین',
}

// Return only fixed labels. Never keep a request, response, URL, coordinate,
// page label, shortcut character or typed value in the draft.
export function describeAction(target, action) {
  if (!Object.hasOwn(destinations, target)) return
  const web = target === 'browser'
  switch (action.kind) {
    case 'open': return 'صفحهٔ [نشانی عمومی یا نام صفحه] را باز کن.'
    case 'back': return 'به صفحهٔ قبلی برگرد.'
    case 'reload': return 'صفحه را دوباره بارگذاری کن.'
    case 'click': return web ? 'پیوند [نام پیوند] را دنبال کن.' : 'روی [نام گزینه] کلیک کن.'
    case 'doubleClick': return web ? 'پیوند [نام پیوند] را دنبال کن.' : 'روی [نام گزینه] دوبار کلیک کن.'
    case 'scroll': return action.delta > 0 ? 'صفحه را به پایین پیمایش کن.' : 'صفحه را به بالا پیمایش کن.'
    case 'drag': return '[مورد] را به [مقصد] بکش.'
    case 'text': return '[متن غیرخصوصی] را در [نام کادر] وارد کن.'
    case 'key':
      if (action.modifiers?.length) return 'از [نام میان‌بر] استفاده کن.'
      if (Object.hasOwn(navigation, action.key)) return 'کلید ' + navigation[action.key] + ' را بزن.'
  }
}

export function addStep(steps, target, action) {
  const step = describeAction(target, action)
  if (!step || steps.length >= maxSteps || (action.kind === 'scroll' && step === steps.at(-1))) return steps
  return [...steps, step]
}

export function instructions(text, result) {
  const steps = text.split('\n').map(line => line.trim()).filter(Boolean)
  const numbered = steps.map((step, i) => (i + 1).toLocaleString('fa-IR') + '. ' + step)
  return [...numbered, 'نتیجهٔ مورد انتظار — ' + result.trim(),
    'نتیجه را با شواهد بررسی کن و گزارش بده. اگر مرحله‌ای مبهم بود یا نتیجه را ندیدی، توقف کن و توضیح بده.'].join('\n')
}
