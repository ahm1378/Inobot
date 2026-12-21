import React,{useEffect,useRef,useState} from 'react'
import {Mic,Square} from 'lucide-react'
const Speech=window.SpeechRecognition||window.webkitSpeechRecognition
export function Dictate({fill,notify}){
  const current=useRef(null)
  const [active,toggle]=useState(false)
  useEffect(()=>()=>{if(current.current){current.current.onresult=null;current.current.abort()}},[])
  if(!Speech)return null
  function talk(){
    if(active){current.current?.stop();return}
    if(!sessionStorage.getItem('speechAccepted')){
      if(!window.confirm('برای تبدیل صدا به متن، مرورگر ممکنه صدا رو به سرویس تشخیص گفتارش بفرسته. ادامه می‌دی؟'))return
      sessionStorage.setItem('speechAccepted','yes')
    }
    const mic=current.current=new Speech()
    mic.lang='fa-IR'
    mic.onresult=e=>fill(e.results[0][0].transcript)
    mic.onend=()=>toggle(false)
    mic.onerror=()=>notify('صدات رو نشنیدم. دسترسی میکروفون و مرورگرت رو بررسی کن.')
    try{mic.start();toggle(true)}catch{notify('ورودی صوتی در این مرورگر در دسترس نیست.')}
  }
  return <button className="send" onClick={talk} title={active?'توقف ضبط':'تبدیل صدا به متن'}>{active?<Square size={15}/>:<Mic size={17}/>}</button>
}
export const speechAvailable=!!Speech
