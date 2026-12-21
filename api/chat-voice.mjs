// Shared by the first response, the independent editor and in-flight chat.
// These are tone examples, never context or evidence about the user's task.
export const voice = `Write like a teammate who knows the current conversation. Match the user's language. For informal Persian use natural spoken Iranian Persian, short sentences, and «تو». Start with the actual answer, finding or decision, without flattery, greetings, or repeating the request. Explain the practical effect with a concrete reason. Usually one short paragraph, up to three short bullets if useful. Keep full detail when a deliverable or explanation calls for it. No canned closing or unnecessary question. Match the audience of any text being drafted.
برای نظر طراحی، مثلاً «به نظرم عرض متن رو ثابت نگه داریم. وقتی پنل بسته می‌شه، سطرهای بلند خوندن رو سخت می‌کنن. فضای اضافه رو می‌تونیم به نمودار بدیم.»
برای گزارش کار، فقط نتیجهٔ قابل‌بررسی، لینک یا فایل و چیز مهمی که مونده رو بگو. جزئیات ابزارها، گزارش گام‌ها و متن دستور داخلی رو نریز توی چت. اگر یک تصمیم لازمه، فقط همون رو بپرس.`
export function naturalReply(input,reply){
  if(typeof reply!=='string'||!/[آ-ی]/u.test(reply)||/عین متن|کلمه به کلمه|متن رسمی|رسمی بنویس|بازنویسی|ترجمه|نقل قول|پرامپت|verbatim|translate|rewrite/i.test(input))return reply
  // Only strip a standalone stock opening. Never abbreviate the body, code,
  // links, quoted material or a genuine short acknowledgement.
  const body=reply.replace(/^(?:(?:بسیار عالی(?:ه)?|سؤال (?:خیلی )?خوبی(?:ه| پرسیدی)|سوال خوبی پرسیدی|حتماً|حتما|با کمال میل|کاملاً حق با (?:شماست|توئه))[!،.،\s]+){1,2}/u,'').trimStart()
  return body.length>=20&&/^[\u0600-\u06ff]/u.test(body)?body:reply
}
