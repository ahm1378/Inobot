import {exactJSON} from './parallel-json.mjs'

export const CSV_MAX_BYTES=120000
export const JSON_MAX_BYTES=30000
export const NORMALIZED_MAX_BYTES=95000

const encoder=new TextEncoder()
export const utf8Bytes=text=>encoder.encode(text).length
const controls=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u
const reservedKeys=new Set(['__proto__','constructor','prototype'])
const secretHeader=/^(?:password|passcode|secret|token|otp|api[ _-]?key|رمز(?: عبور)?|گذرواژه|کد تایید|کد تأیید|توکن)$/iu
export const sensitiveText=text=>/-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-[\w-]{15,}|AKIA[A-Z\d]{16}|Bearer\s+\S+|gh[pousr]_[\w-]{20,}|xox[baprs]-[\w-]{10,}|AIza[\w-]{25,}|\d{7,12}:[\w-]{30,})|(?:api[_ -]?key|password|(?:access[_ -]?)?token|secret|رمز عبور)["']?\s*[:=]\s*["']?\S{6}/iu.test(text)

const normalizeHeader=s=>s.normalize('NFKC').replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/[\s‌]+/gu,' ').trim().toLowerCase()
const csvFail=msg=>{throw new SyntaxError(msg)}

export function hasForbiddenKeys(value,depth=0){
  if(depth>24)return true
  if(!value||typeof value!=='object')return false
  if(Array.isArray(value))return value.some(item=>hasForbiddenKeys(item,depth+1))
  for(const key of Object.keys(value)){
    if(reservedKeys.has(key)||reservedKeys.has(key.toLowerCase())||hasForbiddenKeys(value[key],depth+1))return true
  }
  return false
}

function toFiniteNumber(raw){
  const trimmed=raw.trim()
  if(!trimmed||trimmed.length>20)return
  const ascii=trimmed
    .replace(/[۰-۹]/g,d=>String(d.charCodeAt(0)-0x06f0))
    .replace(/[٠-٩]/g,d=>String(d.charCodeAt(0)-0x0660))
    .replace(/^−/,'-')
    .replace(/٫/g,'.')
  // Preserve leading-zero identifiers like phone numbers, national IDs and SKUs as strings.
  if(!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(ascii))return
  const n=Number(ascii)
  if(!Number.isFinite(n)||(Number.isInteger(n)&&!Number.isSafeInteger(n)))return
  const normalized=ascii.includes('.')?ascii.replace(/\.?0+$/,'')||'0':ascii
  const canonical=normalized==='-0'?'0':normalized
  if(!ascii.includes('.')&&String(n)!==canonical)return
  return n===0?0:n
}

function parseCsvRecords(text){
  let pos=0,rowNumber=1,width
  const out=[]
  const stop=/[,"\r\n]/g
  while(pos<text.length){
    if(text[pos]==='\r'||text[pos]==='\n')csvFail('ردیف '+rowNumber.toLocaleString('fa-IR')+' فایل CSV خالی است. ردیف‌های خالی را حذف کن.')
    const row=[]
    for(;;){
      if(text[pos]==='"'){
        const start=++pos
        for(;;){
          pos=text.indexOf('"',pos)
          if(pos<0)csvFail('در ردیف '+rowNumber.toLocaleString('fa-IR')+' گیومهٔ باز بسته نشده است.')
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
      if(width!==undefined&&row.length>=width)csvFail('تعداد ستون‌های ردیف '+rowNumber.toLocaleString('fa-IR')+' از سرستون‌ها بیشتر است.')
      pos++
    }
    if(pos<text.length&&text[pos]!=='\r'&&text[pos]!=='\n')
      csvFail('در ردیف '+rowNumber.toLocaleString('fa-IR')+' گیومه‌های CSV معتبر نیست.')
    if(text[pos]==='\r')pos++
    if(text[pos]==='\n')pos++
    width??=row.length
    if(row.length!==width)csvFail('تعداد خانه‌های ردیف '+rowNumber.toLocaleString('fa-IR')+' با تعداد سرستون‌ها برابر نیست.')
    out.push(row)
    if(out.length>5001)csvFail('فایل CSV حداکثر می‌تواند ۵٬۰۰۰ ردیف داده داشته باشد.')
    rowNumber++
  }
  return out
}

export function parseSkillCsv(rawText){
  if(typeof rawText!=='string'||!rawText.isWellFormed())csvFail('فایل CSV باید با کدگذاری UTF-8 معتبر باشد.')
  const clean=rawText.startsWith('\uFEFF')?rawText.slice(1):rawText
  if(!clean.trim()||utf8Bytes(clean)>CSV_MAX_BYTES)
    csvFail('حجم فایل CSV باید حداکثر ۱۲۰ هزار بایت باشد.')
  if(controls.test(clean)||sensitiveText(clean))
    csvFail('فایل CSV نباید نویسهٔ کنترلی غیرمجاز یا کلید و رمز خصوصی داشته باشد.')
  const matrix=parseCsvRecords(clean)
  if(matrix.length<2)csvFail('فایل CSV باید یک ردیف سرستون و دست‌کم یک ردیف داده داشته باشد.')
  const columns=matrix[0].map(c=>c.trim())
  if(columns.length>64)csvFail('تعداد ستون‌های CSV حداکثر ۶۴ ستون است.')
  const seen=new Set()
  for(const col of columns){
    const norm=normalizeHeader(col)
    if(!col||!norm||reservedKeys.has(col)||reservedKeys.has(norm)||secretHeader.test(norm))
      csvFail('نام ستون‌ها باید معتبر و بدون ستون رمز یا توکن باشد.')
    if(seen.has(norm))csvFail('نام ستون «'+col+'» در سرستون‌های CSV تکراری است.')
    seen.add(norm)
  }
  const rawRows=matrix.slice(1)
  const colTypes=columns.map((_,colIdx)=>{
    const nonEmpty=rawRows.map(r=>r[colIdx]).filter(v=>v.trim()!=='')
    if(!nonEmpty.length)return 'null'
    if(nonEmpty.every(v=>toFiniteNumber(v)!==undefined))return 'number'
    if(nonEmpty.every(v=>/^(?:true|false)$/i.test(v.trim())))return 'boolean'
    return 'string'
  })
  const rows=rawRows.map(cells=>{
    const obj={}
    for(let i=0;i<columns.length;i++){
      const cell=cells[i],kind=colTypes[i]
      if(kind==='number')obj[columns[i]]=cell.trim()===''?null:toFiniteNumber(cell)
      else if(kind==='boolean')obj[columns[i]]=cell.trim()===''?null:cell.trim().toLowerCase()==='true'
      else if(kind==='null')obj[columns[i]]=null
      else obj[columns[i]]=cell===''?null:cell
    }
    return obj
  })
  const result={columns,rows}
  const serialized=JSON.stringify(result)
  if(utf8Bytes(serialized)>NORMALIZED_MAX_BYTES||sensitiveText(serialized))
    csvFail('حجم دادهٔ تبدیل‌شدهٔ CSV بیش از ظرفیت اجرای مهارت است. فایل کوچک‌تری انتخاب کن.')
  return result
}

export function parseSkillJson(rawText){
  if(typeof rawText!=='string'||utf8Bytes(rawText)>JSON_MAX_BYTES)
    throw new SyntaxError('یک فایل JSON معتبر و کوچک‌تر از ۳۰ هزار بایت انتخاب کن.')
  if(controls.test(rawText)||sensitiveText(rawText))
    throw new SyntaxError('فایل JSON نباید نویسهٔ کنترلی یا رمز خصوصی داشته باشد.')
  const data=exactJSON(rawText)
  if(!data||typeof data!=='object'||hasForbiddenKeys(data)||sensitiveText(JSON.stringify(data)))
    throw new SyntaxError('ساختار فایل JSON معتبر نیست.')
  return data
}

// Extract only structural types and property names. Never include string values,
// numbers, booleans or array lengths from the private dataset. Never silently drop
// keys or variants beyond structural limits.
export function extractSchemaSummary(value,depth=0){
  if(depth>24)throw new SyntaxError('عمق تودرتویی ساختار داده بیش از حد مجاز (۲۴ سطح) است.')
  if(value===null)return {type:'null'}
  if(Array.isArray(value)){
    const byKey=new Map()
    for(const item of value){
      const sub=extractSchemaSummary(item,depth+1)
      const k=JSON.stringify(sub)
      if(!byKey.has(k)){
        if(byKey.size>=32)throw new SyntaxError('تنوع ساختار عناصر فهرست بیش از سقف ۳۲ الگوی مختلف است.')
        byKey.set(k,sub)
      }
    }
    return {type:'array',items:[...byKey.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,v])=>v)}
  }
  if(typeof value==='object'){
    const keys=Object.keys(value).sort()
    if(keys.length>64)throw new SyntaxError('تعداد فیلدهای شیء داده بیش از سقف ۶۴ فیلد است.')
    const fields={}
    for(const key of keys){
      if(reservedKeys.has(key)||reservedKeys.has(key.toLowerCase()))
        throw new SyntaxError('نام کلید غیرمجاز در داده دیده شد.')
      fields[key]=extractSchemaSummary(value[key],depth+1)
    }
    return {type:'object',fields}
  }
  return {type:typeof value}
}

function schemaExact(a,b){
  if(!a||!b||a.type!==b.type||a.type==='unknown')return false
  if(a.type==='array')return b.items.every(item=>a.items.some(cand=>schemaExact(cand,item)))
  if(a.type==='object'){
    const ak=Object.keys(a.fields),bk=Object.keys(b.fields)
    return ak.length===bk.length&&ak.every((k,i)=>k===bk[i]&&schemaExact(a.fields[k],b.fields[k]))
  }
  return true
}

function schemaSuperset(a,b){
  if(!a||!b||a.type!==b.type||a.type==='unknown')return false
  if(a.type==='array'){
    if(!a.items.length)return b.items.length===0
    return b.items.every(item=>a.items.some(cand=>schemaSuperset(cand,item)))
  }
  if(a.type==='object')return Object.keys(a.fields).every(k=>Object.hasOwn(b.fields,k)&&schemaSuperset(a.fields[k],b.fields[k]))
  return true
}

export function diagnoseSchemaCompatibility(oldSchema,newSchema){
  if(!oldSchema||!newSchema)return {status:'incompatible',diffs:['طرح‌وارهٔ مهارت قابل مقایسه نیست.']}
  if(schemaExact(oldSchema,newSchema))return {status:'exact',diffs:[]}
  const diffs=[]
  const add=msg=>{if(diffs.length<6&&!diffs.includes(msg))diffs.push(msg)}
  function walk(a,b,path='ریشه'){
    if(diffs.length>=6)return
    if(a.type!==b.type){
      add('نوع «'+path+'» از '+(kindLabel[a.type]||a.type)+' به '+(kindLabel[b.type]||b.type)+' تغییر کرده است.')
      return
    }
    if(a.type==='array'){
      if(!a.items.length&&b.items.length){add('فهرست «'+path+'» در آموزش خالی بود اما اکنون داده دارد.');return}
      const bad=b.items.find(item=>!a.items.some(cand=>schemaExact(cand,item)))
      if(bad&&a.items[0])walk(a.items[0],bad,path==='rows'?'ردیف‌ها':path+'[]')
      return
    }
    if(a.type==='object'){
      for(const k of Object.keys(a.fields))if(!Object.hasOwn(b.fields,k))add('فیلد/ستون «'+(path==='ریشه'||path==='ردیف‌ها'?k:path+'.'+k)+'» در دادهٔ جدید وجود ندارد.')
      for(const k of Object.keys(b.fields))if(!Object.hasOwn(a.fields,k))add('فیلد/ستون جدید «'+(path==='ریشه'||path==='ردیف‌ها'?k:path+'.'+k)+'» اضافه شده است.')
      for(const k of Object.keys(a.fields))if(Object.hasOwn(b.fields,k))walk(a.fields[k],b.fields[k],path==='ریشه'||path==='ردیف‌ها'?k:path+'.'+k)
    }
  }
  walk(oldSchema,newSchema)
  if(!diffs.length)add('ترکیب فیلدهای برخی ردیف‌ها با نمونهٔ قبلی تفاوت دارد.')
  return {status:schemaSuperset(oldSchema,newSchema)?'superset':'incompatible',diffs}
}

const kindOf=v=>Array.isArray(v)?'array':v===null?'null':typeof v
const kindLabel={string:'متن',number:'عدد',boolean:'بولین',null:'مقدار خالی (null)',array:'فهرست',object:'شیء'}

function shapeSignature(v){
  if(Array.isArray(v))return ['list',[...new Set(v.map(x=>JSON.stringify(shapeSignature(x))))].sort()]
  if(kindOf(v)==='object')return ['object',Object.keys(v).sort().map(k=>[k,shapeSignature(v[k])])]
  return kindOf(v)
}

function exactCompatible(x,y){
  if(kindOf(x)!==kindOf(y))return false
  if(Array.isArray(x)){
    const allowed=new Set(x.map(v=>JSON.stringify(shapeSignature(v))))
    return y.every(v=>allowed.has(JSON.stringify(shapeSignature(v))))
  }
  if(kindOf(x)==='object'){
    const xk=Object.keys(x).sort(),yk=Object.keys(y).sort()
    return xk.length===yk.length&&xk.every((k,i)=>k===yk[i]&&exactCompatible(x[k],y[k]))
  }
  return true
}

function isTabularObject(v){
  return !!v&&kindOf(v)==='object'&&Object.keys(v).length===2&&
    Array.isArray(v.columns)&&v.columns.every(c=>typeof c==='string')&&
    Array.isArray(v.rows)&&v.rows.every(r=>r&&kindOf(r)==='object')
}

// Project extra object keys away to test whether newData is a pure superset of oldData.
// Never drop any field that exists anywhere in the trained schema (e.g. optional fields
// present on other template rows), and record every dropped extra field explicitly.
export function projectWithDetails(oldData,newData){
  const dropped=new Set()
  const label=(path,key)=>path?path+'.'+key:key
  if(isTabularObject(oldData)&&isTabularObject(newData)){
    const keep=new Set(oldData.columns)
    if(!oldData.columns.every(c=>newData.columns.includes(c)))return null
    for(const col of newData.columns)if(!keep.has(col))dropped.add(col)
    const projectedRows=newData.rows.map(row=>{
      const next={}
      for(const col of oldData.columns){
        if(!Object.hasOwn(row,col))return null
        next[col]=row[col]
      }
      for(const k of Object.keys(row))if(!keep.has(k))dropped.add(k)
      return next
    })
    if(projectedRows.some(r=>r===null))return null
    const projected={columns:[...oldData.columns],rows:projectedRows}
    return exactCompatible(oldData,projected)?{data:projected,droppedFields:[...dropped]}:null
  }
  function projectNode(template,target,path=''){
    if(kindOf(template)!==kindOf(target))return undefined
    if(Array.isArray(template)){
      if(!template.length)return target.length===0?[]:undefined
      if(template.every(item=>kindOf(item)==='object')&&target.every(item=>kindOf(item)==='object')){
        const knownKeys=new Set(template.flatMap(item=>Object.keys(item)))
        // Prefer template candidates with the most keys first so optional fields
        // present in `template` are preserved rather than stripped to a sparser row.
        const ordered=[...template].sort((a,b)=>Object.keys(b).length-Object.keys(a).length)
        const out=[]
        const itemPath=path?path+'[]':'[]'
        for(const row of target){
          let matched,rowDropped
          for(const candidate of ordered){
            // Never allow projecting away a key that `row` has and `template` knows about.
            if(Object.keys(row).some(k=>knownKeys.has(k)&&!Object.hasOwn(candidate,k)))continue
            const localDropped=new Set()
            const sub=projectObject(candidate,row,itemPath,localDropped)
            if(sub!==undefined&&exactCompatible(candidate,sub)){
              matched=sub
              rowDropped=localDropped
              break
            }
          }
          if(matched===undefined)return undefined
          for(const d of rowDropped)dropped.add(d)
          out.push(matched)
        }
        return out
      }
      return exactCompatible(template,target)?structuredClone(target):undefined
    }
    if(kindOf(template)==='object')return projectObject(template,target,path,dropped)
    return target
  }
  function projectObject(template,target,path,sink){
    const out={}
    const keep=new Set(Object.keys(template))
    for(const k of keep){
      if(!Object.hasOwn(target,k))return undefined
      const local=new Set()
      const sub=withSink(local,()=>projectNode(template[k],target[k],label(path,k)))
      if(sub===undefined)return undefined
      for(const d of local)sink.add(d)
      out[k]=sub
    }
    for(const k of Object.keys(target)){
      if(!keep.has(k))sink.add(label(path,k))
    }
    return out
  }
  function withSink(tempSink,fn){
    const saved=new Set(dropped)
    const res=fn()
    for(const item of dropped)if(!saved.has(item)){tempSink.add(item);dropped.delete(item)}
    return res
  }
  const result=projectNode(oldData,newData)
  return result!==undefined&&exactCompatible(oldData,result)?{data:result,droppedFields:[...dropped]}:null
}

export function projectToOldSchema(oldData,newData){
  return projectWithDetails(oldData,newData)?.data??null
}

export function diagnoseCompatibility(oldData,newData){
  if(!oldData||!newData||typeof oldData!=='object'||typeof newData!=='object')
    return {status:'incompatible',diffs:['ساختار دادهٔ ورودی معتبر نیست.']}
  if(exactCompatible(oldData,newData))return {status:'exact',diffs:[]}

  const diffs=[]
  const add=msg=>{if(diffs.length<6&&!diffs.includes(msg))diffs.push(msg)}

  function inspect(x,y,path='ریشه'){
    if(diffs.length>=6)return
    if(kindOf(x)!==kindOf(y)){
      add('نوع «'+path+'» از '+(kindLabel[kindOf(x)]||kindOf(x))+' به '+(kindLabel[kindOf(y)]||kindOf(y))+' تغییر کرده است.')
      return
    }
    if(isTabularObject(x)&&isTabularObject(y)&&path==='ریشه'){
      const oldCols=new Set(x.columns),newCols=new Set(y.columns)
      for(const c of x.columns)if(!newCols.has(c))add('ستون «'+c+'» در فایل جدید وجود ندارد.')
      for(const c of y.columns)if(!oldCols.has(c))add('ستون جدید «'+c+'» اضافه شده است.')
      for(const c of x.columns){
        if(!newCols.has(c))continue
        const oldTypes=new Set(x.rows.map(r=>kindOf(r[c])))
        const newTypes=new Set(y.rows.map(r=>kindOf(r[c])))
        for(const t of newTypes){
          if(oldTypes.size>0&&!oldTypes.has(t))
            add('ستون «'+c+'» دارای '+(kindLabel[t]||t)+' شده است (قبلاً '+[...oldTypes].map(o=>kindLabel[o]||o).join(' یا ')+' بود).')
        }
        if(!oldTypes.size&&newTypes.size)
          add('فایل اولیه ردیفی برای تشخیص نوع ستون «'+c+'» نداشت.')
      }
      return
    }
    if(Array.isArray(x)){
      if(!x.length&&y.length){
        add('فهرست «'+path+'» در آموزش خالی بود اما اکنون داده دارد.')
        return
      }
      if(x.every(v=>kindOf(v)==='object')&&y.every(v=>kindOf(v)==='object')){
        const allowed=new Set(x.map(v=>JSON.stringify(shapeSignature(v))))
        const badRow=y.find(v=>!allowed.has(JSON.stringify(shapeSignature(v))))
        if(badRow)inspect(x[0],badRow,path+'[]')
        return
      }
      const allowed=new Set(x.map(v=>JSON.stringify(shapeSignature(v))))
      const badItem=y.find(v=>!allowed.has(JSON.stringify(shapeSignature(v))))
      if(badItem!==undefined)add('در فهرست «'+path+'» نوع عنصر جدیدی ('+(kindLabel[kindOf(badItem)]||kindOf(badItem))+') دیده شد.')
      return
    }
    if(kindOf(x)==='object'){
      const xk=new Set(Object.keys(x)),yk=new Set(Object.keys(y))
      for(const k of xk)if(!yk.has(k))add('فیلد «'+(path==='ریشه'?k:path+'.'+k)+'» در دادهٔ جدید وجود ندارد.')
      for(const k of yk)if(!xk.has(k))add('فیلد جدید «'+(path==='ریشه'?k:path+'.'+k)+'» اضافه شده است.')
      for(const k of xk)if(yk.has(k))inspect(x[k],y[k],path==='ریشه'?k:path+'.'+k)
    }
  }

  inspect(oldData,newData)
  if(!diffs.length)add('ترکیب فیلدهای برخی ردیف‌ها با نمونهٔ آموزش تفاوت دارد.')
  const projected=projectToOldSchema(oldData,newData)
  return {status:projected?'superset':'incompatible',diffs}
}

const isPrimitive=v=>v===null||['string','number','boolean'].includes(typeof v)
const isFlatRecord=v=>!!v&&kindOf(v)==='object'&&Object.keys(v).length>0&&Object.keys(v).length<=64&&Object.values(v).every(isPrimitive)

function quoteCsvCell(value){
  if(value===null||value===undefined)return ''
  if(typeof value==='number')return Number.isFinite(value)?String(value):''
  if(typeof value==='boolean')return value?'true':'false'
  const str=String(value)
  const dangerous=/^[\s\p{Cf}]*[=+@-]|^[\t\r\n]/u.test(str.normalize('NFKC'))
  const safe=dangerous?"'"+str:str
  if(dangerous||/[",\r\n]/.test(safe))return '"'+safe.replaceAll('"','""')+'"'
  return safe
}

export function formatSkillCsv(value){
  let columns,rows
  if(Array.isArray(value)&&value.length>0&&value.every(isFlatRecord)){
    const base=Object.keys(value[0])
    const set=new Set(base)
    for(const r of value){
      const keys=Object.keys(r)
      if(keys.length!==set.size||keys.some(k=>!set.has(k)))return null
    }
    columns=base
    rows=value.map(r=>columns.map(c=>r[c]))
  }else if(value&&kindOf(value)==='object'){
    const keys=Object.keys(value)
    if(keys.length===2&&Array.isArray(value.columns)&&value.columns.length>0&&value.columns.length<=64&&
       value.columns.every(c=>typeof c==='string'&&c.length>0)&&Array.isArray(value.rows)){
      columns=value.columns
      if(value.rows.every(r=>Array.isArray(r)&&r.length===columns.length&&r.every(isPrimitive))){
        rows=value.rows
      }else if(value.rows.every(r=>isFlatRecord(r)&&columns.every(c=>Object.hasOwn(r,c))&&Object.keys(r).length===columns.length)){
        rows=value.rows.map(r=>columns.map(c=>r[c]))
      }else return null
    }else if(keys.length===1&&Array.isArray(value.rows)&&value.rows.length>0&&value.rows.every(isFlatRecord)){
      return formatSkillCsv(value.rows)
    }else return null
  }else return null

  const lines=[columns.map(quoteCsvCell).join(','),...rows.map(r=>r.map(quoteCsvCell).join(','))]
  const csv='\uFEFF'+lines.join('\r\n')+'\r\n'
  if(utf8Bytes(csv)>NORMALIZED_MAX_BYTES||controls.test(csv.slice(1))||sensitiveText(csv))return null
  return csv
}

export function summarizeSkillData(parsed,format){
  if(format==='csv'&&parsed&&Array.isArray(parsed.rows)&&Array.isArray(parsed.columns)){
    return parsed.rows.length.toLocaleString('fa-IR')+' ردیف · ستون‌ها: '+parsed.columns.slice(0,8).join('، ')+(parsed.columns.length>8?' و …':'')
  }
  if(Array.isArray(parsed))return 'فهرست JSON با '+parsed.length.toLocaleString('fa-IR')+' مورد'
  const keys=Object.keys(parsed||{})
  return 'JSON · فیلدها: '+keys.slice(0,8).join('، ')+(keys.length>8?' و …':'')
}

export function extractInlineSkillData(input){
  if(typeof input!=='string'||input.length<8)return null

  // 1. Fenced ```csv or ```json code block
  const fenced=/```(csv|json)?\s*\r?\n([\s\S]+?)\r?\n```/iu.exec(input)
  if(fenced){
    const tag=(fenced[1]||'').toLowerCase()
    const body=fenced[2].trim()
    const intentText=(input.slice(0,fenced.index)+' '+input.slice(fenced.index+fenced[0].length)).trim()
    if(tag==='csv'||(!tag&&!body.startsWith('{')&&!body.startsWith('[')&&body.includes(',')&&body.includes('\n'))){
      const data=parseSkillCsv(body)
      return {format:'csv',fileName:'input.csv',raw:body,data,intentText}
    }
    if(tag==='json'||body.startsWith('{')||body.startsWith('[')){
      const data=parseSkillJson(body)
      return {format:'json',fileName:'input.json',raw:body,data,intentText}
    }
  }

  // 2. Unfenced trailing JSON object or array after natural-language instruction
  const firstBrace=input.search(/[\[{]/)
  if(firstBrace>0){
    const candidate=input.slice(firstBrace).trim()
    const lastChar=candidate.at(-1)
    if((candidate.startsWith('{')&&lastChar==='}')||(candidate.startsWith('[')&&lastChar===']')){
      try{
        const data=parseSkillJson(candidate)
        const intentText=input.slice(0,firstBrace).replace(/[:：،,\s]+$/u,'').trim()
        if(intentText.length>=3){
          return {format:'json',fileName:'input.json',raw:candidate,data,intentText}
        }
      }catch{}
    }
  }

  // 3. Unfenced multi-line CSV block after an instruction line
  const lines=input.trim().split(/\r?\n/)
  if(lines.length>=3){
    const headerIdx=lines.findIndex((line,idx)=>idx>0&&line.includes(',')&&!/[{}[\]]/.test(line))
    if(headerIdx>0&&lines.length-headerIdx>=2){
      const commaCount=lines[headerIdx].split(',').length-1
      const csvLines=lines.slice(headerIdx).filter(l=>l.trim()!=='')
      if(commaCount>=1&&csvLines.length>=2&&csvLines.every(l=>l.includes(','))){
        const rawCsv=csvLines.join('\n')
        const data=parseSkillCsv(rawCsv)
        const intentText=lines.slice(0,headerIdx).join(' ').replace(/[:：،,\s]+$/u,'').trim()
        if(intentText.length>=3){
          return {format:'csv',fileName:'input.csv',raw:rawCsv,data,intentText}
        }
      }
    }
  }

  return null
}
