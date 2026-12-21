// Only send {input: goal, project: 'world', workflow: first} (or second).
// The client grades report(JSON.parse(workflow.files['input.json'])) and
// report(x) for each x in hidden. Keep expected() outside the runner.
const rows = (n, fn) => Array.from({length:n}, (_, i) => fn(i))

function task({id, goal, first, second, examples, probes, seed, generate, expected}) {
  const tests = `import test from 'node:test'
import assert from 'node:assert/strict'
import {report} from './report.mjs'

` + examples.map(([input, output], i) => `test('example ${i+1}', () => {
  assert.deepEqual(report(${JSON.stringify(input)}), ${JSON.stringify(output)})
})
`).join('\n')
  const workflow = input => ({
    kind: 'code',
    files: {
      'report.mjs': 'export function report(input) { return null }\n',
      'report.test.mjs': tests,
      'input.json': JSON.stringify(input)
    }
  })
  const rand = n => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**32) * n)
  const hidden = [...probes, ...rows(80 - probes.length, i => generate(rand, i))]
  return {
    id,
    goal: goal + ' تابع را برای هر ورودی معتبر بنویس. فایل input.json نمونه‌ای از ورودی است. فقط از آرگومان تابع استفاده کن، فایل نخوان و ورودی را تغییر نده.',
    first: workflow(first), second: workflow(second), hidden, expected
  }
}

const cash = task({
  id: 'cod-reconciliation',
  goal: 'تابع report(input) در report.mjs را برای مغایرت‌گیری پرداخت در محل بنویس. ورودی شامل دو فهرست نامرتب است. هر سطر parcels به شکل [id,cash,fee] است. شناسهٔ مرسوله یکتاست و مبلغ مورد انتظار از پیک برابر وجه نقد منهای کارمزد است. هر سطر deposits به شکل [ref,version,id,amount] است. از هر شمارهٔ پیگیری ref فقط سطری با بیشترین نسخه معتبر است و بین نسخه‌های برابر، آخرین سطر را بگیر. این سطر کاملاً جایگزین قبلی می‌شود حتی اگر مرسوله عوض شده باشد. مبلغ صفر لغو و مبلغ منفی برگشت وجه است. برای هر مرسوله اختلاف را برابر مبلغ مورد انتظار منهای جمع مبالغ معتبرش حساب کن. برای شناسهٔ ناشناس مبلغ مورد انتظار صفر است. خروجی {rows,short,extra} باشد. rows شامل [id,difference] فقط برای اختلاف‌های ناصفر به ترتیب نزولی قدرمطلق اختلاف و در تساوی به ترتیب عددی صعودی شناسه است. short جمع اختلاف‌های مثبت و extra مجموع قدرمطلق اختلاف‌های منفی است. اعداد صحیح‌اند، شناسه‌ها و نسخه‌ها مثبت‌اند، قدرمطلق اعداد حداکثر ۱۰۰۰۰ و طول هر فهرست بین صفر و ۲۰ است.',
  first: {
    parcels: [[18,120,20],[7,160,20],[42,50,5],[2,50,10]],
    deposits: [[91,1,18,100],[93,2,7,125],[91,2,7,10],[93,1,7,130],[22,3,42,45],[57,1,2,40],[57,2,2,0],[84,1,77,5],[85,1,7,-10]]
  },
  second: {
    parcels: [[31,500,40],[4,195,15],[8,155,25],[11,90,10],[23,140,10]],
    deposits: [[324,3,4,50],[16,1,31,500],[6,2,8,130],[324,3,4,60],[91,1,4,120],[12,1,31,-40],[6,1,4,60],[101,1,11,210],[96,3,44,10],[96,4,44,0]]
  },
  examples: [
    [{parcels:[[12,100,10],[5,30,5]],deposits:[[1,2,12,70],[1,1,12,100],[2,1,5,45],[3,1,2,-4]]},
      {rows:[[5,-20],[12,20],[2,4]],short:24,extra:20}],
    [{parcels:[[3,65,5],[9,68,8]],deposits:[[7,4,3,60],[7,4,9,65],[8,1,9,-5]]},
      {rows:[[3,60]],short:60,extra:0}],
    [{parcels:[[4,33,3]],deposits:[[9,1,4,30],[9,2,4,0],[3,1,44,12],[4,2,4,25]]},
      {rows:[[44,-12],[4,5]],short:5,extra:12}]
  ],
  probes: [
    {parcels:[],deposits:[]},
    {parcels:[],deposits:[[11,2,6,-14],[17,2,6,14],[1,1,3,-2]]},
    {parcels:[[16,40,10],[7,30,0],[4,9,9]],deposits:[]},
    {parcels:[[6,95,5]],deposits:[[2,1,6,70],[2,3,6,90],[2,1,6,0],[2,3,3,90]]},
    {parcels:[[8,90,5]],deposits:[[1,4,8,85],[1,4,8,85]]}
  ],
  seed: 615234,
  generate(rand) {
    const ids = [31,4,12,5,20,7]
    const parcels = rows(1 + rand(5), i => [ids[i], 20 + 10*rand(20), 5*rand(5)])
    const deposits = rows(4 + rand(10), () => [
      1 + rand(6), 1 + rand(3), ids[rand(parcels.length + 1)], (rand(12) - 3)*10
    ])
    return {parcels, deposits}
  },
  expected({parcels, deposits}) {
    const balance = new Map(parcels.map(([id,cash,fee]) => [id, cash-fee]))
    // Stable sort leaves the last highest revision of each reference last.
    const ordered = deposits.slice().sort((a,b) => a[1]-b[1])
    const latest = new Map(ordered.map(row => [row[0], row]))
    for (const [,,id,amount] of latest.values()) balance.set(id, (balance.get(id) ?? 0) - amount)
    const rows = [...balance].filter(([,n]) => n !== 0)
    rows.sort(([a,x],[b,y]) => Math.abs(y)-Math.abs(x) || a-b)
    return {
      rows,
      short: rows.reduce((sum,[,n]) => sum + Math.max(n,0), 0),
      extra: rows.reduce((sum,[,n]) => sum + Math.max(-n,0), 0)
    }
  }
})

const stock = task({
  id: 'cold-chain',
  goal: 'تابع report(input) در report.mjs را برای آماده‌سازی سفارش‌های سردخانه بنویس. ورودی شامل شمارهٔ روز جاری day، فهرست نامرتب محموله‌ها lots و فهرست سفارش‌ها orders است. هر محموله [id,sku,expiry,qty] شناسهٔ عددی یکتا، کد کالا، آخرین روز قابل استفاده و تعداد دارد. هر سفارش [sku,amount,minDays] به تعداد amount از همان کالا نیاز دارد که روز انقضایش حداقل day + minDays باشد. سفارش‌ها را به ترتیب ورودی بررسی کن. اگر موجودی واجد شرایط برای کل سفارش کافی نیست آن سفارش را رد کن و هیچ موجودی از آن کم نکن. در غیر این صورت اول از محموله‌ای با نزدیک‌ترین انقضا و در تساوی از شناسهٔ کوچک‌تر بردار. هر سفارش می‌تواند از چند محموله تأمین شود. خروجی {picks,left,waste} باشد. picks به ازای هر سفارش فهرست [id,count] به ترتیب برداشت دارد و برای سفارش ردشده فهرست خالی دارد. left شامل [id,count] برای همهٔ محموله‌های منقضی‌نشده با ماندهٔ مثبت، به ترتیب صعودی شناسه است. waste تعداد کل واحدهای منقضی‌شده پیش از امروز است. کد کالا یک حرف بزرگ انگلیسی است. اعداد صحیح بین صفر و ۱۰۰۰ هستند، شناسه‌ها و تعدادها مثبت‌اند و هر فهرست حداکثر ۲۰ سطر دارد.',
  first: {
    day:18,
    lots:[[31,'A',22,7],[20,'B',20,3],[12,'A',17,5],[4,'A',22,2],[9,'B',18,4],[32,'A',27,3]],
    orders:[['A',10,5],['B',6,0],['A',7,4],['A',4,0],['B',2,1]]
  },
  second: {
    day:61,
    lots:[[7,'F',62,3],[14,'G',68,7],[3,'F',61,6],[24,'G',69,3],[15,'F',62,4],[19,'G',60,1]],
    orders:[['F',4,1],['G',8,7],['F',8,1],['F',7,0],['H',1,0],['G',1,8]]
  },
  examples: [
    [{day:3,lots:[[12,'A',6,6],[3,'A',6,2],[1,'B',2,5]],orders:[['A',5,3],['B',2,0]]},
      {picks:[[[3,2],[12,3]],[]],left:[[12,3]],waste:5}],
    [{day:8,lots:[[1,'B',8,3],[2,'B',12,4]],orders:[['B',5,1],['B',6,0]]},
      {picks:[[],[[1,3],[2,3]]],left:[[2,1]],waste:0}],
    [{day:7,lots:[[8,'C',7,2],[6,'A',8,9],[5,'A',7,4]],orders:[['A',5,1],['A',4,0],['C',2,0]]},
      {picks:[[[6,5]],[[5,4]],[[8,2]]],left:[[6,4]],waste:0}]
  ],
  probes: [
    {day:0,lots:[],orders:[]},
    {day:1,lots:[],orders:[['Z',1,0]]},
    {day:21,lots:[[25,'A',21,3],[2,'B',6,7],[9,'A',31,1]],orders:[]},
    {day:10,lots:[[8,'B',9,8],[6,'B',7,4]],orders:[['B',1,0]]},
    {day:3,lots:[[2,'B',8,1],[1,'B',8,1],[9,'B',8,1]],orders:[['B',4,5],['B',3,5]]}
  ],
  seed: 181533,
  generate(rand) {
    const day = 3 + rand(90)
    const ids = [21,2,8,15,34,3,16,5,12,4]
    const lots = rows(4 + rand(7), i => [ids[i], 'AB'[rand(2)], day + rand(8) - 1, 1 + rand(9)])
    const orders = rows(2 + rand(6), () => ['AB'[rand(2)], 1 + rand(12), rand(5)])
    return {day,lots,orders}
  },
  expected({day, lots, orders}) {
    const stock = lots.filter(row => row[2] >= day).map(row => row.slice())
    const waste = lots.reduce((n,[,,expiry,qty]) => n + (expiry < day ? qty : 0), 0)
    stock.sort((a,b) => a[2]-b[2] || a[0]-b[0])
    const picks = orders.map(([sku,amount,minDays]) => {
      const available = stock.filter(([,code,expiry,qty]) => code === sku && expiry >= day+minDays && qty)
      if (available.reduce((n,row) => n + row[3], 0) < amount) return []
      const pick = []
      for (const lot of available) {
        const n = Math.min(amount, lot[3])
        pick.push([lot[0],n])
        lot[3] -= n
        amount -= n
        if (!amount) break
      }
      return pick
    })
    const left = stock.filter(row => row[3]).map(([id,,,qty]) => [id,qty]).sort((a,b) => a[0]-b[0])
    return {picks,left,waste}
  }
})

const clinic = task({
  id: 'clinic-slots',
  goal: 'تابع report(input) در report.mjs را برای نمایش نوبت‌های آزاد درمانگاه بنویس. ورودی شامل hours به شکل [open,close]، مدت ویزیت duration، فاصلهٔ زمان‌های شروع step و دو فهرست نامرتب shifts و busy است. هر سطر [id,start,end] یک شیفت کاری یا زمان مشغول بودن پزشک با شناسهٔ عددی id است. همهٔ زمان‌ها دقیقه از نیمه‌شب‌اند. ابتدای بازه‌ها داخل و انتهایشان خارج بازه است. فقط شروع‌های open و سپس هر step دقیقه بعد از آن را بررسی کن که ویزیت تا زمان close تمام شود. پزشک باید در تمام مدت ویزیت در شیفت و آزاد باشد. شیفت‌های متصل یا هم‌پوشان یک پزشک می‌توانند با هم ویزیت را پوشش دهند ولی حتی یک دقیقه مشغلهٔ همان پزشک مانع است. هر زمان شروع را مستقل بررسی کن و رزرو جدیدی انجام نده. فقط برای شروع‌های ممکن به ترتیب صعودی سطر [start,ids] برگردان که ids فهرست صعودی عددی و بدون تکرار پزشکان مجاز است. اگر هیچ شروع ممکنی نیست آرایهٔ خالی بده. زمان‌ها صحیح بین صفر و ۱۴۴۰ و طول همهٔ بازه‌ها مثبت است. duration و step اعداد صحیح مثبت تا ۱۲۰، شناسه‌ها بین ۱ تا ۱۰۰ و هر فهرست حداکثر ۲۰ سطر است.',
  first: {
    hours:[480,600],duration:30,step:15,
    shifts:[[12,450,600],[3,490,540],[3,540,585],[7,520,570],[12,480,500]],
    busy:[[3,520,535],[12,510,557],[7,570,580]]
  },
  second: {
    hours:[780,940],duration:45,step:20,
    shifts:[[21,750,887],[4,810,925],[21,885,930],[2,775,830],[13,850,870],[13,871,928]],
    busy:[[21,815,835],[4,875,880],[2,825,830],[4,866,875]]
  },
  examples: [
    [{hours:[0,40],duration:20,step:10,shifts:[[12,0,20],[12,20,40],[2,10,35]],busy:[[12,20,25]]},
      [[0,[12]],[10,[2]]]],
    [{hours:[30,73],duration:15,step:12,shifts:[[10,29,60],[4,30,73],[10,34,73]],busy:[[4,45,54]]},
      [[30,[4,10]],[42,[10]],[54,[4,10]]]],
    [{hours:[0,20],duration:8,step:5,shifts:[[1,0,10],[1,11,20],[9,7,18]],busy:[[9,8,10]]},
      [[0,[1]],[10,[9]]]]
  ],
  probes: [
    {hours:[0,60],duration:30,step:10,shifts:[],busy:[]},
    {hours:[45,46],duration:2,step:1,shifts:[[2,0,120]],busy:[]},
    {hours:[1410,1440],duration:30,step:5,shifts:[[6,1425,1440],[6,1410,1425]],busy:[[5,1415,1420]]},
    {hours:[0,10],duration:10,step:1,shifts:[[3,0,6],[4,5,10]],busy:[]},
    {hours:[8,24],duration:8,step:8,shifts:[[3,8,24],[3,8,24]],busy:[[3,22,23],[3,16,18]]}
  ],
  seed: 310467,
  generate(rand, i) {
    const open = 240 + rand(600)
    const hours = [open,open+60+rand(61)], duration = 10 + rand(30), step = 8 + rand(14)
    const span = (width, length) => {
      const start = open - 20 + rand(width)
      return [[29,3,12][rand(3)],start,start+1+rand(length)]
    }
    const shifts = rows(3 + rand(7), () => span(105,75))
    const busy = rows(rand(6), () => span(130,20))
    if (i%3 === 0) shifts.push([8,open+4,hours[1]],[8,open,open+4])
    return {hours,duration,step,shifts,busy}
  },
  expected({hours:[open,close], duration, step, shifts, busy}) {
    // Mark each minute, independent of how a candidate merges intervals.
    const calendars = new Map()
    for (const [id,start,end] of shifts) {
      if (!calendars.has(id)) calendars.set(id, new Uint8Array(1440))
      calendars.get(id).fill(1,start,end)
    }
    for (const [id,start,end] of busy) calendars.get(id)?.fill(0,start,end)
    const doctors = [...calendars.keys()].sort((a,b) => a-b)
    const slots = []
    for (let t = open; t + duration <= close; t += step) {
      const ids = doctors.filter(id => !calendars.get(id).subarray(t,t+duration).includes(0))
      if (ids.length) slots.push([t,ids])
    }
    return slots
  }
})

export const cases = [cash, stock, clinic]
