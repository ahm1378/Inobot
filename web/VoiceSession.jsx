import React,{useLayoutEffect,useRef,useState} from 'react'
import {Mic,Volume2,Square,X,Clock3} from 'lucide-react'
import './voice.css'

const Recognition=globalThis.SpeechRecognition||globalThis.webkitSpeechRecognition
export const voiceAvailable=!!(Recognition&&globalThis.speechSynthesis&&globalThis.SpeechSynthesisUtterance)

// A local guard for common secrets, never a guarantee about arbitrary speech.
// Allows explicit multi-digit currency amounts (تومان/ریال) while blocking OTPs, passwords, card numbers, and tokens (`DEV-E02`).
export function sensitiveSpeech(text){
  if(typeof text!=='string')return true
  const normal=text.normalize('NFKC').replace(/ي/g,'ی').replace(/ك/g,'ک')
    .replace(/[\u064b-\u065f]/g,'').replace(/[\u200c\s]+/g,' ')
  if(/رمز|گذر ?واژه|پس ?ورد|توکن|کلمه ?ی? عبور|کد (?:تأیید|تایید|امنیت|ورود|یک ?بار|فعال ?سازی)|کلید (?:خصوصی|دسترسی|سرویس|ای پی آی)|شماره کارت|\b(?:password|passphrase|passcode|secret|otp|pin|bearer|token|private key|api[ _-]?key|verification code|one.time code)\b/i.test(normal))
    return true
  if(/\b(?:sk-|gh[pousr]_|AIza)[\w-]{10,}|[\w-]{28,}|\S+@\S+\.\S+/u.test(normal.trim()))
    return true
  // Block Iranian mobile numbers (09xxxxxxxxx), 16-digit cards, and 24-digit Iranian Sheba IBANs (IR...)
  if(/(?:^|\s)(?:\+98|0098|0)?9\p{Nd}{9}(?:\s|$)|(?:\p{Nd}[ .-]?){16,}|\bIR[ -]?(?:\p{Nd}[ -]?){24}\b/iu.test(normal))
    return true
  // Strip explicit monetary amounts (digits + optional هزار/میلیون/میلیارد + تومان/تومن/ریال/دلار/یورو/درهم) before checking for bare 4+ digit OTPs
  const withoutExplicitMoney=normal.replace(
    /(?:\p{Nd}[ ,٬/.-]?){1,12}\s*(?:هزار|میلیون|ملیون|میلیارد)?\s*(?:تومان|تومن|ریال|دلار|یورو|درهم)(?=\s|$|[،.؟!])/gu,
    ' '
  ).trim()
  return /^(?:\p{Nd}[ .-]?){4}$|(?:\p{Nd}[ .-]?){5,}/u.test(withoutExplicitMoney)
}

export function spokenReply(turn,id){
  if(!id||turn?.id!==id||turn.status!=='done'||turn.approval||!turn.output||turn?.dailyCase?.suppressVoiceReadout||sensitiveSpeech(turn.output))return ''
  return turn.output.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g,' ')
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g,'$1').replace(/https?:\/\/\S+/gi,' ')
    .replace(/[*#_~>|]/g,' ').replace(/\s+/g,' ').trim()
}

const permission='میکروفون در دسترس نیست. اجازهٔ دسترسی رو در مرورگر بررسی کن.'
const playback='پخش پاسخ ممکن نشد. متن پاسخ رو در چت بخون.'
const changed='گفت‌وگو تغییر کرد. مکالمهٔ صوتی متوقف شد.'
const phases={ready:'مکالمهٔ صوتی',listening:'گوش می‌دم…',sending:'در حال ارسال پیام…',waiting:'منتظر پاسخ…',speaking:'در حال خواندن پاسخ…'}

function silence(s){
  clearTimeout(s.timer)
  if(s.mic){
    const mic=s.mic
    s.mic=null
    mic.onresult=mic.onerror=mic.onend=null
    try{mic.abort()}catch{}
  }
  if(s.voice){
    s.voice.onend=s.voice.onerror=null
    s.voice=null
    try{speechSynthesis.cancel()}catch{}
  }
}

export function VoiceSession({bot,last,working,submit,close,notify,amountChoices,onConfirmAmount}){
  const session=useRef(null),latest=useRef({close,notify})
  const [phase,setPhase]=useState('ready')
  const [customAmount,setCustomAmount]=useState('')
  const [customUnit,setCustomUnit]=useState('toman')
  const started=phase!=='ready'
  function dispose(){
    const s=session.current
    session.current=null
    if(s)silence(s)
  }
  function finish(reason){
    dispose()
    setPhase('ready')
    latest.current.close()
    if(reason)latest.current.notify(reason)
  }
  function active(s){
    return session.current===s&&document.visibilityState==='visible'
  }
  function timeout(s,ms,message){
    clearTimeout(s.timer)
    s.timer=setTimeout(()=>{if(active(s))finish(message)},ms)
  }
  useLayoutEffect(()=>{
    const leave=()=>finish()
    const hide=()=>{if(document.visibilityState!=='visible')leave()}
    const escape=e=>{if(e.key==='Escape'){e.stopPropagation();leave()}}
    document.addEventListener('visibilitychange',hide)
    document.addEventListener('keydown',escape,true)
    for(const type of ['pagehide','popstate','hashchange'])window.addEventListener(type,leave)
    return()=>{
      dispose()
      document.removeEventListener('visibilitychange',hide)
      document.removeEventListener('keydown',escape,true)
      for(const type of ['pagehide','popstate','hashchange'])window.removeEventListener(type,leave)
    }
  },[])

  function listen(s){
    if(!active(s))return
    const now=latest.current
    if(now.working||now.last?.approval||now.last?.id!==s.previous)return finish(changed)
    try{
      const mic=s.mic=new Recognition()
      mic.lang='fa-IR'
      mic.continuous=false
      mic.interimResults=false
      const listening=()=>active(s)&&s.mic===mic
      mic.onerror=e=>{
        if(!listening())return
        finish(['not-allowed','service-not-allowed','audio-capture'].includes(e.error)?permission:
          'تشخیص گفتار متوقف شد. می‌تونی دوباره شروع کنی یا بنویسی.')
      }
      mic.onend=()=>{if(listening())finish('صدایی نشنیدم. برای ادامه دوباره شروع کن.')}
      mic.onresult=async event=>{
        const result=event.results[event.resultIndex||0]
        if(!listening()||!result?.isFinal)return
        silence(s)
        const text=result[0]?.transcript?.trim()
        if(!text||text.length>2000)return finish('پیام صوتی رو کوتاه‌تر و واضح‌تر بگو.')
        if(sensitiveSpeech(text))return finish('پیام ممکنه اطلاعات خصوصی داشته باشه. به چت نفرستادمش.')
        const current=latest.current
        if(current.working||current.last?.approval||current.last?.id!==s.previous)return finish(changed)
        setPhase('sending')
        timeout(s,120000,'منتظر پاسخ نموندم. ادامهٔ کار رو در چت ببین.')
        try{
          const id=await current.submit(text)
          if(!active(s))return
          if(typeof id!=='string'||!id||id===s.previous)return finish(changed)
          s.turn=id
          setPhase('waiting')
        }catch{if(active(s))finish('ارسال پیام صوتی تأیید نشد. چت رو بررسی کن.')}
      }
      setPhase('listening')
      timeout(s,45000,'زمان شنیدن تموم شد. برای ادامه دوباره شروع کن.')
      mic.start()
    }catch{finish(permission)}
  }
  function start(){
    if(!voiceAvailable||session.current||working||last?.approval||document.visibilityState!=='visible')return
    const s=session.current={bot:bot.id,previous:last?.id}
    listen(s)
  }
  function resume(s){
    if(!s||!active(s)||!s.voice)return
    silence(s)
    s.previous=s.turn
    // Let the speaker go quiet before arming another single utterance.
    s.timer=setTimeout(()=>listen(s),250)
  }
  function speak(s,text){
    const lang=/[\u0600-\u06ff]/u.test(text)?'fa-IR':'en-US'
    try{
      const available=speechSynthesis.getVoices?.()||[]
      const voices=available.filter(v=>v.lang.toLowerCase().split(/[-_]/)[0]===lang.slice(0,2))
      const preferred=voices.find(v=>v.localService)||voices[0]
      if(available.length&&!preferred)return finish('مرورگر برای زبان این پاسخ صدایی نداره. متن رو در چت بخون.')
      const parts=text.match(/\S[\s\S]{0,155}(?=\s|$)|\S+/g)
      setPhase('speaking')
      function next(){
        if(!active(s))return
        try{
          const line=s.voice=new SpeechSynthesisUtterance(parts.shift())
          line.lang=lang
          if(preferred)line.voice=preferred
          line.onerror=()=>{if(active(s)&&s.voice===line)finish(playback)}
          line.onend=()=>{
            if(!active(s)||s.voice!==line)return
            if(parts.length)next()
            else resume(s)
          }
          timeout(s,45000,playback)
          speechSynthesis.speak(line)
        }catch{finish(playback)}
      }
      next()
    }catch{finish(playback)}
  }
  // History may refresh before submit resolves, or several polls later.
  useLayoutEffect(()=>{
    latest.current={last,working,submit,close,notify}
    const s=session.current
    if(!s)return
    if(bot.id!==s.bot)return finish(changed)
    if(last?.approval||last?.status==='waiting')return finish('مکالمه متوقف شد. درخواست تأیید رو در چت بررسی کن.')
    if(phase==='sending')return
    if(phase==='listening'){
      if(working||last?.id!==s.previous)finish(changed)
      return
    }
    if(phase==='waiting'&&last?.id===s.previous)return
    if(!s.turn||last?.id!==s.turn)return finish(changed)
    if(phase==='waiting'&&['running','remote'].includes(last.status))return
    if(last.status!=='done')return finish('مکالمه متوقف شد. وضعیت پیام رو در چت ببین.')
    if(phase==='waiting'&&!s.voice){
      const text=spokenReply(last,s.turn)
      if(!text)return finish('پاسخ برای پخش صوتی مناسب نیست. متنش رو در چت ببین.')
      speak(s,text)
    }
  })

  return <section className="voiceSession" aria-label="مکالمهٔ صوتی" data-phase={phase}>
    <div className="row">
      <span className="voiceMark" aria-hidden="true">{phase==='speaking'?<Volume2 size={17}/>:phase==='waiting'||phase==='sending'?<Clock3 size={17}/>:<Mic size={17}/>}</span>
      <strong className="fill" role="status">{phases[phase]} {!started&&<>با <bdi>{bot.name}</bdi></>}</strong>
      {!started&&voiceAvailable&&<button className="primary" aria-describedby="voiceNotice" disabled={working||!!last?.approval} onClick={start}>شروع مکالمه</button>}
      {phase==='speaking'&&<button onClick={()=>resume(session.current)} title="قطع پخش و شروع شنیدن">نوبت من</button>}
      {started?<button className="danger" onClick={()=>finish()}><Square size={13} fill="currentColor"/>پایان مکالمه</button>:
        <button className="icon" aria-label="بستن مکالمهٔ صوتی" onClick={()=>finish()}><X size={17}/></button>}
    </div>
    {Array.isArray(amountChoices)&&amountChoices.length>0&&<div className="stack" role="group" aria-label="تأیید محلی مبلغ گفتاری" style={{marginTop:8,gap:6}}>
      <small className="muted">مبلغ دقیق را انتخاب یا وارد کن (کد یا رمز وارد نکن):</small>
      <div className="row" style={{flexWrap:'wrap',gap:6}}>
        {amountChoices.map(val=><button key={val} type="button" className="ghost" onClick={()=>onConfirmAmount?.({amount:val,unit:'toman'})}>{Number(val).toLocaleString('fa-IR')} تومان</button>)}
      </div>
      <div className="row" style={{flexWrap:'wrap',gap:6}}>
        <input type="number" min="0" inputMode="numeric" aria-label="مبلغ دلخواه" placeholder="مبلغ عددی" value={customAmount} onChange={e=>setCustomAmount(e.target.value)} style={{maxWidth:130}}/>
        <select aria-label="واحد پول" value={customUnit} onChange={e=>setCustomUnit(e.target.value)}>
          <option value="toman">تومان</option>
          <option value="rial">ریال</option>
        </select>
        <button type="button" className="primary" disabled={!customAmount} onClick={()=>onConfirmAmount?.({amount:Number(customAmount),unit:customUnit})}>تأیید مبلغ</button>
      </div>
    </div>}
    {!started&&<p id="voiceNotice" className="muted">{!voiceAvailable?'مکالمهٔ صوتی در این مرورگر در دسترس نیست. می‌تونی پیام بنویسی.':
      'مرورگر ممکنه صدا و متن پاسخ رو برای پردازش به سرویس بیرونی بفرسته. بعد از شروع، حرف‌هات خودکار در چت ثبت می‌شن و بعد از هر پاسخ دوباره گوش می‌دم. رمز یا کد ورود نگو.'}</p>}
  </section>
}
