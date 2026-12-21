import { readFileSync } from 'node:fs'
import { normalize } from '../memory/language.mjs'

// Only these bundled files can be loaded. Chat text never becomes a path,
// executable code or a regular expression.
const routes = {
  research: 'تحقیق|جستجو|جست وجو|جست و جو|سرچ|منبع|منابع|پژوهش|راستی آزمایی|جدیدترین|آخرین اخبار|قیمت روز|research|look up|search the web|sources|fact check|latest',
  inbox: 'جیمیل|جی میل|این باکس|اینباکس|صندوق ورودی|نخوانده|خوانده نشده|ایمیل ها|ایمیل های|ایمیل هایم|ایمیل هام|ایمیل هامو|ایمیلام|ایمیلامو|آخرین ایمیل|ایمیل امروز|ایمیل دیروز|gmail|inbox|unread|emails|latest email',
  code: 'پیاده سازی|کدنویسی|برنامه نویسی|کد بزن|تابع بساز|implement|implementation|refactor',
  'code-review': 'کد ریویو|کدریویو|بازبینی کد|بررسی کد|این کد|کد رو|کد را|باگ|اشکال زدایی|دیباگ|پول ریکوئست|تغییرات کد|code review|review code|review this code|debug|bug|pull request|pr|diff|regression',
  memory: 'به خاطر بسپار|به خاطر داشته باش|به یاد داشته باش|یادت بمونه|یادت باشه|یادته|یادت هست|فراموش|حافظه|اسمم|اسم من|درباره من|ترجیح می دم|ترجیح می دهم|remember|forget|my preferences|about me|my name is',
  computer: 'کامپیوتر|کامپیوترم|رایانه|لپ تاپ|لپتاپ|لپتاپم|لپ تاپم|مک بوک|روی مک|روی سرور|سرورم|دستگاه|پوشه|کدکس|آنتی گرویتی|computer|machine|laptop|macbook|my mac|on the server|device|folder|directory|codex|antigravity',
  schedule: 'یادم بنداز|یادم بینداز|یادآوری|یاد آوری|زمانبندی|زمان بندی|هر روز|هر هفته|هر ماه|هر صبح|هر شب|روزانه|هفتگی|ماهانه|راکازو|rakazo|schedule|remind|reminder|every day|daily|weekly|monthly',
  draft: 'پیش نویس|پیشنویس|بازنویسی|ویرایش متن|ترجمه|لحن|در جواب|پاسخ پیشنهادی|draft|rewrite|translate|compose|reply to',
  compare: 'مقایسه|چه فرقی|کدوم بهتره|کدام بهتر|مزایا و معایب|جایگزین|compare|comparison|which is better|tradeoffs|pros and cons|vs|versus',
  meeting: 'صورت جلسه|صورتجلسه|گزارش جلسه|خلاصه جلسه|تصمیم های جلسه|کارهای جلسه|meeting notes|meeting minutes|action items',
  plan: 'برنامه ریزی|برنامه اجرایی|برنامه پروژه|طرح اجرایی|نقشه راه|اولویت بندی|roadmap|project plan|action plan|prioritize',
}
const defaults = new Map([['researcher', 'research'], ['writer', 'draft'], ['developer', 'code']])
const cues = new Map(Object.entries(routes).map(([id, text]) => [id, text.split('|')]))

function loadSkill(id) {
  const file = readFileSync(new URL(`./${id}/SKILL.md`, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const parts = /^---\nname: ([a-z-]+)\ndescription: [^\n]+\n---\n+# ([^\n]+)\n+([\s\S]+)$/u.exec(file)
  if (!parts || id !== parts[1] || !parts[3].trim()) throw new Error(`Invalid packaged skill: ${id}`)
  return Object.freeze({ id, title: parts[2], instructions: parts[3].trim() })
}

export const skills = Object.freeze([...cues.keys()].map(loadSkill))

export function selectSkills(text, role = 'assistant') {
  if (typeof text !== 'string') return []
  const words = normalize(text.slice(0, 16000)).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (!words) return []
  const query = ' ' + words + ' '
  const preferred = defaults.get(role)
  let writing
  if (/ (بنویس|write) /u.test(query)) {
    const programming = / (کد|تابع|تست|اسکریپت|code|function|tests?|script) /u.test(query)
    const prose = / (نامه|ایمیل|متن|پیام|مقاله|email|article|message|letter) /u.test(query)
    writing = programming && !prose ? 'code' : 'draft'
  }
  const matches = []
  for (const skill of skills) {
    let score = skill.id === writing ? 2 : 0
    for (const cue of cues.get(skill.id)) {
      if (query.includes(' ' + cue + ' ')) score += cue.includes(' ') ? 2 : 1
    }
    if (score) matches.push({ skill, score: score + (preferred === skill.id ? 0.5 : 0) })
  }
  // The chosen role breaks ties and covers requests without specific cues.
  if (!matches.length) return skills.filter(skill => skill.id === preferred)
  return matches.sort((a, b) => b.score - a.score).slice(0, 3).map(match => match.skill)
}
