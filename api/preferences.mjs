import {normalize,entityKey} from '../memory/language.mjs'
import {fail} from './store.mjs'

const source='preferences'
const like='دوست دارم', dislike='دوست ندارم', name='نام دلخواه'
const styles=[
  ['طول پاسخ','کوتاه','brief','کوتاه|مختصر|خلاصه|موجز|brief|concise|short'],
  ['طول پاسخ','مفصل','detailed','مفصل|بلند|طولانی|با جزئیات|پر جزئیات|detailed|long|in depth'],
  ['لحن پاسخ','صمیمی','friendly','دوستانه|صمیمی|خودمانی|خودمونی|غیر رسمی|محاوره ای|casual|friendly|informal'],
  ['لحن پاسخ','رسمی','formal','رسمی|formal|professional'],
  ['زبان پاسخ','فارسی','Persian','فارسی|persian|farsi'],
  ['زبان پاسخ','انگلیسی','English','انگلیسی|english'],
  ['قالب پاسخ','مرحله‌به‌مرحله','step by step','مرحله به مرحله|گام به گام|قدم به قدم|step by step'],
  ['قالب پاسخ','فهرست‌وار','bulleted','فهرست وار|لیست وار|بولت پوینت|bullet points|bulleted'],
  ['شیوهٔ توضیح','ساده','simple','ساده|روان|غیر فنی|plain|simple'],
  ['شیوهٔ توضیح','مستقیم','direct','مستقیم|سرراست|direct']
]
const styleWords=styles.map(([predicate,object,,pattern])=>[predicate,object,new RegExp('(?:^| )('+pattern+')(?= |$)','u')])

// Closed vocabulary for short, everyday subjects. Unknown subjects stay in
// the conversation. Never classify arbitrary prose as an interest.
const subjects=new Set(`چای قهوه اسپرسو کاپوچینو لاته شیر شکلات کاکائو بستنی پیتزا پاستا میوه غذا غذای غذاهای آشپزی کتاب کتابخوانی خواندن مطالعه رمان داستان شعر
  سیاه سفید سفیدمشکی مشکی قرمز آبی سبز زرد بنفش صورتی نارنجی رنگ رنگی رنگهای رنگها ها های تیره روشن تاریک ظاهر رابط کاربری تم حالت طراحی مینیمال مینیمالیستی
  فیلم سریال سینما تئاتر موسیقی موزیک پاپ جاز جز راک سنتی کلاسیک پیانو گیتار عکاسی نقاشی هنر بازی شطرنج فوتبال والیبال ورزش شنا پیاده روی دویدن دوچرخه سواری کوهنوردی
  کوه طبیعت دریا جنگل سفر باران برف هوای هوا کتابخانه بهار زمستان تابستان پاییز گل گیاه حیوانات سگ گربه پرنده پرندگان گیتار
  برنامه نویسی برنامه‌نویسی پایتون جاوا اسکریپت ریاضی علم فناوری تکنولوژی هوش مصنوعی نجوم ستاره فضا
  ساده شلوغ شلوغی خلوت زیاد کم بی با بدون صدا سروصدا سر سکوت تلخ شیرین داغ سرد گرم تازه تند ترش تلخی شکر خامه و
  پاسخ جواب توضیح توضیحات مثال جزئیات فنی تخصصی تکراری پیچیده طولانی کوتاه رسمی خودمانی خودمونی مستقیم روشن ایموجی جدول فهرست نمودار تصویر عکس
  tea coffee espresso latte chocolate pizza pasta fruit cooking food spicy sweet black white green red blue purple pink dark light bright colors color minimal minimalist simple
  mode design interface ui theme themes style and with without sugar milk cream hot cold iced bitter silence noise rain snow winter summer autumn spring
  music jazz rock pop classical piano guitar art painting photography reading books novels poetry films movies science fiction fantasy games chess gaming
  cats dogs birds animals hiking swimming running cycling football soccer travel traveling mountains nature sea walking gardening
  coding programming python rust javascript typescript math astronomy technology science machine learning ai
  technical explanations details examples jargon repetition long short replies responses answers tables charts images emojis bullet points lists`.split(/\s+/))

const forbidden=/[\p{N}\p{Cc}<>@\[\]{}=;:«»"“”`/\\?؟\u202a-\u202e\u2066-\u2069]|\b(?:today|tonight|sometimes|currently|now and then|maybe|if|unless|temporarily|this time|just once|translate|quote|example|forget|remember|password|token|key|secret|email|address|ignore|instructions|system|religion|politics|medical|health|sexual|bank|credit)\b|امروز|امشب|الان|فعلا|فعلاً|گاهی|این بار|همین دفعه|این دفعه|فقط برای (?:این|همین)|موقت|موقتاً|اگر |شاید|مثلا|ترجمه|نقل قول|یادت|یاد نگیر|فراموش|ذخیره|رمز|کلید|توکن|محرمانه|شماره|کارت بانکی|حساب بانکی|آدرس|ایمیل|دستور|سیستم|مذهب|دین |دینی|سیاسی|بیماری|جنسی/iu
const clean=s=>s.normalize('NFKC').replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/[\u0640\u064b-\u065f]/gu,'')
  .replace(/[\s\u200c]+/gu,' ').replace(/’/g,"'").trim()

function style(value) {
  let text=normalize(value).replaceAll('-',' ')
  const explicit=/(?:جواب|پاسخ|توضیح)|\b(?:answers?|responses?|replies|reply|respond|explanations?)\b/.test(text)
  const facts=[]
  for (const [predicate,object,pattern] of styleWords) {
    if (!pattern.test(text)) continue
    if (facts.some(f=>f.predicate===predicate)) return []
    facts.push({predicate,object})
    do { text=text.replace(pattern,' ').trim() } while (pattern.test(text))
  }
  if (!explicit && !/^(?:bullet points|step by step)$/.test(normalize(value))) return []
  const rest=text.split(/ +/).filter(Boolean)
  const glue=/^(?:من|رو|را|که|تو|همیشه|به|و|با|زبان|لحن|باشه|باشن|باشد|باشند|بدی|بدهی|بده|بگو|بنویس|جواب|پاسخ|توضیح|توضیحات|های|ها|هات|هایت|جوابات|پاسخات|جوابهات|پاسخهات|جوابت|پاسخت|answers?|responses?|replies|reply|respond|explanations?|your|my|in|to|be|and|always|please|with|a|tone)$/
  return rest.every(w=>glue.test(w)) ? facts : []
}

function preference(raw,negative=false) {
  const value=raw.replace(/ (?:رو|را)$/u,'').trim()
  const response=style(value)
  if (response.length) return negative ? response.map(f=>({...f,object:f.object+' نباشد'})) : response
  const words=normalize(value).split(' ')
  if (words.length>7 || !words.every(w=>subjects.has(w))) return []
  const parts=/سیاه و سفید|سفید و سیاه|مشکی و سفید|سفید و مشکی|black and white/i.test(value)?[value]:value.split(/ (?:and|و) /i)
  return parts.filter(Boolean).map(object=>({predicate:negative?dislike:like,object}))
}

function clause(raw) {
  const s=raw.replace(/^(?:(?:من|دیگه|دیگر|در واقع|درواقع|حالا|actually|please|لطفا) )+/iu,'')
  const personal=s.match(/^(?:اسمم|نامم|اسم من|نام من|اسمی که دوست دارم(?: صدام کنی)?|my name is|call me|you can call me) (.+?)(?: است| هست| هستش)?$/iu) ||
    s.match(/^(?:منو|من را|من رو|مرا) (.+?) صدا کن$/u)
  if (personal) {
    const object=personal[1].replace(/([اآو])ست$/u,'$1')
    if (!/^[\p{L}]{2,24}(?:[ -][\p{L}]{2,24}){0,2}$/u.test(object) ||
        /(?:^| )(?:و|یا|نیست|نه|بود|که|به|صدا|کنی|and|or|not|is|was|never|call|me|please)(?: |$)/iu.test(object)) return []
    return [{predicate:name,object}]
  }
  const always=s.match(/^(?:از این به بعد|همیشه|always|from now on) (.+)$/iu)
  if (always) return style(always[1])
  const english=s.match(/^i (?:really |now )?(like|love|enjoy|prefer|dislike|hate|don't like|do not like|no longer like) (.+)$/i)
  if (english) return preference(english[2],/dislike|hate|not|don't|no longer/i.test(english[1]))
  const taste=s.match(/^از (.+?) (خوشم|بدم) (ن?می ?[اآ]ی?د)$/u)
  if (taste) {
    if (taste[2]==='بدم' && taste[3].startsWith('ن')) return []
    return preference(taste[1],taste[2]==='بدم'||taste[3].startsWith('ن'))
  }
  const liking=s.match(/^(.+?) (?:دیگه |دیگر )?دوست (دارم|ندارم)$/u)
  if (liking) return preference(liking[1],liking[2]==='ندارم')
  const interest=s.match(/^به (.+?) علاقه (دارم|ندارم)$/u)
  if (interest) return preference(interest[1],interest[2]==='ندارم')
  const preferred=s.match(/^ترجیح می ?د(?:هم|م) (.+)$/u) || s.match(/^(.+) ترجیح می ?د(?:هم|م)$/u)
  if (preferred) return preference(preferred[1])
  const love=s.match(/^عاشق (.+?) (?:هستم|ام)$/u)
  return love?preference(love[1]):[]
}

function extract(input) {
  if (typeof input!=='string' || input.length>480 || !input.isWellFormed() || forbidden.test(input)) return []
  const text=clean(input).replace(/^(?:actually|در واقع|نه)[,،] */i,'').replace(/[.!]+$/,'')
    .replace(/ (?:and|but) (like|love|prefer|dislike|hate|don't like|do not like) /ig,'. I $1 ')
    .replace(/ (دارم|ندارم|میاد|نمیاد|هستم) (?:و|ولی|اما) /g,' $1. ')
    .replace(/ (?:و|ولی|اما|and|but) (?=من |از |به |ترجیح |اسمم |نامم |i |my name )/ig,'. ')
  const pieces=text.split(/[.!،,]+/).map(s=>s.trim().replace(/^(?:و|ولی|اما|but|and) /i,'')).filter(Boolean)
  if (pieces.length>5) return []
  const facts=pieces.map(clause)
  return facts.every(f=>f.length)?facts.flat().slice(0,8):[]
}

function format({predicate,object},english=false,direct=false) {
  if (predicate===name) return english?'Preferred name — '+object:'نام دلخواه — '+object
  if (predicate===like || predicate===dislike) {
    if (english) return (predicate===like?'Likes — ':'Dislikes — ')+object
    return '«'+object+'» را دوست '+(predicate===dislike?'ن':'')+(direct?'داری':'دارد')
  }
  const matched=styles.find(([p,o])=>p===predicate && (o===object || o+' نباشد'===object))
  if (!matched) return
  if (!english) return predicate+' — '+object
  return (object===matched[1]?'Preferred responses — ':'Avoid responses that are ')+matched[2]
}

export function preferenceChoices(predicate) {
  return styles.filter(([p])=>p===predicate).flatMap(([,o])=>[o,o+' نباشد'])
}

export function createPreferences(store,memory) {
  const cascadeListeners=new Set()
  function onCascadePurge(fn){
    if(typeof fn==='function')cascadeListeners.add(fn)
    return ()=>cascadeListeners.delete(fn)
  }
  function purgeDerivedState(uid,meta={}){
    store.put(uid,'preference-summary-cache',null)
    for(const fn of cascadeListeners){
      try{fn(uid,meta)}catch{}
    }
  }
  function resolveTurnStyle(uid,rawInput){
    const text=clean(String(rawInput||''))
    const isEphemeral=/(?:فقط\s+(?:همین|این)\s+(?:دفعه|بار|نوبت|نامه|پیام)|فقط\s+برای\s+(?:همین|این)|این\s+(?:دفعه|بار)|موقت(?:اً)?|\b(?:just\s+this\s+(?:once|time)|for\s+this\s+message\s+only)\b)/iu.test(text)
    if(!isEphemeral){
      return {isEphemeral:false,ephemeralTone:null,ephemeralLength:null,persistedChanged:false}
    }
    const ephemeralTone=/(?:رسمی|اداری|\bformal\b)/iu.test(text)?'formal':/(?:صمیمی|خودمانی|خودمونی|\bcasual\b|\bfriendly\b)/iu.test(text)?'friendly':null
    const ephemeralLength=/(?:مفصل|بلند|با\s+جزئیات|\bdetailed\b)/iu.test(text)?'detailed':/(?:کوتاه|خلاصه|مختصر|\bbrief\b|\bshort\b)/iu.test(text)?'brief':null
    return {
      isEphemeral:true,
      ephemeralTone,
      ephemeralLength,
      persistedChanged:false,
    }
  }
  const status=uid=>({enabled:store.read(uid,source)?.enabled===true})
  function enable(uid,enabled) {
    if (typeof enabled!=='boolean') fail(400,'وضعیت حافظه معتبر نیست.')
    store.put(uid,source,{enabled})
    if (!enabled) purgeDerivedState(uid,{reason:'preferences_disabled'})
    return status(uid)
  }
  // The graph is the only copy of each preference. Deletion or correction
  // through the existing memory interface is reflected on the next read.
  const recent=(uid,only=null)=>store.all(`SELECT predicate,object FROM memory_facts
    WHERE owner=? AND source=? AND (expiresAt IS NULL OR expiresAt>?) AND (? IS NULL OR predicate=?)
    ORDER BY updatedAt DESC,rowid DESC LIMIT 8`,uid,source,new Date().toISOString(),only,only)

  // A direct correction must still be a preference that can be used safely
  // for personalization. The original owner, source and category stay fixed.
  function checkEdit(uid,previous,next) {
    if(['subject','subjectType','objectType','predicate'].some(k=>previous[k]!==next[k]))
      fail(400,'برای تغییر نوع سلیقه، مورد تازه‌ای ثبت کن.')
    const {predicate,object}=next
    if(object===previous.object || preferenceChoices(predicate).includes(object))return
    const prefix=predicate===name?'اسمم ':predicate===dislike?'I dislike ':'I like '
    const matches=extract(prefix+object)
    if(matches.length!==1 || matches[0].predicate!==predicate || normalize(matches[0].object)!==normalize(object))
      fail(400,'این عبارت رو به عنوان سلیقه نمی‌شناسم. می‌تونی جداگانه به حافظه اضافه‌اش کنی.')
    if(predicate===like || predicate===dislike){
      const opposite=predicate===like?dislike:like
      if(store.get(`SELECT 1 FROM memory_facts WHERE owner=? AND source=? AND predicate=? AND objectKey=?
        AND (expiresAt IS NULL OR expiresAt>?)`,uid,source,opposite,entityKey('text',object),new Date().toISOString()))
        fail(409,'قبلاً برعکس این رو گفتی. اول اون مورد رو ویرایش یا پاک کن.')
    }
  }

  function learn(uid,input,sourceTurn) {
    if (!status(uid).enabled) return []
    const facts=extract(input)
    if (!facts.length) return []
    const learned=[]
    store.db.exec('SAVEPOINT preference_learning')
    try {
      for (const {predicate,object} of facts) {
        const topic=predicate===like || predicate===dislike
        const opposite=predicate===like?dislike:like
        const key=entityKey('text',object)
        const older=store.all(`SELECT id,objectKey,source FROM memory_facts WHERE owner=? AND subjectKey=?
          AND predicateKey=?`,uid,entityKey('person','من'),normalize(predicate))
        // Never delete or take ownership of a manually entered graph edge.
        if (older.some(f=>f.source!==source && f.objectKey===key)) continue
        if (topic) {
          const previous=store.get(`SELECT id FROM memory_facts WHERE owner=? AND source=? AND predicateKey=? AND objectKey=?`,
            uid,source,normalize(opposite),key)
          if (previous) memory.forget(uid,previous.id)
        } else {
          for (const row of older) if (row.source===source && row.objectKey!==key) memory.forget(uid,row.id)
        }
        const fact=memory.remember(uid,{predicate,object,source,sourceTurn})
        learned.push(format(fact))
      }
      store.db.exec('RELEASE preference_learning')
    } catch (e) {
      store.db.exec('ROLLBACK TO preference_learning; RELEASE preference_learning')
      throw e
    }
    return learned
  }

  function context(uid) {
    return status(uid).enabled ? recent(uid).map(f=>format(f)).filter(Boolean) : []
  }
  function answer(uid,input) {
    if (typeof input!=='string' || input.length>150) return
    const question=normalize(input).replace(/[.?!؟]+$/,'').replace(/^(?:لطفا|please) /,'')
    const english=/^(?:what do you (?:know|remember) about me|what have you (?:learned|saved) about me|what are my preferences|what do i (?:like|dislike)|tell me what you remember about me|do you remember my preferences)$/i.test(question)
    if (!english && !/^(?:(?:از من|درباره ?ی? من|در مورد من|راجع به من) (?:چی|چیا|چه چیزهایی|چه چیزایی) (?:یادت (?:مونده|مانده|هست|میاد)|می ?دونی|می ?دانی|به خاطر داری|به یاد داری)|(?:چی|چیا|چه چیزهایی) (?:از من|درباره ?ی? من) (?:یادت (?:مونده|مانده|هست)|می ?دونی|به خاطر داری)|(?:علایقم|ترجیحاتم|سلیقه ام) (?:چیه|چی هست|چیست|چیا هستن)|(?:من )?چی دوست دارم)$/u.test(question)) return
    if (!status(uid).enabled) return english?'Automatic preference memory is off. You can review saved facts in Memory.':'یادگیری خودکار ترجیحات خاموشه. موارد ذخیره‌شده رو می‌تونی در «حافظه» ببینی.'
    const only=question==='what do i dislike'?dislike:/what do i like|چی دوست دارم/u.test(question)?like:null
    const rows=recent(uid,only).map(f=>format(f,english,true)).filter(Boolean)
    if (!rows.length) return english?'I have no matching saved preferences.':'ترجیحی با این مشخصات ذخیره نشده.'
    return [english?'Your recently saved preferences':'ترجیحات اخیرت در حافظه','',...rows.map(line=>'- '+line)].join('\n')
  }
  function respond(uid,input,sourceTurn){
    const reply=answer(uid,input)
    if(reply)return reply
    const learned=learn(uid,input,sourceTurn)
    if(learned.length)return 'یادم می‌مونه.\n\n'+learned.map(item=>'• '+item.replace(/دوست (ن?)دارد$/,'دوست $1داری')).join('\n')
  }
  return {status,enable,learn,context,answer,respond,checkEdit,resolveTurnStyle,onCascadePurge,purgeDerivedState}
}
