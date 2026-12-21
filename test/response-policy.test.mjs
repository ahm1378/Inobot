import {test} from 'node:test'
import assert from 'node:assert/strict'
import {adviceOnly,handoffFailure} from '../api/response-policy.mjs'

const handback='بسیار عالی. من دسترسی به فایل‌های محلیِ تو ندارم، کافیست این پرامپتی که در ادامه می‌آورم را دقیقاً در محیط کاری (آنتیگرویتی) خودت کپی کنی.\n\n**پرامپت برای اجرا:**\n«یک لندینگ‌پیج کامل بساز.»'
const work='ببین با آنتی‌گرویتی مکم یک لندینگ‌پیج بساز و تست کن'
const authoring='فقط یه پرامپت برای ساخت وب سایت بنویس تا خودم بدم به آنتی‌گراویتی'
const steer=(a,b)=>a+'\n\nتغییر مسیر از این مرحله به بعد — '+b

test('prompt as deliverable, instructions, negative requests and critique do not start an implicit job',()=>{
  for(const input of [
    authoring,'پرامپتشو بنویس','لطفاً یه پرامپت برای آنتی گرویتی بهم بده','فقط پرامپت رو بنویس، اجرا نکن',
    'یه پرامپت بده که به آنتی گرویتی بگو لندینگ بساز','يك پرامپت براي ساخت وب سايت بنويس',
    'متن زیر رو تبدیل به پرامپت کن برای ساخت لندینگ','پرومپت برای سایت بنویس',
    'پرامپتی بنویس با این متن: به آنتی گراویتی بگو یه صفحه وب بساز',
    'بگو چطور به آنتی‌گرویتی بگم لندینگ بسازه؟','چجوری این رو با AGY اجرا کنم؟',
    'مراحل ساخت وب اپ رو توضیح بده','یه راهنمای ساخت وب سایت بنویس',
    'به آنتی گرویتی نده، فعلا فقط نظر بده','لندینگ نساز','پروژه رو اجرا نکن',
    'ببین خیلی بده این چه جوابیه برا من فرستاده\n'+handback,
    'این جواب رو نقد کن «به آنتی‌گراویتی بگو یک سایت بساز»',
    '«به آنتی گرویتی بگو که یه وب اپ بساز» نظرت چیه؟',
    '«به آنتی‌گرویتی بگو سایت بساز»','این متن رو «به آنتی گرویتی بگو سایت بساز» برام ترجمه کن',
    'Write a prompt to build a website','Please produce a prompt I can paste in Antigravity',
    'Write me a prompt to pass to Antigravity',
    'Can you write a copy-ready prompt for AGY?','Prompt only: build this with Antigravity.',
    'Review this reply: “Ask Antigravity to build a landing page”',
    'Tell me how to use Antigravity to build a landing page',
    'Write step-by-step instructions for creating an app','Do not build a website, just explain.',
  ]){
    assert.equal(adviceOnly(input),true,input)
    assert.equal(handoffFailure(input,handback),false,input)
  }
})

test('using a prompt as an input or a means of delegation is real work',()=>{
  for(const input of [
    work,'به آنتی‌گراویتی بگو این پرامپت رو اجرا کن','خودت بهش پرامپت بده و پیگیری کن',
    'یه پرامپت به آنتی گراویتی بده که یه وب اپ بسازه','اول پرامپت بنویس بعد خودت بفرست به Antigravity',
    'پرامپت خودت رو بساز و بفرست برای آنتی گراویتی','از این پرامپت برای ساخت وب سایت استفاده کن',
    'ببین میتونی اینو بدی به آنتی‌گرویتی کد بزنه؟','اینو بسپر به آنتی گراویتی',
    'یه سایت بساز برای تبلیغ این prompt','Write a landing page for me with Antigravity',
    'این پرامپت رو روی مکم اجرا کن: یه گزارش بساز','خودت پیگیری کن و خروجی رو بده',
    'از این پرامپت استفاده کن و خودت بساز','پرامپت نمی‌خوام، خودت با آنتی گرویتی اجراش کن',
    'یه وب سایت بساز که پرامپت تولید کنه','یه اپ پرامپت ساز بساز',
    'با آنتی‌گرویتی بساز ولی دیپلوی نکن','به AGY بگو این کد رو تست کن، مثلاً ورودی خالی رو هم بذار',
    'برام یه خروجی بساز «اجرا نکن» رو هم بذار توی عنوان',
    'Use AGY to build a landing page from this prompt','Write a prompt and send it to Antigravity',
    'Execute the following prompt: write an app','Can you ask Antigravity to build a landing page?',
    'Build a prompt generator app','Build me a website but don’t deploy it.',
    '/agy build a web app',
  ]){
    assert.equal(adviceOnly(input),false,input)
    assert.equal(handoffFailure(input,handback),true,input)
  }
})

test('a pasted handoff cannot be substituted for an action',()=>{
  for(const reply of [
    handback,'این پرامپت رو توی محیط خودت کپی کن','خودت مستقیماً این کد را در محیطت اجرا کن',
    'این متن را وارد آنتی‌گراویتی کن','کافیه این پرامپت رو به آنتی گرویتی بدی',
    'تو خودت پای سیستمت پرامپت رو بزن','این متن رو بذار داخل آنتی‌گرویتی',
    'توی ترمینال خودت دستور زیر رو وارد کن','این پیام را در محیط کاری خودتان وارد کنید.',
    'Copy and paste this prompt into Antigravity.','Paste the following into your IDE:',
    'Please run it yourself.', 'Run the following command in your terminal.',
  ])assert.equal(handoffFailure(work,reply),true,reply)
})

test('genuine blockers, completed work and optional reproduction instructions remain visible',()=>{
  for(const reply of [
    'کد آماده شد و چهار آزمون گذشت.','برای ادامه کد ورود را فقط در پنجرهٔ خود مک وارد کن.',
    'برای شروع خودت کد ۶ رقمی را وارد کن','این کد رو توی صفحه ورود وارد کن',
    'پروژه رو ساختم و تست‌ها موفق شدن. برای دیدن خروجی، دستور زیر رو اجرا کن',
    'Enter this code on the login page',
    'به مک وصلم. کدوم پوشه رو باید باز کنم؟','قبل از شروع، درخواست رو تو همین چت تأیید کن.',
    'لازم نیست خودت این کد رو اجرا کنی. خروجی توی همین پیام هست.',
    'نتیجه رو در فایل ضمیمه گذاشتم. اگر خواستی این دستور رو اجرا کن.',
    'مراحل تست رو هم نوشتم. برای اجرای مجدد دستور زیر رو کپی کن.',
    'فایل آماده است. توی متن دکمه نوشتم «این پرامپت رو اجرا کن».',
    'Built and tested. To reproduce locally, run this command.',
    'Build passed. You do not need to copy this prompt.',
    'Please approve the current step.','Sign in on your Mac to continue.',
  ])assert.equal(handoffFailure(work,reply),false,reply)
  for(const input of ['سلام','خوبی؟','آنتی گرویتی وصله؟',null,{},''])
    assert.equal(handoffFailure(input,handback),false)
  for(const content of [undefined,null,{},'','   '])assert.equal(handoffFailure(work,content),false)
})

test('latest user steering supersedes earlier goals and pasted commands',()=>{
  const stop=steer(work,authoring)
  assert.equal(adviceOnly(stop),true)
  assert.equal(handoffFailure(stop,handback),false)
  const go=steer(stop,'حالا خودت بده به Antigravity و تست کن')
  assert.equal(adviceOnly(go),false)
  assert.equal(handoffFailure(go,handback),true)
  assert.equal(adviceOnly(steer(go,'دست نگه دار')),true)
})
