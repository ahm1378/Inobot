// Shared by the first response, the independent editor and in-flight chat.
// These are tone examples, never context or evidence about the user's task.
export const voice = `Write like a teammate who knows the current conversation. Match the user's language. For informal Persian use natural spoken Iranian Persian, short sentences, and «تو». Start with the actual answer, finding or decision, without flattery, greetings, or repeating the request. Explain the practical effect with a concrete reason. Usually one short paragraph, up to three short bullets if useful. Keep full detail when a deliverable or explanation calls for it. No canned closing or unnecessary question. Match the audience of any text being drafted.
برای نظر طراحی، مثلاً «به نظرم عرض متن رو ثابت نگه داریم. وقتی پنل بسته می‌شه، سطرهای بلند خوندن رو سخت می‌کنن. فضای اضافه رو می‌تونیم به نمودار بدیم.»
برای گزارش کار، فقط نتیجهٔ قابل‌بررسی، لینک یا فایل و چیز مهمی که مونده رو بگو. جزئیات ابزارها، گزارش گام‌ها و متن دستور داخلی رو نریز توی چت. اگر یک تصمیم لازمه، فقط همون رو بپرس.`
export function naturalReply(input,reply){
  return polishConversationalReply(input,reply)
}

/**
 * Task- & Preference-Driven Response Register Extractor (`T055`, `contracts/conversation.md`).
 * Separates outer conversational register from inner drafted-deliverable register (e.g. formal letter inside informal chat).
 */
export function extractResponseRegister(input, savedPreferences = []) {
  const s = String(input || '')
  const prefsText = (savedPreferences || []).join(' ')
  const preferredChatTone = /رسمی/u.test(prefsText) ? 'formal' : 'friendly'

  const isVentingOrUndecided =
    /(?:خسته(?:‌ام|\s+شدم)|دودلم|ناراحتم|کلافه(?:‌ام)?|گیج\s+شدم|فقط\s+می[\s‌]?خوام\s+حرف\s+بزنم)/u.test(s) &&
    !/(?:بساز|دیپلوی|ارسال\s+کن|پرداخت\s+کن)/u.test(s)
  const isDirectCritique =
    /(?:مخالف\s+نظرم|بی[\s‌]?تعارف\s+ایراد|ضعف[\s‌]?های|نقد\s+جدی|به\s+چالش\s+بکش)/u.test(s)
  const asksFormalDeliverable =
    /(?:نامه\s+(?:اداری|رسمی)|متن\s+رسمی|ایمیل\s+رسمی|رسمی\s+بنویس|خطاب\s+به\s+(?:رئیس|مدیرعامل|استاد))/u.test(s)

  return {
    register: isVentingOrUndecided
      ? 'empathetic_conversational'
      : isDirectCritique
        ? 'direct_critique'
        : 'teammate_direct',
    chatTone: preferredChatTone,
    deliverableRegister: asksFormalDeliverable ? 'formal' : preferredChatTone,
    suppressUnsolicitedTools: isVentingOrUndecided,
  }
}

/**
 * Polishes outer conversational openings while byte-preserving all fenced code, inline code,
 * formal/quoted spans (`«...»`, `"..."`, `“...”`), and numbers (`T055`).
 */
export function polishConversationalReply(input, reply) {
  if (
    typeof reply !== 'string' ||
    !/[آ-ی]/u.test(reply) ||
    /عین متن|کلمه به کلمه|بازنویسی|ترجمه|نقل قول|پرامپت|verbatim|translate|rewrite/i.test(String(input || ''))
  ) {
    return reply
  }

  // Mask protected spans (code fences, inline code, guillemets & quotes) so style cleanup can NEVER alter them!
  const vault = []
  const masked = reply.replace(
    /```[\s\S]*?```|`[^`\r\n]+`|«[^»\r\n]+»|“[^”\r\n]+”|"[^"\r\n]+"/gu,
    match => {
      const token = `\uE000SPAN_${vault.length}\uE001`
      vault.push(match)
      return token
    },
  )

  const cleaned = masked
    .replace(
      /^(?:(?:بسیار عالی(?:ه)?|سؤال (?:خیلی )?خوبی(?:ه| پرسیدی)|سوال خوبی پرسیدی|حتماً|حتما|با کمال میل|کاملاً حق با (?:شماست|توئه))[!،.،\s]+){1,3}/u,
      '',
    )
    .trimStart()

  const restored = cleaned.replace(/\uE000SPAN_(\d+)\uE001/gu, (_, idx) => vault[Number(idx)] ?? '')
  return restored.length >= 16 ? restored : reply
}
