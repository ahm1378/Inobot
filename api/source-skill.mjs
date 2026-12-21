import {NORMALIZED_MAX_BYTES,extractSchemaSummary,sensitiveText,utf8Bytes} from './skill-data.mjs'

const controls=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu

export function cleanSourceText(raw){
  if(typeof raw!=='string')return ''
  return raw
    .replace(/\uFEFF/g,'')
    .replace(controls,' ')
    .replace(/ي/g,'ی')
    .replace(/ك/g,'ک')
    .replace(/\r\n?/g,'\n')
    .trim()
}

function splitNonEmptyLines(clean){
  // Never silently truncate lines; total payload size is enforced by NORMALIZED_MAX_BYTES.
  const lines=clean.split('\n').map(l=>l.trim()).filter(Boolean)
  // Always keep at least one string element so shapeSignature(lines) is invariant
  // across all non-empty and sparse pages/messages.
  return lines.length?lines:['']
}

export const BROWSER_SAMPLE_PAYLOAD=Object.freeze({
  kind:'browser',
  pages:[{url:'https://example.org',title:'نمونه',text:'خط اول',lines:['خط اول']}]
})

export const MAIL_SAMPLE_PAYLOAD=Object.freeze({
  kind:'mail',
  messages:[{id:'m1',subject:'نمونه',from:'sender@example.org',date:'2026-12-19',text:'خط اول',lines:['خط اول']}]
})

export const BROWSER_SKILL_SCHEMA=Object.freeze(extractSchemaSummary(BROWSER_SAMPLE_PAYLOAD))
export const MAIL_SKILL_SCHEMA=Object.freeze(extractSchemaSummary(MAIL_SAMPLE_PAYLOAD))

export function schemaForSourceKind(kind){
  if(kind==='browser')return BROWSER_SKILL_SCHEMA
  if(kind==='mail')return MAIL_SKILL_SCHEMA
  return null
}

export function buildSourcePayload(kind,sources){
  if(kind!=='browser'&&kind!=='mail')throw new SyntaxError('نوع منبع مهارت معتبر نیست.')
  if(!Array.isArray(sources))throw new SyntaxError('منبع‌های خوانده‌شده معتبر نیستند.')
  const payload=kind==='browser'?{
    kind:'browser',
    pages:sources.map((src,i)=>{
      const text=cleanSourceText(src?.text||'')
      return {
        url:cleanSourceText(src?.url||('https://page-'+(i+1)+'.invalid')),
        title:cleanSourceText(src?.title||''),
        text,
        lines:splitNonEmptyLines(text),
      }
    })
  }:{
    kind:'mail',
    messages:sources.map((msg,i)=>{
      const text=cleanSourceText(msg?.text||'')
      return {
        id:cleanSourceText(msg?.id||('msg-'+(i+1))),
        subject:cleanSourceText(msg?.title??msg?.subject??''),
        from:cleanSourceText(msg?.from||''),
        date:cleanSourceText(msg?.date||''),
        text,
        lines:splitNonEmptyLines(text),
      }
    })
  }
  const serialized=JSON.stringify(payload)
  if(utf8Bytes(serialized)>NORMALIZED_MAX_BYTES)
    throw new SyntaxError('حجم متن صفحه‌ها یا ایمیل‌ها بیش از ظرفیت اجرای مهارت است. جست‌وجو یا لینک‌ها را محدودتر کن.')
  if(sensitiveText(serialized))
    throw new SyntaxError('در متن دریافت‌شده کلید یا رمز خصوصی دیده شد و برای ایمنی متوقف شدم.')
  return payload
}
