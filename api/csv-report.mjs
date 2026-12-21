import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

const fileLimit=2*1024*1024,outputLimit=16000
const usage=()=>fail(400,'نام فایل و ستون‌ها رو مشخص کن. مثلاً بنویس «جمع ستون مبلغ از فایل فروش.csv به تفکیک شهر». برای نام‌های چندکلمه‌ای از گیومه استفاده کن. برای جمع کل، بخش «به تفکیک» رو حذف کن.')
const tooLong=()=>fail(422,'گزارش از ۱۶ هزار نویسه بیشتر می‌شه. فایل رو به چند بخش تقسیم کن یا جمع کل رو بدون تفکیک بخواه.')
const badRow=(row,message)=>fail(422,'ردیف '+row.toLocaleString('fa-IR')+' با احتساب سرستون‌ها مشکل داره. '+message)
const key=text=>text.normalize('NFKC').replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/[\s‌]+/gu,' ').trim().toLowerCase()
const control=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/u
const sensitive=text=>isSecret(text)||/\bBearer\s+\S{12,}|\bgh[pousr]_[\w-]{20,}|(?:password|api[_ -]?key|(?:access[_ -]?)?token|secret|رمز عبور)["']?\s*[:=]\s*\S+/iu.test(text)
function validate({name,column,group}){
  if(typeof name!=='string'||!name.isWellFormed()||Buffer.byteLength(name)>255||name.includes('..')||
     !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. ‌-]*\.csv$/iu.test(name)||sensitive(name))
    fail(400,'فقط نام فایل با پسوند CSV رو بنویس، بدون مسیر یا نشانی وب. نام‌های دارای فاصله رو داخل گیومه بگذار.')
  for(const field of group===undefined?[column]:[column,group]){
    if(typeof field!=='string'||!field.isWellFormed()||!key(field)||/[\p{Cc}\p{Bidi_Control}]/u.test(field)||sensitive(field))usage()
  }
  if(group!==undefined&&key(group)===key(column))fail(400,'برای تفکیک، ستونی غیر از ستون جمع انتخاب کن.')
  if(group!==undefined&&/^(?:password|passcode|secret|token|otp|api[ _-]?key|رمز(?: عبور)?|گذرواژه|کد تایید|کد تأیید|توکن)$/u.test(key(group)))
    fail(400,'برای تفکیک، ستونی بدون رمز یا اطلاعات ورود انتخاب کن.')
}

// Match the complete instruction, so additional filters or destinations cannot
// silently turn into a different operation. Preserve spaces inside quotes.
const arg=/(«[^«»]+»|“[^“”]+”|"[^"]+"|'[^']+'|\x60[^\x60]+\x60|[^\s«»“”"'\x60،,]+)/u.source
const pattern=body=>new RegExp('^'+body.replaceAll(' ','\\s+')+'$','iu')
const sum='(?:جمع|مجموع)(?: کل)? ستونِ? '+arg
const file='(?:(?:از|در|توی|داخل) )?(?:فایل )?'+arg
const by='(?: (?:را|رو))?(?:[،,]? (?:به تفکیک|بر اساس|براساس) (?:ستون )?'+arg+')?(?: (?:را|رو))?(?: (?:حساب|محاسبه|جمع) (?:کن|کنید|بزن)| بگیر| بگو| چقدره)?'
const persian=pattern(sum+' '+file+by)
const fileFirst=pattern(file+'[،,]? '+sum+by)
const english=pattern('(?:sum|total) (?:the )?(?:column )?'+arg+'(?: column)? (?:from|in|of) (?:the )?(?:file )?'+arg+'(?: (?:group(?:ed)? by|by) (?:column )?'+arg+')?')
const unquote=value=>/^[«“"'\x60]/u.test(value)?value.slice(1,-1):value
export function csvRequest(input){
  if(typeof input!=='string')return
  const text=input.trim().replace(/^(?:لطفا[ً]?|please)[،,]?\s+/iu,'').replace(/[.!?؟]$/u,'').trim()
  if(!/(?:\.csv\b|\bcsv\b|فایل|\bfile\b)/iu.test(text))return
  const fa=/^(?:جمع|مجموع)(?:\s+کل)?\s+ستون/u.test(text)
  const first=/^(?:(?:در|از|توی|داخل)\s+)?(?:فایل\s+|[«“"'\x60]|[^\s]+\.csv\b)/iu.test(text)&&/(?:جمع|مجموع)(?:\s+کل)?\s+ستون/u.test(text)
  const en=/^(?:sum|total)\s+/i.test(text)&&(/\bcolumn\b/i.test(text)||english.test(text))
  if(!fa&&!first&&!en)return
  if(text.length>1200||/[\r\n]/u.test(text))usage()
  const match=(fa?persian:en?english:fileFirst).exec(text)
  if(!match)usage()
  const [,a,b,group]=match
  for(const token of [fa||en?a:b,group]){
    if(/^(?:از|در|فایل|به|تفکیک|ستون|را|رو|from|in|file|by|column|the)$/iu.test(token))usage()
  }
  const spec={name:unquote(fa||en?b:a),column:unquote(fa||en?a:b)}
  if(group!==undefined)spec.group=unquote(group)
  validate(spec)
  return spec
}

// Read one logical record at a time. Quoted newlines belong to the same
// record. Only a delimiter or the end of a record can follow a closing quote.
export function* records(text){
  let pos=0,number=1,width
  const stop=/[,"\r\n]/g
  while(pos<text.length){
    const row=[]
    for(;;){
      if(text[pos]==='"'){
        const start=++pos
        for(;;){
          pos=text.indexOf('"',pos)
          if(pos<0)badRow(number,'گیومهٔ باز رو ببند و برای گیومه داخل متن دو بار " بنویس.')
          if(text[pos+1]!=='"')break
          pos+=2
        }
        row.push(text.slice(start,pos++).replaceAll('""','"'))
      }else{
        stop.lastIndex=pos
        const end=stop.exec(text)?.index??text.length
        row.push(text.slice(pos,end))
        pos=end
      }
      if(text[pos]!==',')break
      if(row.length===width)badRow(number,'تعداد خانه‌ها از سرستون‌ها بیشتره. متن دارای کاما رو داخل " بگذار.')
      pos++
    }
    if(pos<text.length&&text[pos]!=='\r'&&text[pos]!=='\n')badRow(number,'گیومه‌های CSV رو بررسی کن. بعد از گیومهٔ پایانی فقط کاما یا پایان ردیف مجازه.')
    if(text[pos]==='\r')pos++
    if(text[pos]==='\n')pos++
    width??=row.length
    if(row.length!==width)badRow(number,'تعداد خانه‌ها باید با تعداد سرستون‌ها برابر باشه. ردیف خالی رو حذف کن.')
    yield row
    number++
  }
}

function decimal(raw,row){
  const value=raw.trim().replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)%16)).replace(/^−/,'-')
  if(value.length>128||!/^[-+]?(?:\d+|\d{1,3}(?:٬\d{3})+)(?:[.٫]\d+)?$/u.test(value))
    badRow(row,'ستون جمع باید عددی با حداکثر ۱۲۸ نویسه باشه. اعشار رو با نقطه یا «٫» بنویس. کامای انگلیسی، واحد پول و خانهٔ خالی مجاز نیست.')
  const [whole,fraction='']=value.replaceAll('٬','').split(/[.٫]/u)
  return {units:BigInt(whole+fraction),scale:fraction.length}
}
const bucket=()=>({units:0n,scale:0,count:0})
function add(sum,{units,scale}){
  if(scale>sum.scale){
    sum.units*=10n**BigInt(scale-sum.scale)
    sum.scale=scale
  }
  sum.units+=scale===sum.scale?units:units*10n**BigInt(sum.scale-scale)
  sum.count++
}
function format({units,scale}){
  if(!scale)return String(units)
  const digits=String(units<0n?-units:units).padStart(scale+1,'0')
  const fraction=digits.slice(-scale).replace(/0+$/,'')
  return (units<0n?'-':'')+digits.slice(0,-scale)+(fraction?'.'+fraction:'')
}
function quote(value){
  const prefix=/^[\s\p{Cf}]*[=+@-]|^[\t\r\n]/u.test(value.normalize('NFKC'))?"'":''
  return '"'+prefix+value.replaceAll('"','""')+'"'
}

export function csvReport(buffer,spec){
  validate(spec||{})
  if(!(buffer instanceof Uint8Array))fail(422,'فایل CSV رو با کدگذاری UTF-8 بفرست.')
  if(buffer.byteLength>fileLimit)fail(413,'حجم فایل CSV حداکثر ۲ مگابایته. فایل رو به بخش‌های کوچک‌تر تقسیم کن.')
  let text
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(buffer)}
  catch{fail(422,'کدگذاری فایل معتبر نیست. فایل CSV رو با UTF-8 ذخیره کن.')}
  if(control.test(text))fail(422,'نویسهٔ کنترلی نامعتبر در فایل هست. فایل رو به صورت CSV متنی و بدون نویسهٔ کنترلی ذخیره کن.')
  const csv=records(text)
  const header=csv.next().value
  if(!header)fail(422,'فایل خالیه. ردیف اول باید نام ستون‌ها باشه.')
  const names=new Map()
  for(const [index,name] of header.entries()){
    const column=key(name)
    if(!column||names.has(column))fail(422,'نام ستون‌ها در ردیف اول باید یکتا و غیرخالی باشه. تفاوت حروف بزرگ و کوچک کافی نیست.')
    names.set(column,index)
  }
  const index=names.get(key(spec.column))
  const by=spec.group===undefined?-1:names.get(key(spec.group))
  if(index===undefined)fail(422,'ستون جمع پیدا نشد. نامش رو از ردیف اول فایل بردار و از کامای انگلیسی برای جداسازی ستون‌ها استفاده کن.')
  if(by===undefined)fail(422,'ستون تفکیک پیدا نشد. نامش رو مثل ردیف اول فایل بنویس.')
  const sum=bucket(),groups=new Map()
  let budget=0
  for(const row of csv){
    const n=sum.count+2
    const amount=decimal(row[index],n)
    if(by>=0){
      const label=row[by]
      if(!label.replace(/[\s\p{Cf}]/gu,''))badRow(n,'نام گروه خالیه. ستون تفکیک رو کامل کن.')
      if(!groups.has(label)){
        // A lower bound on output size also bounds the live aggregation map.
        budget+=label.length+10
        if(budget>outputLimit)tooLong()
        if(sensitive(label))badRow(n,'ستون تفکیک ممکنه شامل رمز یا کلید باشه. یک ستون غیرحساس انتخاب کن.')
        groups.set(label,bucket())
      }
      add(groups.get(label),amount)
    }
    add(sum,amount)
  }
  if(!sum.count)fail(422,'زیر ردیف نام ستون‌ها حداقل یک ردیف داده اضافه کن.')
  const total=format(sum)
  const columns=['نوع',...(by<0?[]:[spec.group]),'تعداد ردیف','جمع '+spec.column]
  let output=columns.map(quote).join(',')+'\r\n'
  for(const [name,value] of groups){
    output+='"گروه",'+quote(name)+','+value.count+','+format(value)+'\r\n'
    if(output.length>outputLimit)tooLong()
  }
  output+='"جمع کل",'+(by<0?'':'"",')+sum.count+','+total+'\r\n'
  if(output.length>outputLimit)tooLong()
  return {rows:sum.count,total,groups:groups.size,text:output}
}
