import {z} from 'zod'

const numeral=z.string().min(1).max(36)
export const calcSchema=z.strictObject({
  terms:z.array(numeral).min(2).max(6),
  ops:z.array(z.enum(['+','-','*','/'])).min(1).max(5),
  result:numeral
})

export const calcPrompt='For requested arithmetic only, add e.g. "calc":{"terms":["100","20"],"ops":["-"],"result":"80"} to the claim containing the result. Copy 2-6 nonnegative decimal terms exactly from cited passage text, including digit grouping, without currency symbols. Use distinct occurrences, compatible units and standard precedence (+ - * /). Give the exact signed result, no rounding. Never calculate from identifiers, dates, times or percentages. Use one result per claim.'

function invalid(){
  throw new Error('Unsupported arithmetic claim')
}

const normalize=s=>s.replace(/[۰-۹٠-٩]/gu,d=>String(d.charCodeAt(0)&15))
  .replace(/٫/g,'.').replace(/٬/g,',').replace(/−/g,'-')
const literalPattern=/^-?(?:0|[1-9]\d{0,17}|[1-9]\d{0,2}(?:,\d{3}){1,5})(?:\.\d{1,9})?$/

// Represent decimals as exact fractions. The schema bounds all products to
// at most six terms with 18 integer digits and 9 fractional digits each.
function decimal(raw,signed=false){
  const literal=normalize(raw)
  if(!literalPattern.test(literal))invalid()
  const [whole,fraction='']=literal.replaceAll(',','').split('.')
  const digits=fraction.replace(/0+$/,'')
  const value=BigInt(whole+digits)
  if(whole.startsWith('-')&&(!signed||!value))invalid()
  return {value,scale:10n**BigInt(digits.length),canonical:whole+(digits?'.'+digits:'')}
}

const month='(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
const afterMonth=new RegExp('\\b'+month+'\\.?(?:\\s+\\d{1,2},?)?\\s*$','i')
const beforeMonth=new RegExp('^\\s*'+month+'\\b','i')

// Examine entire numeric tokens rather than looking for operand substrings.
// Ignore metadata and refuse ambiguous fragments of identifiers and dates.
function* occurrences(text){
  const normal=normalize(text)
  for(const match of normal.matchAll(/-?\d+(?:[.,]\d+)*/g)){
    if(!literalPattern.test(match[0])||/^-0(?:\.0+)?$/.test(match[0]))continue
    const start=match.index,end=start+match[0].length
    const left=normal.slice(0,start),right=normal.slice(end)
    if(/[\p{L}\p{M}\p{N}_#@./\\%٪+-]$/u.test(left)||/^[\p{L}\p{M}\p{N}_@#]/u.test(right))continue
    if(/(?:[-+–—/#%٪]|\d\s*:)\s*\p{Sc}?\s*$/u.test(left)||/^\s*(?:[-–—٪%]|[:/]\s*\d|percent\b|درصد|[ap]\.?m\b)/iu.test(right))continue
    if(/(?:\b(?:id|ref(?:erence)?|no|number|code|pin|sku|order|invoice|ticket|account|phone|zip|year)|شناسه|شماره|کد|سال)\s*[.:#=]?\s*$/iu.test(left))continue
    if(afterMonth.test(left)||beforeMonth.test(right)||/\b(?:in|since|during|by|from|until|on|fy)\s*$/iu.test(left)&&/^(?:19|20)\d\d$/.test(match[0]))continue
    yield text.slice(start,end)
  }
}

export function verifiedCalculation(calc,text,rows){
  const {terms,ops,result}=calcSchema.parse(calc)
  if(ops.length!==terms.length-1)invalid()
  const expected=decimal(result,true)
  const evidence=new Map()
  for(const {quote} of rows){
    for(const raw of occurrences(quote))evidence.set(raw,(evidence.get(raw)??0)+1)
  }
  const numbers=terms.map(raw=>{
    if(!evidence.get(raw))invalid()
    evidence.set(raw,evidence.get(raw)-1)
    return decimal(raw)
  })

  // Sum signed products. Division swaps a factor's numerator and denominator,
  // so even a repeating intermediate (1/3*3) needs no rounding.
  let sum=0n,scale=1n
  let {value:n,scale:d}=numbers[0]
  for(let i=0;i<ops.length;i++){
    const op=ops[i],{value,scale:unit}=numbers[i+1]
    if(op==='*'){n*=value;d*=unit}
    else if(op==='/'){
      if(!value)invalid()
      n*=unit;d*=value
    }else{
      sum=sum*d+n*scale;scale*=d
      n=op==='-'?-value:value;d=unit
    }
  }
  if((sum*d+n*scale)*expected.scale!==expected.value*scale*d)invalid()
  for(const raw of occurrences(text)){
    if(decimal(raw,true).canonical===expected.canonical)return expected.canonical
  }
  invalid()
}
