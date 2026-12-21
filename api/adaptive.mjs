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

// Compare the recognized numbers (including Persian numerals) and actual
// supporting observations. Prose can differ without constituting a conflict.
export function compareEvidence(candidates,rows,quantities,reply){
  const facts=candidates.map(({claims,draft})=>{
    const docs=new Set(claims.flatMap(claim=>claim.refs.map(k=>rows.get(k).id)))
    const values=new Set(quantities(reply?draft.body:claims.map(o=>o.text).join('\n')))
    return {docs,values}
  })
  if(facts.length!==2)return true
  return ['docs','values'].some(key=>facts[0][key].size!==facts[1][key].size||[...facts[0][key]].some(value=>!facts[1][key].has(value)))
}
