import {fail} from './store.mjs'

const normalized = text => text.normalize('NFKC').toLowerCase().replace(/ي/g,'ی').replace(/ك/g,'ک')
  .replace(/[۰-۹٠-٩]/g,c=>String(c.charCodeAt(0)%16))
  .replace(/[\u064b-\u065f]/g,'').replace(/[\s\u200c,،؛:().!؟?"«»'`-]+/g,' ').trim()
const counts = new Map([
  ['one',1],['two',2],['three',3],['four',4],['five',5],
  ['یک',1],['دو',2],['سه',3],['چهار',4],['پنج',5]
])
// Unknown words may express a category, constraint, or extra action. Keep the
// deterministic path deliberately small instead of silently ignoring them.
const vocabulary = new Set(`please can you i me my we after once login logging log in sign into open go visit on this the site website page current
  browser visible shown here catalog inventory products product items item goods sort sorting sorted by price prices pricing order from to low high lowest highest
  ascending descending top first of cheapest priciest most least expensive priced and then with for their plus
  calculate compute give show tell find get list display print return pick select include including combined individual each cost costs
  total sum grand name names save as a an file report csv text write export create usd dollars
  سایت وبسایت وب مرورگر کامپیوتر شخصی صفحه همین این فعلی روی در را رو باز کن کنید برو به بعد پس از ورود وارد شدن شدم که وقتی من برای لطفا اینکه
  محصول محصولات محصولی کالا کالای کالاها کالاهای ها های آیتم آیتمها مورد تا فهرست لیست مرتب کنین سازی بر اساس قیمت هر کدام تکی تک
  صعودی نزولی کم زیاد گران ارزان ترین گرانترین ارزانترین گرانتر ارزانتر تر اول با و سپس همراه نام اسم قیمتشون
  قیمتهای هاشون جمع مجموع کل نهایی هم حساب محاسبه بگو بده نشان نمایش پیدا انتخاب بیار بنویس بنویسید دلار دلاری
  فایل خروجی گزارش متنی جدول ذخیره بساز بگیر`.split(/\s+/))
const low = /\b(?:cheapest|least expensive|lowest pric(?:e|ed)|low to high|ascending)\b|ارزان|کمترین قیمت|کم به زیاد|صعودی/u
const high = /\b(?:priciest|most expensive|highest pric(?:e|ed)|high to low|descending)\b|گران|بیشترین قیمت|زیاد به کم|نزولی/u

// Only simple product rankings with an explicit count and total. A filter,
// conversion, purchase or second task needs the normal planning path.
export function priceSpec(input) {
  if (typeof input !== 'string' || input.length > 1200) return
  const urls = input.match(/https?:\/\/[^\s«»،]+/gi) || []
  const files = input.match(/[\p{L}\p{N}_-]+\.(?:txt|csv|md)\b/giu) || []
  if (urls.length > 1 || files.length > 1) return
  const clean = input.replace(urls[0] || '', '').replace(files[0] || '', '')
  if (/[€£¥₹$%٪<>]|[-+]\s*\p{Nd}|\p{Nd}[.,٫]\p{Nd}/u.test(clean)) return
  let text = normalized(clean)
  if (!/(?:\b(?:total|sum|combined (?:cost|price))\b|جمع|مجموع)/u.test(text)) return
  if (/\border\b/.test(text.replace(/\b(?:order by price|(?:ascending|descending) order)\b/g,''))) return
  if (text.split(' ').some(word=>!/^\d+$/.test(word) && !counts.has(word) && !vocabulary.has(word))) return
  // Remove an explicit sort direction before looking for a contradictory rank.
  const up = /(?:از )?ارزان(?: ?ترین)? به گران(?: ?ترین)?|کم به زیاد|صعودی|\b(?:low to high|lowest to highest|cheapest to most expensive|ascending)\b/gu
  const down = /(?:از )?گران(?: ?ترین)? به ارزان(?: ?ترین)?|زیاد به کم|نزولی|\b(?:high to low|highest to lowest|most expensive to cheapest|descending)\b/gu
  const asc = up.test(text), desc = down.test(text)
  text = text.replace(up,' ').replace(down,' ').replace(/\s+/g,' ')
  const ascending = asc || low.test(text), descending = desc || high.test(text)
  if (ascending === descending) return
  const words = text.replace(/یک فایل/g,'فایل').split(' ')
  const numbers = words.flatMap((word,i)=>counts.has(word) || /^\d+$/.test(word) ? [i] : [])
  if (numbers.length !== 1) return
  const i = numbers[0], count = counts.get(words[i]) ?? Number(words[i])
  if (!Number.isInteger(count) || count < 1 || count > 20) return
  const phrase = words.slice(Math.max(0,i-3),i+7).join(' ')
  if (!(descending ? high : low).test(phrase) &&
      !((asc || desc) && /\b(?:first|top)\b|اول/.test(phrase))) return
  const tail = words.slice(i+1).join(' ')
  if (!/^(?:(?:of the )?(?:(?:cheapest|least expensive|most expensive|priciest|(?:lowest|highest) pric(?:e|ed)) )?(?:items?|products?|goods)\b|(?:تا )?(?:از )?(?:(?:ارزان|گران) ?(?:ترین )?)?(?:محصول|کالا|مورد|آیتم))/u.test(tail)) return
  return {count,descending}
}

export function sortChoice(view,spec) {
  if (!spec || view?.login || view?.itemsIncomplete || !Array.isArray(view?.controls)) return
  const matches = []
  for (const control of view.controls) {
    if (control?.unsafe || !['combobox','select'].includes(control?.role) ||
        !control.ref || !Array.isArray(control.options)) continue
    for (const value of control.options) {
      if (typeof value !== 'string') continue
      const option = normalized(value)
      if (!/\bprice\b|قیمت/u.test(option+' '+normalized(control.label || '')) && !/ارزان|گران/u.test(option)) continue
      const direction = option.replace(/^(?:price |قیمت |بر اساس قیمت )/u,'').replace(/^از /u,'')
      const pattern = spec.descending
        ? /^(?:high to low|descending|highest (?:price )?first|most expensive first|گران به ارزان|زیاد به کم|نزولی|گران ترین)$/u
        : /^(?:low to high|ascending|lowest (?:price )?first|cheapest first|ارزان به گران|کم به زیاد|صعودی|ارزان ترین)$/u
      if (pattern.test(direction)) matches.push({ref:control.ref,op:'select',value})
    }
  }
  if (matches.length === 1) return matches[0]
}

const invalid = ()=>fail(422,'نام و قیمت کالاها یا ترتیب آن‌ها روی صفحه قابل تأیید نیست. فایلی ساخته نشد.')
function prices(view) {
  if (view?.itemsIncomplete) fail(422,'بخشی از فهرست کالاها خوانده نشد یا قیمت بعضی کالاها مشخص نبود. برای جلوگیری از رتبه‌بندی اشتباه، فایلی ساخته نشد.')
  if (view?.login || !Array.isArray(view?.items) || !view.items.length || view.items.length > 30) invalid()
  const byName = new Map()
  for (const row of view.items) {
    const {name,price} = row || {}
    if (typeof name !== 'string' || !name.trim() || name.length > 140 || name !== name.trim() ||
        /[\p{Cc}\u202a-\u202e\u2066-\u2069…]/u.test(name) || byName.has(name) || typeof price !== 'string') invalid()
    if (!/^(?:(?:\$|USD)\s*[\d,.]+|[\d,.]+\s*USD)$/i.test(price)) invalid()
    const amount = price.replace(/USD|\$|\s/gi,'')
    if (!/^(?:\d{1,12}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d{1,2})?$/.test(amount)) invalid()
    const [whole,fraction=''] = amount.replaceAll(',','').split('.')
    byName.set(name,Number(whole)*100+Number(fraction.padEnd(2,'0')))
  }
  return byName
}
const dollars = cents => Math.floor(cents/100)+'.'+String(cents%100).padStart(2,'0')
function quote(name) {
  const prefix = /^[\s\p{Cf}]*[=+@-]/u.test(name.normalize('NFKC')) ? "'" : ''
  return '"'+prefix+name.replaceAll('"','""')+'"'
}
function markdown(name) { return name.replace(/[\\`*_\[\]<>|~]/g,'\\$&') }

export function priceReport(before,after,spec,filename) {
  const {count,descending} = spec || {}
  if (!Number.isInteger(count) || count < 1 || count > 20 || typeof descending !== 'boolean' ||
      before?.origin !== after?.origin || !/\.(?:csv|txt|md)$/i.test(filename)) invalid()
  const original = prices(before), current = prices(after)
  if (original.size !== current.size || current.size < count) invalid()
  for (const [name,cents] of current) if (original.get(name) !== cents) invalid()
  const rows = [...current]
  const compare = (a,b)=>descending ? b[1]-a[1] : a[1]-b[1]
  if (sortChoice(before,spec) && rows.some((row,i)=>i && compare(rows[i-1],row)>0)) invalid()
  // Stable sorting preserves page order at equal prices, including the cutoff.
  rows.sort(compare)
  const selected = rows.slice(0,count)
  const total = dollars(selected.reduce((sum,[,cents])=>sum+cents,0))
  const tied = rows[count]?.[1] === rows[count-1][1]
  const heading = count.toLocaleString('fa-IR')+' کالای '+(descending?'گران‌تر':'ارزان‌تر')+' در میان کالاهای همین صفحه'
  const note = tied ? '\n\nچند کالا با آخرین مورد هم‌قیمت بودند. ترتیب صفحه را برای انتخاب حفظ کردم.' : ''
  const answer = [heading,'',...selected.map(([name,cents])=>'- '+markdown(name)+' — $'+dollars(cents)),
    '','**جمع کل $'+total+' USD**'].join('\n')+note
  const text = /\.csv$/i.test(filename)
    ? ['"Product","Price (USD)"',...selected.map(([name,cents])=>quote(name)+','+dollars(cents)),'"Total",'+total].join('\r\n')+'\r\n'
    : [heading,'',...selected.map(([name,cents])=>name+' — $'+dollars(cents)),'','جمع کل $'+total+' USD'].join('\n')+note+'\n'
  return {answer,text}
}
