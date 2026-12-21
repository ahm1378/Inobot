import {createHash} from 'node:crypto'
import {records} from './csv-report.mjs'
import {isSecret} from './tools.mjs'

// A file's name and extension are an objective, inexpensive contract. Neither
// existence nor successful parsing is proof that its contents solve the task.
export function checkOutputs(files,outputs){
  const checks=[]
  for(const name of new Set(outputs)){
    const text=files[name]
    if(!text?.trim()||text.length>16000)return {ok:false,missing:[name],error:'Missing or oversized output. Write the exact name, <=16000 characters.'}
    const value=text.replace(/^\uFEFF/u,'')
    try{
      if(name.endsWith('.json')){
        JSON.parse(value,(_key,v)=>{
          if(typeof v==='number'&&!Number.isFinite(v))throw Error()
          return v
        })
      }else if(name.endsWith('.csv')){
        // UTF-8 comma-separated CSV, including quoted cells with embedded line breaks.
        for(const _ of records(value)){}
      }
    }catch{
      return {ok:false,error:'Invalid file format in '+name+'. Parse the written file again. Use standard JSON (no NaN/Infinity) or comma-separated CSV with matching column counts and quoted cells.'}
    }
    checks.push({name,preview:value.slice(0,480).toWellFormed(),truncated:value.length>480})
  }
  return {ok:true,checks:checks.length,samples:checks.slice(0,3)}
}

// Both immediate feedback and longer-term learning use the same fixed set
// of diagnoses. Exceptions and stdout must not become trusted instructions.
const fixes={
  stdlib:'Use Python or Node standard library only. Pick a different algorithm if necessary.',
  shape:'Inspect real values and key names first. Parse observations.json as an array of {tool,value}. Handle missing values explicitly.',
  assertion:'Find a counterexample. Compare with a simpler independent calculation on small inputs. Fix the algorithm, retain the original requirements and tests.',
  time:'Change the algorithm to bound time and memory. Do not retry the same search.',
  format:'Fix the syntax or escaping and parse your generated outputs to test them.',
  files:'Write each declared output in the current directory with the exact name and within its size limit.',
  schema:'Check tool availability and validate the inputs against the present schema before retrying.',
  general:'Fix the cause, use a different approach, and verify all requested outputs in the working directory.'
}
export function repairClass(result){
  if(result.missing?.length)return 'files'
  const text=[result.error,result.log].filter(v=>typeof v==='string').join(' ')
  if(/ModuleNotFoundError|ImportError|Cannot find (?:module|package)/i.test(text))return 'stdlib'
  if(/KeyError|IndexError|TypeError|AttributeError/i.test(text))return 'shape'
  if(/AssertionError|assertion failed/i.test(text))return 'assertion'
  if(/timeout|deadline|timed out/i.test(text))return 'time'
  if(/SyntaxError|JSONDecodeError|invalid (?:file format|csv|json)|malformed/i.test(text))return 'format'
  if(/FileNotFound|ENOENT|missing or oversized/i.test(text))return 'files'
  if(/invalid arguments|check schema/i.test(text))return 'schema'
  return 'general'
}
const reports={
  stdlib:'یک ابزار در دسترس نبود، دارم راه دیگه‌ای رو امتحان می‌کنم',
  shape:'شکل داده‌ها فرق داشت، دارم ورودی‌ها رو دوباره بررسی می‌کنم',
  assertion:'نتیجه با یکی از آزمون‌ها جور نبود، دارم علت رو پیدا می‌کنم',
  time:'این روش زمان زیادی گرفت، دنبال روش سریع‌تری می‌گردم',
  format:'قالب فایل درست نبود، دارم اصلاحش می‌کنم',
  files:'فایل کامل ساخته نشد، دارم علت رو بررسی می‌کنم',
  schema:'درخواست اجرا کامل نبود، دارم اصلاحش می‌کنم',
  general:'یک اشکال پیدا کردم، راه دیگه‌ای رو بررسی می‌کنم',
}
export const repairHint=result=>fixes[repairClass(result)]
export const programId=args=>createHash('sha256').update(JSON.stringify([args.language,args.code.trim(),args.outputs,args.pdfTitle])).digest('hex')
export function feedback(s,args,result){
  if(result.ok){
    if(s.failedCode?.length)s.events.push('اشکال مرحلهٔ قبلی برطرف شد')
    delete s.failedCode
    return result
  }
  const id=programId(args)
  s.failedCode=[...new Set([...(s.failedCode||[]),id])].slice(-4)
  s.events.push(reports[repairClass(result)])
  return {...result,retry:repairHint(result)}
}
export function localReview(s){
  if(s.screen||s.calls?.length||!s.observations?.length)return false
  const last=s.observations.at(-1)
  if(last.tool!=='workspace_run'||!last.value.ok||!last.value.checks||last.value.pdf)return false
  return s.observations.every(r=>r.tool==='workspace_run')
}
export const reviewInstruction='For a concrete error in the saved result (wrong value, omitted required file/field or violated constraint) return only FIX: followed by a brief verifiable counterexample or unmet requirement. Do not demand a new action for truncated samples or style. Otherwise return only the final reply. Do not infer errors from an omitted preview.'
export function critique(text){
  const reason=text?.trim().match(/^FIX:\s*([\s\S]{1,900})$/)?.[1]
  return reason&&!isSecret(reason)?reason:null
}

const VAGUE_DOUBT_RE =
  /^(?:شاید|احتمالاً?|مطمئن\s+نیستم|به\s+نظر\s+می[\s‌]?رسد\s+بهتر|ممکن\s+است\s+نیاز|\b(?:maybe|perhaps|not\s+sure|might\s+be\s+better|unclear\s+if)\b)/iu

/**
 * Targeted Claim-Level Review & Anti-Vague-Doubt Gate (`T063`, `contracts/evidence.md`, `HANDOFF` §4).
 *
 * - Reviewer inspects ONLY contested or under-evidenced claims (`reviewerIsNotExecutor: true`).
 * - An already-verified deterministic/tool receipt can NEVER be overturned by vague reviewer doubt;
 *   rejecting a verified result requires an explicit counter-witness (`FIX: ...` with concrete value/constraint).
 */
export function buildTargetedReviewPayload({ request, draft, claims = [], verifiedReceipts = [] }) {
  const contestedClaims = claims.filter(c => !c.hasDeterministicReceipt)
  return {
    reviewerIsNotExecutor: true,
    request: String(request || '').slice(0, 1600),
    contestedClaims,
    verifiedReceiptCount: verifiedReceipts.length,
    draft: String(draft || '').slice(0, 4000),
  }
}

export function evaluateReviewerVerdict({ reviewerText, hasVerifiedReceipt = false }) {
  const extractedFix = critique(reviewerText)
  if (!extractedFix) {
    return { action: 'accept_draft', counterEvidence: null }
  }
  const hasConcreteAnchor =
    /\d|«[^»]+»|"[^"]+"|`[^`]+`|(?:ستون|واحد|شرط|فایل|گیرنده|تاریخ|ممنوعیت|constraint|column|unit|missing)/iu.test(
      extractedFix,
    ) && !VAGUE_DOUBT_RE.test(extractedFix.trim())

  if (hasVerifiedReceipt && !hasConcreteAnchor) {
    return {
      action: 'ignore_vague_doubt_keep_verified',
      counterEvidence: null,
      ignoredDoubt: extractedFix,
    }
  }
  return {
    action: 'request_revision_with_counterevidence',
    counterEvidence: extractedFix,
  }
}
