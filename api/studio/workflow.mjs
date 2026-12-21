import {z} from 'zod'
import {fail} from '../store.mjs'
import {archive} from '../stack/service.mjs'
import {studioCall} from './provider.mjs'
import {accept,promptFor} from './contract.mjs'

const phase={plan:'دارم بخش‌های برنامه و ارتباط بین داده‌ها رو طراحی می‌کنم',checks:'دارم مثال‌های مستقل برای آزمایش آماده می‌کنم',code:'دارم منطق برنامه رو با Antigravity می‌نویسم'}
export function studioRunner({ctx,checkpoint,guard,signal,finish}){
  return async s=>{
    const p=s.project
    while(p.next==='test'||p.steps<10){
      guard(s)
      if(p.next==='test'){
        checkpoint(s,'دارم نصب، ورود، محاسبات و ذخیرهٔ اطلاعات رو امتحان می‌کنم')
        const result=await ctx.stack.test(p.files,signal(s))
        guard(s)
        p.log=result.log.slice(-11000)
        if(result.ok){
          p.bundle=archive(p.files,result.build).toString('base64')
          Object.assign(p,{tests:result.tests,build:result.build,screenshot:result.screenshot,preview:true,next:'finish',error:'',failures:0})
          s.events.push('آزمون قواعد برنامه و جدایی حساب‌ها','بررسی موبایل، دسکتاپ و ماندگاری بعد از راه‌اندازی دوباره')
          checkpoint(s,'آزمایش‌های نسخهٔ نهایی موفق بودن')
          return finish(s)
        }
        // Never allow the implementation or a repair to edit the blind tests.
        p.next='code'
        p.error='Test failure. The action and output contract and independent examples are locked. Correct only the implementation. '+result.log.slice(-1700)
        s.events.push('توی آزمایش به مشکل خوردم. دارم کد رو اصلاح می‌کنم')
        checkpoint(s,'دارم علت خطا رو بررسی می‌کنم')
        if(++p.failures>=4)fail(422,'آزمون‌ها هنوز کامل قبول نشدن. نسخه رو نگه داشتم و منتشر نکردم.')
        continue
      }
      const step=p.next
      if(!Object.hasOwn(phase,step))fail(409,'مرحلهٔ پروژه معتبر نیست.')
      p.steps++
      p.inference=true
      checkpoint(s,phase[step])
      const answer=await studioCall(ctx,s,promptFor(s),signal(s))
      guard(s)
      p.inference=false
      try{
        accept(p,answer.content)
        p.invalid=0
        s.events.push(({plan:'طراحی فرم‌ها و ارتباط داده‌ها',checks:'ثبت آزمون‌ها پیش از نوشتن کد',code:'دریافت ماژول‌های برنامه'})[step])
      }catch(e){
        p.error=e instanceof z.ZodError?e.issues.slice(0,5).map(v=>v.path.join('.')+' '+v.message.slice(0,130)).join('; '):e.message.slice(0,420)
        p.invalid=(p.invalid||0)+1
        if(p.invalid>=3){
          p.invalid=0
          checkpoint(s,'قالب پاسخ‌ها با برنامه هماهنگ نبود')
          fail(422,'سه پاسخ متوالی قابل استفاده نبود. برای حفظ سهمیه متوقف شدم.')
        }
        s.events.push('پاسخ کامل نبود. دارم دوباره بررسی می‌کنم')
      }
      checkpoint(s,'پیشرفت پروژه ذخیره شد')
    }
    p.capped=true
    checkpoint(s,'تعداد تلاش‌ها به سقف رسید')
    fail(422,'نسخهٔ قابل تأیید آماده نشد. برنامه رو منتشر نکردم.')
  }
}
