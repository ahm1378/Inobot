// Evaluate artifacts outside the application. Only prompt goes to the chat.
import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'

const list=(n,f)=>Array.from({length:n},(_,i)=>f(i))
function random(key){
  let x=createHash('sha256').update(key).digest().readUInt32LE()
  const int=(lo,hi)=>{
    x=(Math.imul(x,1664525)+1013904223)>>>0
    return lo+Math.floor(x/2**32*(hi-lo+1))
  }
  const shuffle=arr=>{
    const a=arr.slice()
    for(let i=a.length-1;i>0;i--){
      const k=int(0,i)
      ;[a[i],a[k]]=[a[k],a[i]]
    }
    return a
  }
  return {int,shuffle}
}

// All IDs and any tie-breaking strings are ASCII. No locale-sensitive order.
function studio({int}){
  const events=list(18,i=>{
    const start=int(0,40)
    return [String.fromCharCode(65+i),start,start+int(2,10),int(0,2),int(3,18)]
  })
  let revenue=0,ways=0,order=''
  const sorted=events.slice().sort((a,b)=>a[1]-b[1])
  function visit(next,end,genre,sum,seq){
    if(sum>revenue){revenue=sum;ways=1;order=seq}
    else if(sum===revenue){ways++;if(seq<order)order=seq}
    for(let i=next;i<sorted.length;i++){
      const [id,s,e,g,value]=sorted[i]
      if(s>=end+(genre===g?0:3))visit(i+1,e,g,sum+value,seq+id)
    }
  }
  visit(0,-3,null,0,'')
  return [events,
    'برای تنها استودیوی من از بین رزروهای [حرف شناسه، آغاز، پایان، سبک، درآمد] برنامه‌ای با بیشترین درآمد بچین. زمان‌ها دقیقه‌اند. رزرو بعدی اگر سبک عوض شود باید حداقل سه دقیقه بعد از پایان قبلی آغاز شود، وگرنه شروع در لحظهٔ پایان هم مجاز است. قبل از اولین رزرو فاصله لازم نیست. خروجی شامل revenue درآمد بهینه، ways تعداد برنامه‌های متفاوت با این درآمد و order رشتهٔ حروف رزروهای منتخب به ترتیب زمان و بدون جداکننده باشد. بین جواب‌های بهینه کوچک‌ترین رشته در ترتیب الفبایی انگلیسی را بردار.',
    {revenue,ways,order}]
}

function invoices({int,shuffle}){
  const all=[]
  for(let id=101;id<=116;id++){
    const final=int(1,id<=106?2:3)
    for(let v=1;v<=final;v++){
      const shop=['A','B','C'][int(0,2)]
      const op=id===103?'void':id===109?'refund':['pay','pay','pay','refund','void'][int(0,4)]
      const price=id===114||int(0,10)===0?'?':String(int(300,6000))
      all.push([id,v,shop,id===114?'pay':op,price])
    }
  }
  const lines=shuffle([...all,...shuffle(all).slice(0,4)])
  const totals={A:0,B:0,C:0},bad=[],voided=[]
  for(const [id,,shop,op,p] of new Map(all.map(row=>[row[0],row])).values()){
    if(op==='void')voided.push(id)
    else if(p==='?')bad.push(id)
    else totals[shop]+=Number(p)*(op==='pay'?1:-1)
  }
  return [lines,
    'تسویهٔ فروشگاه‌ها را از لاگ به‌هم‌ریخته درآور. هر ردیف [شناسهٔ عددی، نسخه، فروشگاه، نوع، مبلغ متنی] است. برای هر شناسه فقط بالاترین نسخه را یک بار حساب کن، حتی اگر فروشگاه عوض شده یا سطر تکراری باشد. اول void را کاملاً کنار بگذار. سپس مبلغ نامعلوم «?» را بدون بازگشت به نسخهٔ قبلی رد کن. pay و refund به ترتیب مثبت و منفی‌اند. خروجی شامل totals شیء خالص مبلغ برای هر سه کلید A و B و C حتی با مقدار صفر، bad آرایهٔ شناسه‌های ردشده به خاطر مبلغ و voided آرایهٔ شناسه‌های باطل باشد. هر دو آرایه صعودی باشند.',
    {totals,bad,voided}]
}

const neighbors=[[1,0],[-1,0],[0,1],[0,-1]]
function rescue({int}){
  const w=12,h=10
  // A solid middle wall forces use of the one breach. Staggered gates
  // on either side require backtracking, while open strips ensure a route.
  const low=int(5,9),high=int(0,4)
  const grid=list(h,y=>list(w,x=>{
    if(x===5)return '#'
    if(x===3)return y===low?'.':'#'
    if(x===8)return y===high?'.':'#'
    if(x===0||x===4||x===6||x===11)return '.'
    if((x<3&&y===low)||(x>6&&y===high))return '.'
    return int(1,10)>3?'.':'#'
  }).join(''))
  const queue=[[0,0,0]]
  const key=(x,y,k)=>(y*w+x)*2+k
  const dist=[0],count=[1]
  for(const [x,y,k] of queue){
    for(const [dx,dy] of neighbors){
      const a=x+dx,b=y+dy
      if(a<0||b<0||a>=w||b>=h)continue
      const used=k+Number(grid[b][a]==='#')
      if(used>1)continue
      const i=key(x,y,k),j=key(a,b,used)
      if(dist[j]===undefined){
        queue.push([a,b,used]);dist[j]=dist[i]+1;count[j]=0
      }
      if(dist[j]===dist[i]+1)count[j]+=count[i]
    }
  }
  const i=key(w-1,h-1,1)
  return [grid,
    'در این نقشه از گوشهٔ بالا سمت چپ به پایین سمت راست برو. در هر قدم یک خانه افقی یا عمودی حرکت کن. نقطه آزاد است و در تمام مسیر فقط یک بار اجازهٔ ورود به خانهٔ # داری. ورود به مانع هم یک قدم هزینه دارد و پس از آن می‌توانی به خانهٔ آزاد بروی. طول کوتاه‌ترین راه را به تعداد قدم‌ها در steps و تعداد دقیق مسیرهای با این طول را در paths بده. دو مسیر وقتی متفاوت‌اند که توالی خانه‌هایشان متفاوت باشد.',
    {steps:dist[i],paths:count[i]}]
}

function roster({int,shuffle}){
  const n=8
  const matrix=shuffle(list(n,r=>list(n,c=>r!==c&&int(1,10)<4?null:int(1,9))))
  let cost=Infinity,count=0,workers
  function match(row,used,total,ids){
    if(total>cost)return
    if(row===n){
      if(total<cost){cost=total;count=0;workers=ids}
      count++
      return
    }
    matrix[row].forEach((value,i)=>{
      if(value!==null&&!(used&(1<<i)))match(row+1,used|(1<<i),total+value,[...ids,i+1])
    })
  }
  match(0,0,0,[])
  return [matrix,
    'هشت شیفت را به هشت نفر بده. هر نفر دقیقاً یک شیفت و هر شیفت فقط یک نفر. سطرهای ماتریس به ترتیب شیفت و ستون‌ها به ترتیب افراد شمارهٔ ۱ تا ۸ هستند. عدد هزینه است و null یعنی ممنوع. در خروجی cost کمترین هزینهٔ کل، count تعداد تخصیص‌های با همین کمترین هزینه و workers آرایهٔ شمارهٔ افراد به ترتیب شیفت باشد. در تساوی هزینه برای اولین شیفت با فرد متفاوت، شمارهٔ کمتر را ترجیح بده.',
    {cost,count,workers}]
}

function outage({int,shuffle}){
  const service=['A','B','C','D']
  const rows=list(22,i=>{
    const start=int(0,210)
    return [service[i%4],start,start+int(4,38)]
  })
  const intervals=shuffle([...rows,...rows.slice(0,3)])
  let affected=0,multi=0,longest=0,run=0
  for(let t=0;t<250;t++){
    const total=service.filter(s=>rows.some(([g,a,b])=>g===s&&a<=t&&t<b)).length
    if(total>=1)affected++
    if(total>=2)multi++
    run=total>=2?run+1:0
    longest=Math.max(longest,run)
  }
  return [intervals,
    'گزارش قطعی‌ها را تمیز کن. هر سه‌تایی [نام سرویس، دقیقهٔ آغاز، دقیقهٔ پایان] است. آغاز جزو قطعی است و پایان خارج آن. گزارش تکراری و هم‌پوشان برای یک سرویس داریم. خروجی شامل affected کل دقایق با حداقل یک سرویس قطع، multi کل دقایق با دست‌کم دو سرویس متفاوت قطع و longest طول بلندترین بازهٔ پیوسته با حداقل دو سرویس متفاوت قطع باشد. اگر نام این سرویس‌ها در میانه عوض شد ولی شرط برقرار ماند، بازه قطع نمی‌شود.',
    {affected,multi,longest}]
}

function mosaic({int}){
  const rows=list(11,()=>list(14,()=>int(0,9)<5?'X':'.').join(''))
  let pieces=0,largest=0,border=0
  const seen=new Set()
  for(let r=0;r<rows.length;r++)for(let c=0;c<rows[r].length;c++){
    if(rows[r][c]!== 'X'||seen.has(r*14+c))continue
    pieces++
    const queue=[[r,c]]
    seen.add(r*14+c)
    for(const [y,x] of queue)for(const [dy,dx] of neighbors){
      const a=y+dy,b=x+dx
      if(rows[a]?.[b]!=='X'){border++;continue}
      const i=a*14+b
      if(!seen.has(i)){seen.add(i);queue.push([a,b])}
    }
    largest=Math.max(largest,queue.length)
  }
  return [rows,
    'می‌خواهم تکه‌های یک شابلون را برش بزنم. X خانهٔ پر و نقطه فضای خالی است. فقط همسایگی از ضلع اتصال محسوب می‌شود. در خروجی pieces تعداد قطعات مجزا، largest مساحت بزرگ‌ترین قطعه به تعداد خانه و border مجموع محیط تمام قطعه‌ها به ضلع واحد را بنویس. لبه‌های مجاور فضای خالی داخل حفره‌ها و بیرون صفحه هم در محیط حساب می‌شوند.',
    {pieces,largest,border}]
}

function factory({int,shuffle}){
  const n=9
  const stock=list(n,()=>int(0,8))
  const batch=list(n,()=>int(2,7))
  const demand=list(n,i=>i===0?int(9,17):int(0,4))
  const recipe=shuffle(list(n-3,i=>shuffle([i+1,i+2,i+3]).slice(0,int(2,3))
    .map(j=>[i,j,int(1,4)])).flat())
  const required=demand.slice(),lots=[],left=[]
  for(let i=0;i<n;i++){
    lots[i]=Math.ceil(Math.max(0,required[i]-stock[i])/batch[i])
    const made=lots[i]*batch[i]
    left[i]=stock[i]+made-required[i]
    for(const [parent,child,units] of recipe)if(parent===i)required[child]+=made*units
  }
  return [{stock,batch,demand,recipe},
    'برای اقلام ۰ تا ۸ برنامهٔ ساخت بده. آرایه‌ها به ترتیب شمارهٔ قلم‌اند. demand تقاضای بیرونی، stock موجودی آماده و batch تعداد واحد در یک دسته است. هر [i,j,k] در recipe یعنی برای ساخت هر واحد جدید i باید k واحد j مصرف شود. اقلام بدون دستور ساخت را هم فقط به صورت دستهٔ کامل تهیه کن. برای هر قلم ابتدا همهٔ تقاضاها را تجمیع کن، سپس از موجودی استفاده کن و کسری را با کمترین تعداد دستهٔ کامل جبران کن. کل تولید اضافه هم مواد اولیه مصرف می‌کند. در خروجی lots آرایهٔ تعداد دسته‌های جدید و left آرایهٔ موجودی نهایی را بده.',
    {lots,left}]
}

function fragments({int,shuffle}){
  const parts=new Set()
  while(parts.size<7)parts.add(list(5,()=>'ABCD'[int(0,3)]).join(''))
  const words=shuffle([...parts])
  let text=words.join('')
  function visit(current,remaining){
    if(current.length>text.length)return
    if(!remaining.length){
      if(current.length<text.length||current<text)text=current
      return
    }
    for(const w of remaining){
      let k=w.length
      if(!current.includes(w))while(k&&!current.endsWith(w.slice(0,k)))k--
      visit(current+w.slice(k),remaining.filter(s=>s!==w))
    }
  }
  visit('',words)
  return [words,
    'چند تکهٔ یک پیام خراب شده را دارم. کوتاه‌ترین رشته‌ای را پیدا کن که هر کدام از این تکه‌ها حداقل یک بار به صورت زیررشتهٔ پیوسته در آن دیده شوند. ترتیب آزاد و هم‌پوشانی مجاز است، تکه‌ها را وارونه نکن. اثبات بهینگی را با بررسی همهٔ ترتیب‌ها یا روشی دقیق انجام بده. بین چند جواب با طول کمینه، از لحاظ الفبای A تا D اولین رشته را انتخاب کن. خروجی فقط شامل text خود رشته و size طول آن باشد.',
    {text,size:text.length}]
}

function shuttle({int,shuffle}){
  const rows=[]
  for(let from=0;from<7;from++){
    for(let to=from+1;to<=Math.min(from+3,7);to++){
      const dep=from*20+int(2,10)
      rows.push([from,to,dep,dep+int(9,17),int(7,22)])
      rows.push([from,to,dep+int(6,14),dep+int(21,27),int(5,19)])
    }
  }
  const deadline=151
  // At least the 0 → 3 → 6 → 7 sequence can connect if earlier trips are chosen.
  let price=Infinity,arrive=Infinity,ways=0
  function visit(stop,minute,total){
    if(minute>deadline||total>price)return
    if(stop===7){
      if(total<price||minute<arrive){price=total;arrive=minute;ways=0}
      if(total===price&&minute===arrive)ways++
      return
    }
    for(const [a,b,d,e,p] of rows)if(a===stop&&d>=minute+4)visit(b,e,total+p)
  }
  visit(0,-4,0)
  return [shuffle(rows),
    'از دقیقهٔ صفر در ایستگاه ۰ هستم و باید حداکثر در دقیقهٔ ۱۵۱ به ایستگاه ۷ برسم. هر ردیف [مبدأ، مقصد، زمان حرکت، زمان رسیدن، قیمت] است و زمان‌ها دقیقهٔ مطلق‌اند. برای تعویض سرویس حداقل ۴ دقیقه زمان لازم است، برای سوار شدن اول زمان اضافه لازم نیست. انتظار رایگان است. اول کمترین قیمت کل و بعد، بین ارزان‌ترین‌ها، زودترین زمان رسیدن را انتخاب کن. خروجی شامل price قیمت کل، arrive دقیقهٔ رسیدن و ways تعداد مسیرهای دارای هر دو مقدار بهینه باشد. مسیرها با متفاوت بودن حتی یک ردیف سفر متمایزند.',
    {price,arrive,ways}]
}

function sensor({int}){
  const readings=list(47,i=>i%11===5?null:i%9===8?int(44,57):int(17,29))
  const active=[],alerts=[]
  const median=arr=>arr.slice().sort((a,b)=>a-b)[2]
  readings.forEach((value,i)=>{
    if(value===null)return
    if(active.length>=5){
      const prev=active.slice(-5)
      const m=median(prev)
      const scale=median(prev.map(v=>Math.abs(v-m)))
      if(Math.abs(value-m)>Math.max(4,3*scale))alerts.push(i)
    }
    active.push(value)
  })
  const kept=readings.filter((x,i)=>x!==null&&!alerts.includes(i)).sort((a,b)=>a-b)
  return [readings,
    'خوانش‌های یک حسگر را پاک‌سازی کن. شمارهٔ خوانش از صفر شروع می‌شود. null گم‌شده است. برای هر عدد که قبلش حداقل پنج عدد آمده، پنج عدد غیرتهی قبلی را بگیر، حتی اگر قبلاً هشدار گرفته‌اند. m میانهٔ این پنج عدد و d میانهٔ قدرمطلق فاصلهٔ همین پنج عدد از m است. فقط اگر قدرمطلق فاصلهٔ عدد فعلی از m اکیداً بزرگ‌تر از بیشینهٔ ۴ و سه برابر d باشد هشدار بده. بعد از پایان تشخیص، هشدارها و null را کنار بگذار و صدک ۹۰ را به روش رتبهٔ نزدیک حساب کن، یعنی رتبهٔ سقف ۰٫۹ برابر تعداد باقی‌مانده از یک در ترتیب صعودی. خروجی شامل alerts آرایهٔ شمارهٔ هشدارها به ترتیب و p90 صدک نهایی باشد.',
    {alerts,p90:kept[Math.ceil(9*kept.length/10)-1]}]
}

function launch({int,shuffle}){
  const n=13,duration=list(n,()=>int(2,11))
  const links=shuffle(list(n-1,i=>shuffle(list(i+1,j=>j)).slice(0,int(1,3))
    .map(from=>[from,i+1,int(0,4)])).flat())
  const start=[],last=[]
  duration.forEach((d,i)=>{
    start[i]=Math.max(0,...links.filter(x=>x[1]===i).map(([a,,lag])=>start[a]+duration[a]+lag))
  })
  const finish=Math.max(...start.map((t,i)=>t+duration[i]))
  for(let i=n-1;i>=0;i--){
    last[i]=Math.min(finish,...links.filter(x=>x[0]===i).map(([,b,lag])=>last[b]-lag))-duration[i]
  }
  const critical=list(n,i=>i).filter(i=>last[i]===start[i])
  return [{duration,links},
    'برای افتتاح یک مرکز، فعالیت‌های ۰ تا ۱۲ با مدت duration و نیروی نامحدود داریم. پروژه از زمان صفر شروع می‌شود و وقتی همهٔ کارها تمام شدند پایان می‌یابد. هر [a,b,t] در links می‌گوید شروع b باید حداقل t واحد بعد از پایان a باشد. همهٔ وابستگی‌ها هم‌زمان لازم‌اند. در خروجی finish زودترین زمان پایان کل، start آرایهٔ زودترین زمان شروع هر فعالیت به ترتیب شماره و critical آرایهٔ صعودی شمارهٔ فعالیت‌هایی باشد که حتی یک واحد تأخیر در شروعشان نسبت به زودترین زمان، پایان کل را عقب می‌اندازد.',
    {finish,start,critical}]
}

function journal({int,shuffle}){
  const vars=['a','b','c','d'],state={a:0,b:0,c:0,d:0}
  const actions=[],reads=[]
  const one=()=>vars[int(0,3)]
  function step(depth){
    const snapshot={...state}
    if(depth)actions.push('begin')
    for(let k=0;k<4;k++){
      const key=one(),amount=int(-9,9)
      if(k===1||k===3){
        actions.push('read '+key)
        reads.push(state[key])
      }else if(k===0){
        actions.push('add '+key+' '+amount)
        state[key]+=amount
      }else{
        const src=shuffle(vars).find(x=>x!==key)
        actions.push('move '+src+' '+key)
        state[key]+=state[src];state[src]=0
      }
      if(depth<2&&(k===0||k===2))step(depth+1)
    }
    if(depth){
      if(int(0,1))actions.push('commit')
      else {actions.push('undo');Object.assign(state,snapshot)}
    }
  }
  step(0)
  return [actions,
    'این دنبالهٔ عملیات را روی چهار شمارندهٔ a و b و c و d که همه اول صفرند بازپخش کن. add x n یعنی عدد صحیح n را به x اضافه کن. move x y یعنی کل مقدار x را به y اضافه کن و x را صفر کن. begin یک تراکنش داخلی باز می‌کند. commit آخرین تراکنش باز را می‌بندد و تغییرها را در والد نگه می‌دارد. undo آخرین تراکنش باز را می‌بندد و همهٔ شمارنده‌ها را به لحظهٔ آغاز همان تراکنش برمی‌گرداند، حتی اگر فرزندان آن commit شده باشند. read x مقدار فعلی را در گزارشی ماندگار ثبت می‌کند. این گزارش با undo پاک نمی‌شود. خروجی شامل reads آرایهٔ تمام مقادیر ثبت‌شده به ترتیب و state شیء مقدار نهایی هر چهار شمارنده باشد.',
    {reads,state}]
}

const families={studio,invoices,rescue,roster,outage,mosaic,factory,fragments,shuttle,sensor,launch,journal}

function grade(expected,files){
  if(!files||!Object.hasOwn(files,'result.json'))return {ok:false,reason:'missing_file'}
  const raw=files['result.json']
  if(typeof raw!=='string'||raw.length>16000)return {ok:false,reason:'invalid_file'}
  let answer
  try{answer=JSON.parse(raw.replace(/^\uFEFF/,''))}catch{return {ok:false,reason:'invalid_json'}}
  if(!answer||typeof answer!=='object'||Array.isArray(answer)||
     !isDeepStrictEqual(Object.keys(answer).sort(),Object.keys(expected).sort()))return {ok:false,reason:'wrong_fields'}
  // Never send the reference solution into chat, even as feedback on failure.
  for(const field of Object.keys(expected)){
    if(!isDeepStrictEqual(answer[field],expected[field]))return {ok:false,reason:'wrong_value:'+field}
  }
  return {ok:true,reason:'matched'}
}

export function cases(seed='hamrah-v1'){
  const tag=createHash('sha256').update(String(seed)).digest('hex').slice(0,12)
  return list(20,round=>Object.entries(families).map(([group,generate])=>{
    const id=tag+'-'+group+'-'+String(round+1).padStart(2,'0')
    const [data,task,answer]=generate(random(id))
    const prompt=task+'\nبا کد محاسبه و نتیجه را بررسی کن. فایل قابل دانلود result.json بساز که فقط یک شیء JSON با دقیقاً همین کلیدها و بدون توضیح اضافه باشد. دادهٔ ورودی در خط آخر است.\n'+JSON.stringify(data)
    return {id,group,prompt,check:files=>grade(answer,files)}
  })).flat()
}
