import React, {useEffect, useRef, useState} from 'react'
import {BellRing, Moon, Sunrise} from 'lucide-react'

const clamp = n => Math.min(1, Math.max(0, n))

// The chat shell owns the viewport. Listen to the landing's scroll container,
// without trapping wheel/touch gestures or changing its scroll position.
function usePassage(ref,paint) {
  const update=useRef(paint)
  update.current=paint
  useEffect(()=>{
    const target=ref.current
    const root=target.closest('.hm-page')
    const preference=matchMedia('(prefers-reduced-motion: reduce)')
    let frame=0
    function draw(){
      frame=0
      const {top,height}=target.getBoundingClientRect()
      update.current(top, height, root.clientHeight, preference.matches)
    }
    function schedule(){
      if(!frame)frame=requestAnimationFrame(draw)
    }
    function motion(){
      if(preference.matches)root.removeEventListener('scroll',schedule)
      else root.addEventListener('scroll',schedule,{passive:true})
      schedule()
    }
    const observer=new ResizeObserver(schedule)
    observer.observe(root)
    observer.observe(target)
    preference.addEventListener('change',motion)
    motion()
    return ()=>{
      root.removeEventListener('scroll',schedule)
      preference.removeEventListener('change',motion)
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  },[ref])
}

export function useVista(ref) {
  const last=useRef(-1)
  usePassage(ref,(top,height,viewport,reduced)=>{
    const offset=reduced?0:Math.round(clamp(-top/height)*Math.min(height,viewport)*.15)
    if(offset===last.current)return
    last.current=offset
    ref.current.style.setProperty('--vista-offset',offset+'px')
  })
}

const flights = {
  wide:{
    box:'0 0 1200 270',
    d:'M902 102 C873 72 808 72 795 109 C781 147 850 138 825 91 C799 42 699 30 596 36 S438 50 404 107 C379 156 454 147 431 101 C410 62 353 49 297 64',
  },
  slim:{
    box:'0 0 100 760',
    d:'M75 20 C3 23 38 88 34 119 C31 156 8 138 17 120 C36 94 18 204 21 268 S43 353 22 397 C-4 452 40 458 35 426 C31 398 6 438 17 490 C39 580 6 629 22 683 Q35 746 84 737',
  }
}

function Flight({layout,progress}) {
  const {box,d}=flights[layout]
  return <svg ref={progress} className={'hm-trail hm-trail-'+layout} viewBox={box} preserveAspectRatio="none" aria-hidden="true">
    <path d={d} stroke="#b18662" fill="none" strokeWidth="1.5" strokeDasharray="3 7" strokeLinecap="round" opacity=".36"/>
    <mask id={'hm-trace-'+layout} maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%">
      <path d={d} pathLength="1" strokeDasharray="1" stroke="white" strokeWidth="10" fill="none"/>
    </mask>
    <path d={d} mask={'url(#hm-trace-'+layout+')'} stroke="#df571d" fill="none" strokeWidth="1.8" strokeDasharray="3 7" strokeLinecap="round"/>
    <g className="hm-plane">
      <g transform={layout==='slim'?'scale(.7)':'scale(1)'}>
        <path d="M25 0 -18 -14 -11 0 -18 13Z" fill="#ef5b21" stroke="#ad3811" strokeWidth=".95" strokeLinejoin="round"/>
        <path d="M24.5 0 -13 -3 -12 0 -8 9 -5 3Z" fill="#ffd7a4" stroke="#b44817" strokeWidth=".9" strokeLinejoin="round"/>
        <path d="M-8 9 -5 3 25 0Z" fill="#af401d"/>
      </g>
    </g>
  </svg>
}

export function StoryFlight({section}) {
  const wide=useRef(null)
  const slim=useRef(null)
  const cache=useRef({})
  usePassage(section,(top,height,vh,reduced)=>{
    const mobile=matchMedia('(max-width:760px)').matches
    const svg=mobile?slim.current:wide.current
    const start=vh*.75
    const end=mobile?Math.min(0,vh*.52-height+195):Math.min(vh*.08,vh*.72-height+100)
    const p=reduced?1:clamp((start-top)/(start-end))
    if(cache.current.svg!==svg){
      const path=svg.querySelector('mask path')
      cache.current={svg,path,length:path.getTotalLength(),plane:svg.querySelector('.hm-plane')}
    }
    const state=cache.current
    if(p===state.progress)return
    state.progress=p
    const {path,length,plane}=state
    const at=p*length
    const point=path.getPointAtLength(at)
    const a=path.getPointAtLength(Math.max(0,at-2))
    const b=path.getPointAtLength(Math.min(length,at+2))
    const angle=Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI
    plane.setAttribute('transform','translate('+point.x+' '+point.y+') rotate('+angle+')')
    path.setAttribute('stroke-dashoffset',1-p)
    section.current.style.setProperty('--journey',p.toFixed(3))
  })
  return <><Flight layout="wide" progress={wide}/><Flight layout="slim" progress={slim}/></>
}

const shifts=[
  {time:'۲۲:۳۰',icon:Moon,label:'شب',title:'یه پیام قبل از خواب',
    copy:'«صفحهٔ پذیرش دانشگاه رو هر شش ساعت چک کن. وقتی ثبت‌نام باز شد، توی تلگرام بهم خبر بده.»'},
  {time:'۰۴:۳۰',icon:BellRing,label:'سحر',title:'یه تغییر توی سایت دانشگاه',
    copy:'همراه صفحه رو دوباره باز می‌کنه. این بار به‌جای «به‌زودی»، لینک فرم ثبت‌نام رو می‌بینه و برات می‌فرسته.'},
  {time:'۰۷:۳۰',icon:Sunrise,label:'صبح',title:'لینک ثبت‌نام روی گوشیته',
    copy:'صبح که بیدار می‌شی، پیام همراه توی تلگرام منتظرته. مستقیم می‌ری سراغ فرم، بدون اینکه مدام سایت رو چک کنی.'},
]
function Camp() {
  return <div className="hm-camp" aria-hidden="true">
    <img width="1962" height="801" alt="" loading="lazy" decoding="async" src="/hamrah-night.webp"/>
    <svg viewBox="0 0 1962 801" fill="none">
      <defs>
        <radialGradient id="hm-lamp"><stop stopColor="#ffdc90" stopOpacity=".84"/><stop offset=".24" stopColor="#ff923e" stopOpacity=".55"/><stop offset="1" stopColor="#ff6d13" stopOpacity="0"/></radialGradient>
        <linearGradient id="hm-tail"><stop stopColor="#fff5c8"/><stop offset="1" stopColor="#ffd392" stopOpacity="0"/></linearGradient>
      </defs>
      <circle className="hm-lamplight" cx="1776" cy="549" r="127" fill="url(#hm-lamp)"/>
      <circle className="hm-signal" cx="1546" cy="143" r="7"/>
      <g className="hm-starlight">
        {[[955,94],[1236,77],[1446,155],[1109,283],[998,317],[1335,198],[1038,48],[695,70]].map(([x,y],i)=>
          <path key={x} transform={'translate('+x+' '+y+') scale('+(i%3*.28+.64)+')'} style={{animationDelay:-i*.71+'s'}} fill="#fff3cd" d="M0-10Q1-1 7 0Q1 1 0 10Q-1 1-7 0Q-1-1 0-10"/>)}
      </g>
      <g className="hm-comet"><path d="M0 0l152-70" stroke="url(#hm-tail)" strokeWidth="2"/><circle fill="#fff5cf" r="2.6"/></g>
    </svg>
  </div>
}

export function Night() {
  const section=useRef(null)
  const copy=useRef(null)
  const [chapter,select]=useState(0)
  const manual=useRef(location.hash==='#night')
  const last=useRef(null)
  usePassage(section,(top,height,vh,reduced)=>{
    if(reduced)return
    if(top>=vh||top+height<=0)manual.current=false
    // A short viewport must get a chance to show the first message in full.
    const bottom=copy.current.getBoundingClientRect().bottom-top
    const firstChange=Math.min(vh*.36,vh-bottom-44)
    const next=top>firstChange?0:top>firstChange-vh*.23?1:2
    if(!manual.current&&next!==last.current){
      last.current=next
      select(next)
    }
  })
  function jump(index){
    manual.current=true
    last.current=null
    select(index)
  }
  const item=shifts[chapter]
  return <section id="night" ref={section} className="hm-night" data-stage={chapter} aria-labelledby="hm-night-title">
    <div className="hm-sky"><Camp/></div>
    <div className="hm-bound">
      <div className="hm-shift">
        <h2 id="hm-night-title">تو بخواب، <em>همراه بیداره.</em></h2>
        <div className="hm-hours" role="group" aria-label="نمونهٔ پیگیری ثبت‌نام در طول شب">
          {shifts.map(({time,label,icon:Icon},i)=><button type="button" key={time}
            aria-label={time+' '+label} aria-controls="hm-night-message" aria-pressed={i===chapter}
            data-night-step={i} onClick={()=>jump(i)}>
              <span><Icon size={20} strokeWidth={1.7}/></span><bdi dir="ltr">{time}</bdi>
          </button>)}
        </div>
        <div ref={copy} className="hm-night-copy" id="hm-night-message" aria-live="polite" aria-atomic="true">
          <div key={item.time}>
            <h3>{item.title}</h3>
            <p>{item.copy}</p>
          </div>
        </div>
      </div>
    </div>
  </section>
}
