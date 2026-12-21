// A skill runs only in Forge. No uploaded script is evaluated by the API.
// The private payload is never part of a candidate's prompt or test files.
import {isDeepStrictEqual as same} from 'node:util'
import {createHash,randomUUID} from 'node:crypto'
import {codeSpec,codeCheck,skillWitness} from './world-code.mjs'
import {publicCall,observe,digestSuite,disagreement} from './world-verify.mjs'
import {validFiles} from './forge.mjs'
import {exactJSON} from './parallel-json.mjs'
import {
  parseSkillCsv,
  parseSkillJson,
  diagnoseCompatibility,
  projectWithDetails,
  formatSkillCsv,
} from './skill-data.mjs'
import {fail} from './store.mjs'
import {sensitive} from '../devices/coding-contract.mjs'

const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const jsonInput='input.json',csvInput='input.csv',output='result.json',csvOutput='result.csv'
const invalid=(msg='یک فایل input.json یا input.csv با دادهٔ معتبر و بدون رمز بفرست. ساختار داده رو هم بررسی کن.')=>fail(400,msg)
const unclear=()=>fail(422,'دو اجرای مستقل نتیجهٔ یکسان و قابل تکرار ندادن. خروجی قطعی تحویل ندادم. مثال‌های بیشتری برای حالت‌های خاص اضافه کن.')
const format=n=>n.toLocaleString('fa-IR')

export function prepareSkill(files,goal,repeat,evolveMode){
  validFiles(files)
  const hasJson=Object.hasOwn(files,jsonInput),hasCsv=Object.hasOwn(files,csvInput)
  if(hasJson===hasCsv)invalid()
  const inputFile=hasCsv?csvInput:jsonInput
  let data
  try{
    data=hasCsv?parseSkillCsv(files[csvInput]):parseSkillJson(files[jsonInput])
    if(!data||typeof data!=='object'||sensitive(JSON.stringify(data))||/"(?:__proto__|constructor|prototype)"\s*:/.test(JSON.stringify(data)))invalid()
  }catch(e){
    if(e?.status)throw e
    invalid(hasCsv&&e instanceof SyntaxError?e.message:undefined)
  }
  const source={...files}
  delete source[inputFile]
  const fileMeta=hasCsv?{inputFile:csvInput}:{}
  if(repeat&&evolveMode!=='upgrade'){
    if(Object.keys(source).length)invalid()
    const diag=diagnoseCompatibility(repeat.data,data)
    if(diag.status==='exact')return {data,spec:codeSpec({files:repeat.spec.files}),...fileMeta}
    if(evolveMode==='ignore_extra'&&diag.status==='superset'){
      const projectedInfo=projectWithDetails(repeat.data,data)
      if(!projectedInfo||diagnoseCompatibility(repeat.data,projectedInfo.data).status!=='exact')invalid()
      return {data:projectedInfo.data,spec:codeSpec({files:repeat.spec.files}),projected:true,droppedFields:projectedInfo.droppedFields,...fileMeta}
    }
    const detail=diag.diffs.join(' · ')
    invalid('ساختار دادهٔ جدید با مهارت ذخیره‌شده تفاوت دارد: '+detail+
      (diag.status==='superset'?' می‌توانی ستون‌های جدید را نادیده بگیری یا مهارت را به نسخهٔ جدید ارتقا بدهی.':' برای پشتیبانی از این ساختار، مهارت را به نسخهٔ جدید ارتقا بده.'))
  }
  if(Object.keys(source).some(n=>[output,csvOutput,jsonInput,csvInput,'world_inputs.json'].includes(n.toLowerCase())))invalid()
  if(repeat&&evolveMode==='upgrade'){
    const priorPrimary=repeat.skillProof?.primary
    const priorEditable=repeat.spec?.editable||[]
    if(priorEditable.length===1&&priorPrimary?.[priorEditable[0]]&&Object.hasOwn(source,priorEditable[0])&&
       /export\s+function\s+report\s*\(\s*input\s*\)\s*\{\s*return\s+null\s*\}/.test(source[priorEditable[0]])){
      source[priorEditable[0]]=priorPrimary[priorEditable[0]]
    }
  }
  const spec=codeSpec({files:source})
  const entry=publicCall(spec,goal)
  if(!entry||entry.args.length!==1)fail(400,'نام تابع تک‌ورودی رو با اسم آرگومانش مثل report(input) توی درخواست بنویس.')
  return {data,spec,...fileMeta}
}

export function prepareLiveSkill(files,goal,repeat,evolveMode){
  const source=files===undefined?{}:files
  if(repeat&&evolveMode!=='upgrade'){
    if(!source||typeof source!=='object'||Array.isArray(source)||Object.keys(source).length)
      invalid('در تکرار مهارت وب یا جیمیل فایل کد ارسال نکن؛ فقط نشانی صفحه یا جست‌وجوی جیمیل را مشخص کن.')
    return {spec:codeSpec({files:repeat.spec.files})}
  }
  validFiles(source)
  if(Object.keys(source).some(n=>[output,csvOutput,jsonInput,csvInput,'world_inputs.json'].includes(n.toLowerCase())))invalid()
  const nextSource={...source}
  if(repeat&&evolveMode==='upgrade'){
    const priorPrimary=repeat.skillProof?.primary
    const priorEditable=repeat.spec?.editable||[]
    if(priorEditable.length===1&&priorPrimary?.[priorEditable[0]]&&Object.hasOwn(nextSource,priorEditable[0])&&
       /export\s+function\s+report\s*\(\s*input\s*\)\s*\{\s*return\s+null\s*\}/.test(nextSource[priorEditable[0]])){
      nextSource[priorEditable[0]]=priorPrimary[priorEditable[0]]
    }
  }
  const spec=codeSpec({files:nextSource})
  const entry=publicCall(spec,goal)
  if(!entry||entry.args.length!==1)fail(400,'نام تابع تک‌ورودی رو با اسم آرگومانش مثل report(input) توی درخواست بنویس.')
  return {spec}
}

export function trustedSkill(p,goal){
  const k=p.skillProof,plan=p.verificationPlan
  if(p.world?.skill!=='ready'||k?.version!==1||!plan||!p.world.checks||!p.days?.[0]?.evidence?.skill)return false
  if(k.revision!==undefined&&(!Number.isSafeInteger(k.revision)||k.revision<2||typeof k.previousTurn!=='string'))return false
  const proof=p.days[0].evidence
  if(proof.skill.result!==k.winner||proof.skill.checks!==p.world.checks||proof.skill.regressions!==plan.cases?.length||
    proof.skill.replayed!==false)return false
  if(Object.hasOwn(p.files,csvOutput)){
    try{if(p.files[csvOutput]!==formatSkillCsv(exactJSON(p.files[output])))return false}
    catch{return false}
  }
  const allowed=new Set([...Object.keys(k.primary),output,...(Object.hasOwn(p.files,csvOutput)?[csvOutput]:[])])
  if(Object.keys(p.files).some(n=>!allowed.has(n)))return false
  return sha(p.files)===p.resultHash&&sha(k)===proof.skill.digest&&digestSuite(plan)===proof.verification?.digest&&
    k.contract===sha([goal,p.spec.files,p.data,plan])&&k.winner===sha(p.files[output])&&
    Object.entries(k.primary).every(([name,text])=>p.files[name]===text)
}

export async function executeSkill({spec,goal,data,trained,old,evolvedFrom,projected=false,droppedFields=[],forge,signal,active,progress,ask,canRequest=()=>true}){
  const repeat=!!old
  const plan=repeat?old.verificationPlan:trained.plan
  const target=publicCall(spec,goal)
  if(!target||target.args.length!==1||target.file!==plan?.file||target.fn!==plan.fn||
     !plan.cases?.length||plan.cases.some(c=>c.args.length!==1))unclear()
  const primary=repeat?old.skillProof.primary:trained.files
  const sourceId=files=>sha(spec.editable.map(n=>files[n].replace(/\s+/gu,' ').trim()))
  const baseId=sourceId(primary)
  const snapshots=repeat?[old.skillProof.other]:(trained.alternatives||[])
  const query={...plan,cases:[...(repeat?[{args:[old.data]}]:[]),{args:[data]}]}
  const check=async(files,test=true)=>{
    active()
    const valid=codeSpec({files})
    if(!same(Object.keys(valid.files),Object.keys(spec.files))||
      Object.keys(spec.files).some(n=>!spec.editable.includes(n)&&files[n]!==spec.files[n]))unclear()
    if(test){
      const tests=await codeCheck({files,forge,signal})
      active()
      if(!tests.ok||tests.total!==(repeat?old.world.checks:trained.checks))return
    }
    const regress=await observe({spec,files,plan,forge,active})
    if(!regress||disagreement(plan,regress).length)return
    const values=await observe({spec,files,plan:query,forge,active,replay:true})
    if(!values||repeat&&!same(values[0],exactJSON(old.files[output])))return
    return values
  }
  progress(repeat?'دارم مهارت رو با مثال‌های قبلی و دادهٔ تازه می‌سنجم.':
    evolvedFrom?'دارم نسخهٔ ارتقایافتهٔ مهارت رو روی دادهٔ جدید مقایسه می‌کنم.':'دارم نتیجهٔ دو روش رو روی دادهٔ اصلی مقایسه می‌کنم.')
  const actual=await check(primary,repeat)
  if(!actual)unclear()
  const seen=new Set([baseId])
  let other
  for(let i=0;i<snapshots.length+(repeat?0:2);i++){
    active()
    if(i>=snapshots.length&&!canRequest())break
    const files=i<snapshots.length?snapshots[i]:await skillWitness(spec,goal,ask,i>snapshots.length)
    if(!files||seen.has(sourceId(files)))continue
    seen.add(sourceId(files))
    const witness=await check(files)
    if(!witness)continue
    if(!same(witness,actual))unclear()
    other=files
    break
  }
  if(!other)unclear()
  // Separate, uncached container for the single fresh input. This also
  // catches implementations that depend on the position of a previous row.
  const final=await observe({spec,files:primary,plan:{...query,cases:[{args:[data]}]},forge,active,replay:true})
  active()
  if(!final||!same(final[0],actual.at(-1)))unclear()
  const text=JSON.stringify(final[0],null,2)+'\n'
  const csv=formatSkillCsv(final[0])
  const files=validFiles({...primary,[output]:text,...(csv?{[csvOutput]:csv}:{})})
  const checks=repeat?old.world.checks:trained.checks
  const revisionMeta=evolvedFrom?{revision:(evolvedFrom.revision||1)+1,previousTurn:evolvedFrom.turn}:{}
  const proof=repeat?null:{version:1,contract:sha([goal,spec.files,data,plan]),primary,other,winner:sha(text),...revisionMeta}
  const skill={digest:sha(proof||old.skillProof),result:sha(text),replayed:repeat,checks,regressions:plan.cases.length}
  const outputs=csv?'result.json و result.csv':'result.json'
  const droppedNote=projected?(droppedFields.length?' (ستون‌های اضافه نادیده گرفته شدن: '+droppedFields.join('، ')+')':' (ستون‌های اضافه نادیده گرفته شدن)'):''
  const answer=(repeat?
      'با دادهٔ جدید اجرا کردم'+droppedNote+'. درخواستی به مدل نفرستادم. ':
      (evolvedFrom?'نسخهٔ '+format(revisionMeta.revision)+' مهارت ساخته شد و ':'')+'نتیجه رو در '+outputs+' گذاشتم. ')+
    'دو برنامه روی این داده به یک جواب رسیدن. '+format(checks)+' آزمون پروژه و '+format(plan.cases.length)+' ورودی جداگانه رو بررسی کردم.'+
    (repeat?' جواب دادهٔ قبلی هم دوباره تأیید شد.':' اگر نتیجه درسته، این مهارت رو نگه دار.')
  return {files,answer,checks,lanes:trained?.lanes||[],method:trained?.method||old.world.method,proof,plan,
    evidence:{...(trained?.evidence||{verification:{digest:digestSuite(plan)}}),skill}}
}

// A transport-level 429 is explicitly rejected before generation. Never
// retry a response whose cost, delivery or execution is unknown.
export async function askSkillStep({send,pause,now=Date.now,active,reserve}){
  for(let n=0;;n++){
    active()
    try{return await send()}
    catch(e){
      active()
      if(n>=2||e.status!==429||e.rejected!==true||e.priced||!Number.isFinite(e.retryAt??0))throw e
      const wait=Math.max((e.retryAt||0)-now(),[5000,15000][n])
      if(wait>60000)throw e
      await pause(wait)
      active()
      if(!reserve())throw e
    }
  }
}

/**
 * Counterexample-Gated & Quarantine-Capable Learned Pattern Registry (`T071`, `contracts/evidence.md`).
 *
 * - Requires >= 1 positive example AND >= 2 negative counter-examples before `eligibleForAutoUse === true`.
 * - Immediately quarantines any pattern on execution failure with one-click rollback/disable/delete.
 * - Never persists `temporaryOverride` (`turn_only`) or leaks patterns across domains.
 */
export function createLearnedPatternRegistry(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS intelligence_learned_patterns (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      domain TEXT NOT NULL,
      title TEXT NOT NULL,
      source_turn TEXT,
      positive_json TEXT NOT NULL,
      negative_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('draft_needs_counterexamples','active','quarantined','disabled')),
      quarantine_reason TEXT,
      runs INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_intel_patterns_uid_domain ON intelligence_learned_patterns(uid, domain, status);
  `)

  function hydrate(row) {
    if (!row) return null
    const positiveExamples = JSON.parse(row.positive_json || '[]')
    const negativeCounterExamples = JSON.parse(row.negative_json || '[]')
    return {
      id: row.id,
      uid: row.uid,
      domain: row.domain,
      title: row.title,
      sourceTurn: row.source_turn,
      positiveExamples,
      negativeCounterExamples,
      status: row.status,
      quarantineReason: row.quarantine_reason,
      runs: row.runs,
      eligibleForAutoUse:
        row.status === 'active' && positiveExamples.length >= 1 && negativeCounterExamples.length >= 2,
      persistedTemporaryOverride: null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function registerPattern(
    uid,
    {
      domain = 'general',
      title,
      sourceTurn = null,
      positiveExamples = [],
      negativeCounterExamples = [],
      temporaryOverride = null,
    },
  ) {
    if (!uid || !title?.trim()) fail(400, 'عنوان الگوی یادگرفته‌شده الزامی است.')
    const pos = (positiveExamples || []).map(s => String(s).trim()).filter(Boolean)
    const neg = (negativeCounterExamples || []).map(s => String(s).trim()).filter(Boolean)
    const meetsVerificationGate = pos.length >= 1 && neg.length >= 2
    const status = meetsVerificationGate ? 'active' : 'draft_needs_counterexamples'
    const id = `lpat_${randomUUID()}`
    const ts = now()

    // Note: `temporaryOverride` is deliberately NOT persisted to SQLite (`T071`: temporary overrides must never leak)!
    void temporaryOverride

    run(
      `INSERT INTO intelligence_learned_patterns (
        id, uid, domain, title, source_turn, positive_json, negative_json, status, quarantine_reason, runs, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      id,
      uid,
      String(domain || 'general').slice(0, 60),
      String(title).trim().slice(0, 160),
      sourceTurn || null,
      JSON.stringify(pos),
      JSON.stringify(neg),
      status,
      ts,
      ts,
    )
    return hydrate(get('SELECT * FROM intelligence_learned_patterns WHERE id = ?', id))
  }

  function reportExecutionOutcome(uid, id, { ok, error = '' } = {}) {
    const row = get('SELECT * FROM intelligence_learned_patterns WHERE id = ? AND uid = ?', id, uid)
    if (!row) fail(404, 'الگو پیدا نشد.')
    const ts = now()
    if (ok === true) {
      run(
        'UPDATE intelligence_learned_patterns SET runs = runs + 1, updated_at = ? WHERE id = ? AND uid = ?',
        ts,
        id,
        uid,
      )
    } else {
      run(
        `UPDATE intelligence_learned_patterns
         SET status = 'quarantined', quarantine_reason = ?, updated_at = ?
         WHERE id = ? AND uid = ?`,
        String(error || 'خطا در اجرای الگو').slice(0, 240),
        ts,
        id,
        uid,
      )
    }
    return hydrate(get('SELECT * FROM intelligence_learned_patterns WHERE id = ? AND uid = ?', id, uid))
  }

  function getActivePatternsForDomain(uid, domain) {
    return all(
      `SELECT * FROM intelligence_learned_patterns
       WHERE uid = ? AND domain = ? AND status = 'active'
       ORDER BY updated_at DESC`,
      uid,
      String(domain || 'general'),
    ).map(hydrate)
  }

  function listPatterns(uid) {
    return all(
      'SELECT * FROM intelligence_learned_patterns WHERE uid = ? ORDER BY updated_at DESC LIMIT 50',
      uid,
    ).map(hydrate)
  }

  function updatePattern(uid, id, patch = {}) {
    const row = get('SELECT * FROM intelligence_learned_patterns WHERE id = ? AND uid = ?', id, uid)
    if (!row) fail(404, 'الگوی ذخیره‌شده پیدا نشد.')
    if (patch.delete === true) {
      run('DELETE FROM intelligence_learned_patterns WHERE id = ? AND uid = ?', id, uid)
      return { deleted: true, id }
    }
    const hydrated = hydrate(row)
    const nextTitle = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 160) : row.title
    let nextStatus = row.status
    if (patch.disabled === true) nextStatus = 'disabled'
    else if (patch.disabled === false) {
      nextStatus =
        hydrated.positiveExamples.length >= 1 && hydrated.negativeCounterExamples.length >= 2
          ? 'active'
          : 'draft_needs_counterexamples'
    }
    run(
      `UPDATE intelligence_learned_patterns
       SET title = ?, status = ?, quarantine_reason = CASE WHEN ? = 'active' THEN NULL ELSE quarantine_reason END, updated_at = ?
       WHERE id = ? AND uid = ?`,
      nextTitle,
      nextStatus,
      nextStatus,
      now(),
      id,
      uid,
    )
    return hydrate(get('SELECT * FROM intelligence_learned_patterns WHERE id = ? AND uid = ?', id, uid))
  }

  return {
    registerPattern,
    reportExecutionOutcome,
    getActivePatternsForDomain,
    listPatterns,
    updatePattern,
  }
}
