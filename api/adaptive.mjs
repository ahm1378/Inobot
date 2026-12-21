// Decisions use the request and validation outcomes, never the benchmark,
// tool-supplied policy, model self-ratings, account secrets or past text.
export const DEFAULT_SPECIALIST='deepseek/deepseek-v4-pro-0813'
export function specialist(env,base){
  if(!base?.shared||base.provider!=='openrouter')return null
  const name=env.ADAPTIVE_EXPERT_MODEL??DEFAULT_SPECIALIST
  if(!name||name===base.model||!/^[-a-z0-9._]+\/[-a-z0-9._]+$/i.test(name))return null
  return name
}

const explanations={
  single:'یک روش برای شروع کافیه.',
  verified:'نتیجه با بررسی اولیه تأیید شد.',
  failed:'پاسخ اول از بررسی نگذشت. راه دیگه‌ای رو امتحان می‌کنم.',
  complex:'چند شرط باید هم‌زمان برقرار باشه.',
  thin:'آزمون‌های پروژه همهٔ حالت‌ها رو پوشش نمی‌دن.',
  disagree:'نتیجهٔ روش‌ها با هم فرق داشت.',
  repair:'برای رفع خطاهای باقی‌مانده کمک بیشتری لازمه.',
  review:'هر دو جواب نیاز به یک بررسی مستقل دارن.',
  sources:'برای مقایسه باید چند منبع رو کنار هم گذاشت.',
  partial:'پاسخ به همهٔ منبع‌های لازم ارجاع نداد.',
  revision:'بعضی از اطلاعات اصلاح شده و به بازبینی نیاز داره.',
  draft:'متن پیش‌نویس باید با اصل پیام‌ها تطبیق داده بشه.'
}
const conditional=/\b(?:except|otherwise|unless|must|if|ties?|minimize|maximize|after|before|priority|multiple|exactly|precedence|excluding|earliest|latest|overlap|simultaneous)\b|به جز|اگر|در صورت|همزمان|هم‌زمان|کمترین|بیشترین|ترتیب|باید|مشروط|به شرط|حداقل|حداکثر/giu
const revised=/\b(?:supersed\w*|correction|revised|cancelled|canceled|overrid\w*|replac\w*|no longer|obsolete|amendment)\b|جایگزین|اصلاحیه|اصلاح شد|لغو شد|منتفی|جدیدترین/iu
const comparison=/\b(?:compare|contrast|all sources|reconcile|cross.check|each source|all pages)\b|مقایس|تطبیق|همهٔ (?:صفح|منبع)/iu

export function difficulty({kind,spec,sources,goal}){
  const conditions=goal.match(conditional)?.length||0
  if(kind==='code'){
    const size=spec.editable.reduce((total,file)=>total+spec.files[file].length,0)
    return {complex:conditions>=3||goal.length>390||spec.editable.length>1||size>1700||spec.tests.length>2}
  }
  const multiple=sources.length>1
  const changed=kind==='mail'&&sources.some(d=>revised.test(d.title+'\n'+d.text))
  return {complex:multiple||changed||goal.length>360||conditions>=3||sources.reduce((n,d)=>n+d.text.length,0)>8500,
    changed,multiple,fullCoverage:multiple&&comparison.test(goal)}
}

export function routing({kind,spec,sources,goal,expert,onChange}){
  const flags=difficulty({kind,spec,sources,goal})
  const stages=[{route:'single',reason:'single'}]
  const select=(route,reason)=>{
    if(!['single','multi','expert'].includes(route)||!Object.hasOwn(explanations,reason))throw Error('Unknown routing decision')
    if(route==='expert'&&!expert)throw Error('No approved specialist')
    if(stages.at(-1).route==='expert'&&route!=='expert')return
    if(stages.at(-1).route!==route||stages.at(-1).reason!==reason)stages.push({route,reason})
    onChange(route,explanations[reason],stages.slice())
  }
  return {...flags,expert,select}
}

function normalizeClaimText(raw) {
  return String(raw || '')
    .replace(/[\u06f0-\u06f9]/gu, ch => String(ch.codePointAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/gu, ch => String(ch.codePointAt(0) - 0x0660))
    .replace(/[يى]/gu, 'ی')
    .replace(/ك/gu, 'ک')
    .replace(/\u200c/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

const CLAIM_STOP_WORDS = new Set([
  'است','بود','شد','شده','میباشد','می','باشد','به','در','از','با','را','رو','برای','تا','یا','که','مبلغ','عدد','مقدار','معادل','تومان','تومن','ریال','هزار','میلیون','میلیارد','بدهکار','بستانکار','منفی','مثبت'
])

function extractBoundClaimTuples(text, refKey, quantitiesFn) {
  const norm = normalizeClaimText(text)
  if (!norm) return []
  const tuples = []

  // 1. Preserve structured YYYY/MM/DD or DD/MM/YYYY dates in exact order so 1405/09/10 !== 1405/10/09
  const withoutDates = norm.replace(/\b(\d{2,4}[/-]\d{1,2}[/-]\d{1,2})\b/gu, (_, dateToken) => {
    tuples.push(`${refKey}|DATE|${dateToken.replace(/-/g, '/')}`)
    return ' '
  })

  // 2. Split conjunctions separating distinct attribute-value clauses ("فروش 100 و هزینه 40")
  const clauses = withoutDates
    .split(/[،؛;\n]|\s+و\s+(?=[^\d]*\d)/u)
    .map(c => c.trim())
    .filter(Boolean)

  for (const clause of clauses) {
    const sign =
      /(?:^|\s)-\s*\d|\bمنفی\b|بدهکار|کسر(?:ی)?|ضرر|زیان/u.test(clause)
        ? '-'
        : /(?:^|\s)\+\s*\d|بستانکار/u.test(clause)
          ? '+'
          : 'u'

    const anchorTokens = clause
      .replace(/[+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?/gu, ' ')
      .replace(/[^\p{L}\s]/gu, ' ')
      .toLowerCase()
      .split(/\s+/u)
      .filter(w => w && !CLAIM_STOP_WORDS.has(w))
    const subjectAnchor = anchorTokens.join('_') || '_'

    // Extract currency-aware numbers (canonicalizing Toman <-> Rial as IRR = Toman * 10)
    let matchedAny = false
    const numRx = /([+-]?\d{1,3}(?:,\d{3})+|[+-]?\d+(?:\.\d+)?)\s*(هزار|میلیون|میلیارد)?\s*(تومان|تومن|ریال)?/gu
    for (const m of clause.matchAll(numRx)) {
      matchedAny = true
      const rawVal = Math.abs(Number(m[1].replace(/,/g, '')))
      const mult = m[2] === 'میلیارد' ? 1e9 : m[2] === 'میلیون' ? 1e6 : m[2] === 'هزار' ? 1e3 : 1
      const unit = m[3] || ''
      const val = rawVal * mult
      const canonicalVal =
        unit === 'تومان' || unit === 'تومن'
          ? `IRR:${Math.round(val * 10)}`
          : unit === 'ریال'
            ? `IRR:${Math.round(val)}`
            : `NUM:${val}`
      tuples.push(`${refKey}|${subjectAnchor}|${sign}|${canonicalVal}`)
    }

    if (!matchedAny && typeof quantitiesFn === 'function') {
      for (const q of quantitiesFn(clause) || []) {
        tuples.push(`${refKey}|${subjectAnchor}|${sign}|Q:${q}`)
      }
    }
  }
  return tuples
}

// Compare recognized numbers/dates/currencies bound to their subject, field, polarity and supporting document refs (`T014`).
// Order differences and exact Rial <-> Toman conversions are accepted; subject/column/sign/date swaps are flagged as conflicts.
export function compareEvidence(candidates,rows,quantities,reply){
  if(!Array.isArray(candidates)||candidates.length!==2)return true
  const facts=candidates.map(({claims=[],draft})=>{
    const docs=new Set(claims.flatMap(claim=>(claim.refs||[]).map(k=>rows.get(k)?.id??String(k))))
    const rawValues=new Set(quantities(reply?draft.body:claims.map(o=>o.text).join('\n')))
    const bound=new Set()
    const subjectByRefValue=new Map()
    let ambiguousHomonym=false

    if(reply&&draft?.body){
      for(const t of extractBoundClaimTuples(draft.body,[...docs].sort().join('+'),quantities))bound.add(t)
    }else{
      for(const claim of claims){
        const refKey=[...new Set((claim.refs||[]).map(k=>rows.get(k)?.id??String(k)))].sort().join('+')
        const claimTuples=extractBoundClaimTuples(claim.text,refKey,quantities)
        for(const t of claimTuples){
          bound.add(t)
          const [,subj,,val]=t.split('|')
          if(subj&&subj!=='_'&&!refKey){
            const prev=subjectByRefValue.get(subj)
            if(prev&&prev!==val)ambiguousHomonym=true
            subjectByRefValue.set(subj,val)
          }
        }
      }
    }
    return {docs,rawValues,bound,ambiguousHomonym}
  })

  if(facts.some(f=>f.ambiguousHomonym))return true
  if(facts[0].docs.size!==facts[1].docs.size||[...facts[0].docs].some(d=>!facts[1].docs.has(d)))return true
  if(facts[0].bound.size>0||facts[1].bound.size>0){
    return facts[0].bound.size!==facts[1].bound.size||[...facts[0].bound].some(v=>!facts[1].bound.has(v))
  }
  return facts[0].rawValues.size!==facts[1].rawValues.size||[...facts[0].rawValues].some(v=>!facts[1].rawValues.has(v))
}
