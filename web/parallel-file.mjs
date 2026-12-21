import {exactJSON} from '../api/parallel-json.mjs'

export const parallelLimit=3500
const limitMessage='متن و داده‌ها با هم باید حداکثر ۳٬۵۰۰ نویسه باشن. فایل کوچک‌تری انتخاب کن.'
const ambiguous='داده‌های قبلی مشخص نیستن. یک فهرست یا شیء معتبر در پیام نگه دار یا داده‌های قبلی رو پاک کن.'
const badRow=n=>{throw Error('ردیف '+n.toLocaleString('fa-IR')+' فایل CSV رو بررسی کن. تعداد ستون‌ها و گیومه‌ها باید درست باشن.')}
const namesError='ردیف اول CSV باید نام‌های غیرخالی و متفاوت برای ستون‌ها داشته باشه.'
const normalized=s=>s.normalize('NFKC').replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/[\s‌]+/gu,' ').trim().toLowerCase()

// Commas and newlines inside quotes are data. Never coerce column values:
// identifiers, decimal representations and empty strings must survive import.
function csvInput(text){
  let at=0,header,length=2
  const rows=[]
  const delimiter=/[,"\r\n]/g
  while(at<text.length){
    const row=[],n=header?rows.length+2:1
    if(/[\r\n]/.test(text[at]))badRow(n)
    for(;;){
      if(text[at]==='"'){
        const start=++at
        for(;;){
          at=text.indexOf('"',at)
          if(at<0)badRow(n)
          if(text[at+1]!=='"')break
          at+=2
        }
        row.push(text.slice(start,at++).replaceAll('""','"'))
      }else{
        delimiter.lastIndex=at
        const end=delimiter.exec(text)?.index??text.length
        row.push(text.slice(at,end))
        at=end
      }
      if(text[at]!==',')break
      at++
    }
    if(at<text.length&&text[at]!=='\r'&&text[at]!=='\n')badRow(n)
    if(text[at]==='\r')at++
    if(text[at]==='\n')at++
    if(!header){
      const names=row.map(normalized)
      if(names.includes('')||new Set(names).size!==names.length)throw Error(namesError)
      header=row
    }else{
      if(row.length!==header.length)badRow(n)
      const encoded=JSON.stringify(Object.fromEntries(header.map((key,i)=>[key,row[i]])))
      length+=encoded.length+(rows.length?1:0)
      if(length>parallelLimit)throw Error(limitMessage)
      rows.push(encoded)
    }
  }
  if(!rows.length)throw Error('CSV باید یک سطر نام ستون و حداقل یک ردیف داده داشته باشه.')
  return '['+rows.join(',')+']'
}

// Keep check lines and column labels in place, including their offsets. Never
// replace a substring inside an ambiguous or broken outer JSON envelope.
export function parallelRange(text){
  const task=text.replace(/^[ \t]*(?:check|آزمون)[ \t]*:[^\r\n]*/gim,line=>' '.repeat(line.length))
    .replace(/\[\s*\p{L}[\p{L}\p{M}\p{N}\s_‌]*(?:[,،]\s*\p{L}[\p{L}\p{M}\p{N}\s_‌]*)*\]/gu,
      raw=>/\b(?:true|false|null|undefined|NaN|Infinity)\b/.test(raw)?raw:' '.repeat(raw.length))
  const start=task.search(/[\[\]{}]/)
  if(start<0)return null
  const end=Math.max(task.lastIndexOf(']'),task.lastIndexOf('}'))+1
  if(end<=start || /[\[{]/.test(task.slice(end)))return
  try { exactJSON(text.slice(start,end)) } catch { return }
  return [start,end]
}

export async function parallelFileDraft(file,draft){
  if(!/\.(?:json|csv)$/i.test(file.name))throw Error('یک فایل JSON یا CSV انتخاب کن.')
  if(file.size>64000)throw Error(limitMessage)
  let text
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()) }
  catch { throw Error('نتونستم فایل رو بخونم. با UTF-8 ذخیره‌ش کن و دوباره امتحان کن.') }
  if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(text))throw Error('در فایل نویسهٔ کنترلی نامعتبر وجود داره.')
  if(/\.csv$/i.test(file.name))text=csvInput(text)
  else{
    let value
    try { value=exactJSON(text) }
    catch { throw Error('ساختار JSON، کلیدهای تکراری و دقت عددها رو بررسی کن.') }
    if(!value||typeof value!=='object'||!Object.keys(value).length)throw Error('فایل JSON باید یک فهرست یا شیء غیرخالی داشته باشه.')
    // Keep the original literals and key order, normalizing only textarea EOLs.
    text=text.trim().replace(/\r\n?/g,'\n')
  }
  const range=parallelRange(draft)
  if(range===undefined)throw Error(ambiguous)
  const result=range?draft.slice(0,range[0])+text+draft.slice(range[1]):
    draft+(draft && !draft.endsWith('\n')?'\n':'')+text
  if(result.length>parallelLimit)throw Error(limitMessage)
  return result
}
