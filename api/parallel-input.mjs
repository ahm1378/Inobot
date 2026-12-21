import {isDeepStrictEqual} from 'node:util'
import {fail} from './store.mjs'

import {exactJSON} from './parallel-json.mjs'
export {exactJSON}

const invalid=()=>{throw new SyntaxError('Invalid or ambiguous JSON')}

// Never fall through to a nested literal if a surrounding container is broken.
function endOfContainer(text,start){
  const closing=[]
  let quoted=false
  for(let i=start;i<text.length;i++){
    const c=text[i]
    if(quoted&&c==='\\'){i++;continue}
    if(c==='"'){quoted=!quoted;continue}
    if(quoted)continue
    if(c==='['||c==='{')closing.push(c==='['?']':'}')
    if(c===']'||c==='}'){
      if(closing.pop()!==c)invalid()
      if(!closing.length)return i+1
    }
  }
  invalid()
}

function readCheck(line){
  if(!/^[\[{]/.test(line))invalid()
  const end=endOfContainer(line,0)
  const arrow=/^\s*=>\s*/.exec(line.slice(end))
  if(!arrow)invalid()
  return {input:exactJSON(line.slice(0,end)),expected:exactJSON(line.slice(end+arrow[0].length))}
}

// A bracketed list of column labels, e.g. [i,j,k], can accompany the data.
const labels=/^\[\s*\p{L}[\p{L}\p{M}\p{N}\s_‌]*(?:[,،]\s*\p{L}[\p{L}\p{M}\p{N}\s_‌]*)*\]$/u
const advice='صورت مسئله و یک فهرست یا شیء JSON بنویس. مثلاً «مجموع اعداد یکتای [8,3,8] رو حساب کن».'
const checkAdvice='تا ۴ آزمون متفاوت با همون نوع ورودی بنویس. هر آزمون در یک خط جدا مثل «آزمون: [2,3] => 5» باشه.'

export function parseParallelInput(text){
  if(typeof text!=='string'||text.length>3500||!text.isWellFormed())fail(400,advice)
  const lines=[],checks=[]
  for(const line of text.split(/\r\n?|\n/)){
    const prefix=/^\s*(?:check|آزمون)\s*:\s*/i.exec(line)
    if(!prefix){lines.push(line);continue}
    let check
    try{check=readCheck(line.slice(prefix[0].length))}catch{fail(400,checkAdvice)}
    if(checks.length>=4||checks.some(c=>isDeepStrictEqual(c.input,check.input)))fail(400,checkAdvice)
    checks.push(check)
  }
  const prompt=lines.join('\n').trim()
  let data,request
  try{
    for(let i=0;i<prompt.length;i++){
      if(prompt[i]===']'||prompt[i]==='}')invalid()
      if(prompt[i]!=='['&&prompt[i]!=='{')continue
      const end=endOfContainer(prompt,i)
      const raw=prompt.slice(i,end)
      let value
      try{value=exactJSON(raw)}catch{
        if(!labels.test(raw)||/\b(true|false|null|undefined|NaN|Infinity)\b/.test(raw))invalid()
      }
      if(value!==undefined){
        if(data||!Object.keys(value).length)invalid()
        data=value
        const before=prompt.slice(0,i),after=prompt.slice(end)
        const task=(before+' '+after).replace(/\x60{3}(?:json)?/gi,'')
        if(!/\p{L}/u.test(task)||task.includes('<DATA>'))invalid()
        request=before+'<DATA>'+after
      }
      i=end-1
    }
  }catch{fail(400,advice)}
  if(!data)fail(400,advice)
  if(checks.some(c=>Array.isArray(c.input)!==Array.isArray(data)))fail(400,checkAdvice)
  return {request,data,checks}
}
