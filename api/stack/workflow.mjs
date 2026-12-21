import {studioRunner} from '../studio/workflow.mjs'
import {z} from 'zod'
import {fail} from '../store.mjs'
import {archive} from './service.mjs'
import {buildGuide,reviewGuide,design,review,generate,assemble,reviewerInput} from './compiler.mjs'

const help=e=>e.feedback?e.message:e instanceof z.ZodError?
  e.issues.slice(0,4).map(i=>i.path.join('.')+' '+i.code).join(', '):
  'Return a single valid JSON object matching the exact contract.'
const spec=shape=>{const out=z.toJSONSchema(shape,{target:'draft-7'});delete out.$schema;return out}
export function stackRunner({ctx,ask,parse,stack,checkpoint,save,propose,guard,end,signal}){
  async function infer(s,guide,goal,shape,label){
    const p=s.project
    p.inference=true
    checkpoint(s,label)
    const result=await ask(s,[{role:'system',content:guide},{role:'user',content:JSON.stringify(goal)}],[],s.careful,spec(shape))
    guard(s)
    p.inference=false
    return parse(result)
  }
  function publishApproval(s){
    const p=s.project
    p.next='publish'
    checkpoint(s,'آزمایش‌ها تموم شد')
    return propose(s,{name:'project_publish',args:{hash:p.build},title:'برنامه رو منتشر کنم؟',
      details:{scope:'هر کسی لینک رو داشته باشه می‌تونه حساب جدا بسازه. اطلاعات هر حساب فقط برای خودشه. نسخهٔ جدید با یک پایگاه دادهٔ خالی شروع می‌شه.'}})
  }
  async function release(s){
    const p=s.project
    if(!p.publish||!p.preview||p.build!==s.pending.args.hash)fail(409,'نسخهٔ تأییدشده تغییر کرده.')
    checkpoint(s,'دارم برنامه رو روی سرور راه می‌اندازم و لینک رو امتحان می‌کنم')
    const entry=await stack.publish(s.uid,s.id,p.files,p.build,signal(s))
    try{
      guard(s)
      if(!entry||stack.get(s.uid,s.id)?.url!==entry.url)throw Error()
      p.phase='لینک آماده‌ست'
      save(s)
      return end(s,'برنامه آماده‌ست. برای شروع یک حساب تازه بساز. [باز کردن برنامه]('+entry.url+')')
    }catch(e){await stack.stop(s.uid,s.id).catch(()=>{});throw e}
  }
  function finish(s){
    const p=s.project
    if(p.publish)return publishApproval(s)
    p.phase='نسخهٔ شخصی آماده‌ست'
    save(s)
    return end(s,'برنامه رو با دو حساب و روی دو اندازهٔ صفحه آزمایش کردم. تصویر اجرا و کد کامل این نسخه رو می‌تونی از همین‌جا بگیری.')
  }
  const studio=studioRunner({ctx,checkpoint,guard,signal,finish})
  return async function run(s){
    const p=s.project
    if(!stack)fail(503,'اجرای برنامه‌های دارای حساب فعال نیست.')
    guard(s)
    if(s.pending?.name==='project_publish')return release(s)
    if(s.pending?.name==='project_start')p.approved=true
    if(!p.approved)fail(409,'تأیید شروع لازمه.')
    delete s.pending
    if(p.next==='publish'||p.next==='finish')return finish(s)
    if(p.studio)return studio(s)
    while(p.steps<64||p.next==='test'||p.next==='review'&&p.reviewed?.scope===JSON.stringify(p.requirements)){
      guard(s)
      if(p.failures>=3)fail(422,'نتیجهٔ آزمایش‌ها هنوز درست نیست. چیزی منتشر نکردم. می‌تونی از همین‌جا ادامه بدی.')
      try{
        if(p.next==='plan'){
          p.steps++
          const goal={request:s.input,preferences:s.style,feedback:p.error||undefined,lastAttempt:p.prior||undefined}
          if(p.revision)goal.previousApp=p.files['app.json']
          p.plan=await infer(s,buildGuide,goal,design,p.error?'دارم ایرادهای نسخهٔ قبلی رو برطرف می‌کنم':'دارم ساختار و قواعد برنامه رو می‌نویسم')
          const generated=generate(p.plan)
          p.next='review'
          p.requirements=reviewerInput(s.input,generated)
          s.events.push('ساخت فرم‌ها و قواعد ثبت اطلاعات')
          checkpoint(s,'دارم برای آزمون مستقل آماده می‌شم')
        }
        if(p.next==='review'){
          const scope=JSON.stringify(p.requirements)
          if(p.reviewed?.scope!==scope){
            if(p.steps>=64)fail(422,'به سقف مراحل این پروژه رسیدم.')
            p.steps++
            const answer=await infer(s,reviewGuide,p.requirements,review,'دارم مستقل از راه‌حل اول، نتیجهٔ مورد انتظار رو حساب می‌کنم')
            const validated=review.parse(answer)
            if(!validated.missing.length&&validated.cases.length)p.reviewed={scope,answer:validated}
            p.job=assemble(generate(p.plan),validated)
          }else p.job=assemble(generate(p.plan),p.reviewed.answer)
          p.next='test'
          s.events.push('آماده‌سازی مثال‌های مستقل برای آزمایش')
        }
      }catch(e){
        if(e.public&&!e.truncated)throw e
        guard(s)
        p.inference=false
        p.failures++
        p.error=help(e)
        if(p.next==='review')delete p.reviewed
        p.prior=p.plan
        p.next='plan'
        checkpoint(s,'دارم جزئیات برنامه رو دوباره بررسی می‌کنم')
        continue
      }
      checkpoint(s,'دارم بسته‌ها رو نصب می‌کنم و ورود، ذخیره و دسترسی هر حساب رو امتحان می‌کنم')
      const result=await stack.test(p.job,signal(s))
      guard(s)
      p.log=(p.log+'\n'+result.log).trim().slice(-11000)
      if(!result.ok){
        p.next='plan'
        p.error='Test failed. Check specification, examples and arithmetic independently. '+result.log.slice(-600)
        p.prior=p.plan
        p.failures++
        delete p.job
        // A repair cannot pass merely by rolling new expected values.
        // Re-use the blind examples whenever the contract is unchanged.
        checkpoint(s,'یک ایراد پیدا کردم. دارم اصلاحش می‌کنم')
        continue
      }
      p.bundle=archive(p.job,result.build).toString('base64')
      Object.assign(p,{files:p.job,build:result.build,tests:result.tests,screenshot:result.screenshot,preview:true,next:'finish',error:'',failures:0})
      for(const field of ['job','reviewed','plan','requirements','prior'])delete p[field]
      s.events.push('نصب بسته‌ها و بررسی نتیجهٔ محاسبات','آزمایش ورود و جدایی حساب‌ها','باز کردن روی موبایل و دسکتاپ و بررسی ماندگاری بعد از راه‌اندازی دوباره')
      checkpoint(s,'نتیجهٔ آزمایش‌ها رو ذخیره کردم')
      return finish(s)
    }
    fail(422,'به سقف مراحل این پروژه رسیدم.')
  }
}
