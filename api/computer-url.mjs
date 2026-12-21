import {browserURL} from './public-page.mjs'
import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

const reject=()=>fail(400,'پیام و نشانی سایت رو بدون رمز، کد ورود یا کلید بفرست. برای ورود از «ورود خصوصی» استفاده کن.')

// Inspect decoded copies only. Never navigate to a decoded URL: %2F, %23 and
// %26 can be data, and changing them to delimiters can change the destination.
function decode(value,strict){
  if(typeof value!=='string'||!value.isWellFormed())reject()
  if(strict&&/%(?![\da-f]{2})/i.test(value))reject()
  for(let depth=0;/%[\da-f]{2}/i.test(value);depth++){
    if(depth>=5)reject()
    value=value.replace(/(?:%[\da-f]{2})+/gi,part=>{
      try{return decodeURIComponent(part)}catch{reject()}
    })
  }
  if(strict&&/[\p{Cc}\\\u202a-\u202e\u2066-\u2069]/u.test(value))reject()
  return value.normalize('NFKC').replace(/[يى]/g,'ی').replace(/ك/g,'ک')
    .replace(/[\u064b-\u065f\u200b\u200d-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,'')
    .replace(/[\s+\u200c]+/gu,' ')
}

const compact=label=>label.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const privateField=/(?:token|secret|signature|credentials?|password|passcode|passwd|passphrase|apikey|accesskey|privatekey|authkey|authcode|sessionid|sessionkey|otp|verificationcode|رمزعبور|گذرواژه|توکن|کدورود|کدتأیید|کدتایید)$/u
const shortField=/^(?:auth|authorization|pass|pwd|key|code|pin|jwt|bearer|sig|session|sid|jsessionid|cookie|samlresponse|رمز)$/
const privatePath=/^(?:(?:access|refresh|reset|auth|id|api|session)?token|api(?:key|secret)|credentials?|password|passwd|passcode|secret|signature|session(?:id)?|bearer|magiclink|resetpassword|passwordreset|loginlink|jwt|otp|رمزعبور|توکن)$/

const englishSecret=/\b(?:password|passwd|passcode|passphrase|otp|pin|secret|(?:api|private|access)[ _-]?key|(?:access[ _-]?)?token|(?:verification|login|one[ -]time) code)\b(?:\s+for\s+[^:;=]{1,60}?)?\s*(?:[:=]|is\b|['’]s\b|["'“«])\s*\S/iu
const persianSecret=/(?:رمز(?: ?عبور| ?ورود)?|گذر ?واژه|کلمه ?ی? ?عبور|پس ?و?ورد|توکن|کد (?:تأیید|تایید|تائید|ورود|امنیتی|یک ?بار ?مصرف)|کلید (?:دسترسی|خصوصی|سرویس|API))(?:(?: ?(?:م|ام|من|حسابم))? *(?:[:=]|اینه|این است|["'“«]) *| ?(?:م|ام|من|حسابم) | (?=[a-z\d۰-۹٠-٩]))\S/iu

function inspect(value,strict){
  const text=decode(value,strict)
  if(isSecret(value)||isSecret(text)||/\b(?:Bearer\s+\S+|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|https?:\/\/[^\s/?#]+@/iu.test(text))reject()

  // Hash routers, matrix parameters, nested redirect URLs and encoded keys
  // can all carry credentials outside the first URLSearchParams collection.
  for(const [,label] of text.matchAll(/(?:^|[?&#;!/:=,{])([^?&#;!/:=,{}]{1,120})(?=[:=])/gu)){
    const key=compact(label)
    if(privateField.test(key)||shortField.test(key))reject()
  }
  for(const [,segment] of text.matchAll(/[/#]([^/?#&;]{1,60})(?=\/[^/?#\s])/gu)){
    if(privatePath.test(compact(segment)))reject()
  }

  if(englishSecret.test(text)||persianSecret.test(text))reject()
}

export function guardComputerText(value){
  inspect(value,false)
}

// Exact, single-action commands bypass the model. Never infer a credential,
// a destination from a URL fragment or consent to read an authenticated page.
export function loginShortcut(input){
  if(input.length>140)return
  const phrase=input.normalize('NFKC').toLowerCase().replace(/[\s‌]+/g,' ').replace(/ي/g,'ی').replace(/ك/g,'ک')
    .replace(/^(?:لطفا[ً]?|please)[،,]? /,'').replace(/[.!]$/,'').trim()
    .replace(/واتس ?ا[پب](?: عادی| وب)?|whats ?app(?: web)?/g,'whatsapp')
    .replace(/لینکد ?این|لینکد ?ین|linked in/g,'linkedin')
  if(!/^(?:(?:صفحه(?:ٔ)? ورود (?:به )?)?(?:whatsapp|linkedin)(?: رو| را)?(?: برام)? (?:باز کن|بیار|لاگین کن)|(?:برو (?:تو|به)|وارد) (?:whatsapp|linkedin)(?: شو| بشو)?|(?:open|log in to|sign in to) (?:whatsapp|linkedin))$/u.test(phrase))return
  return phrase.includes('whatsapp')
    ?{url:'https://web.whatsapp.com/',title:'واتساپ وب',hint:'اگر کد QR می‌بینی، از «دستگاه‌های متصل» در واتساپ گوشی اسکنش کن.'}
    :{url:'https://www.linkedin.com/login',title:'لینکدین',hint:'«کنترل دستی» رو بزن، روی کادر موردنظر کلیک کن و از «ورود خصوصی» استفاده کن.'}
}

export function computerURL(raw){
  // Reuse the public HTTPS authority and path checks. browserURL drops the
  // fragment for the reader, while Firefox needs it for anchors and SPA routes.
  const base=browserURL(raw)
  inspect(raw,true)
  const url=base+new URL(raw).hash
  if(url.length>2048)reject()
  return url
}
