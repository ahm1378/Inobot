import {randomBytes} from 'node:crypto'

const observed = new WeakMap()
function fail(code) { throw Object.assign(new Error(code), {code}) }

// Runs in the main document. Keep nodes and their private identity details in a
// JSHandle. Only the redacted view crosses the worker/model boundary.
function inspect({origin,jobsQuery}) {
  if (location.origin !== origin || !document.body) throw Error()
  const clean = s => (s || '').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim()
  const redact = (s, n) => clean(s)
    .replace(/(?:\b(?:https?:\/\/|www\.)|(?:^|\s)\/)\S+|(?:^|\s)\S+@\S+/giu, '…')
    .replace(/(?:bearer|password|passcode|token|secret|session(?:id)?|api[ _-]?key|verification code|otp|رمز(?: عبور)?|کد تأیید)\s*[:=]?\s*\S+/giu, '…')
    .replace(/[\w-]{24,}|(?:\p{Nd}[ .-]?){6,}/gu, '…').slice(0, n)
  const visible = el => el && !el.closest('[hidden],[inert],[aria-hidden=true]') &&
    el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
    [...el.getClientRects()].some(r => r.width && r.height)
  const privateEntry = /\b(?:log\s*in|sign\s*(?:in|up)|register|registration|oauth\d*|auth(?:enticate|entication|orize)?|captcha|challenge|verify|verification|pass(?:word|code|key)|otp|2fa|mfa|one time code|api key|secret|token|credit card|card number|cvv|cvc|payment|billing|checkout|wallet)\b|ورود|ثبت\s*نام|رمز|احراز\s*هویت|پرداخت|کد\s*ت[اأ]یید/iu
  // Fold Persian variants only for denials, never to grant a click or
  // rewrite a displayed option. Element identity retains the exact label.
  const folded = s => s.normalize('NFKC').replace(/[يى]/g,'ی').replace(/ك/g,'ک')
    .replace(/[\u0640\u064b-\u065f\u200c-\u200f]/gu,'')
  const isPrivate = s => privateEntry.test(s) || privateEntry.test(folded(s))
  const words = s => clean(s.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[-_]+/g,' '))
  const describe = el => words([el.id, el.name, el.type, el.autocomplete, el.placeholder,
    el.getAttribute('aria-label'), el.getAttribute('data-test'), el.labels?.[0]?.innerText].join(' '))
  const view = {origin, title:'', text:'', controls:[], login:false}
  const entries = []
  const result = {view, entries, href:location.href}
  const fields = document.querySelectorAll('input,textarea,select,[contenteditable=true],iframe')
  const privateField = el => el.type === 'password' || /^(?:cc-|one-time-code|username)/i.test(el.autocomplete || '') ||
    isPrivate(describe(el) + ' ' + (el.getAttribute('src') || ''))
  // WhatsApp's device-linking flow does not always contain a password field
  // or login heading. Fail closed while loading, during QR and phone pairing,
  // and after logout. Neither the pairing text nor the QR reaches the agent.
  const pairing = location.hostname==='web.whatsapp.com' && (
    !document.querySelector('#pane-side, #side [role="grid"], #side [role="list"]') ||
    document.querySelector('div[data-ref] canvas, canvas[aria-label*="QR" i], canvas[aria-label*="scan" i], [data-testid*="qrcode" i]'))
  if (pairing || isPrivate(words(decodeURIComponent(location.pathname + location.search + location.hash))) ||
      isPrivate(words(document.title)) ||
      [...fields].some(el => visible(el) && privateField(el)) ||
      [...document.querySelectorAll('h1,h2,[role=heading],form,[role=dialog]')].some(el =>
        visible(el) && isPrivate(words(el.innerText.slice(0,300))))) {
    view.login = true
    return result
  }

  const root = document.querySelector('main,[role=main]') || document.body
  if(jobsQuery){
    // Keep the entire browsing context in this document. Only plain job
    // titles and numeric job IDs from the visible search results may leave.
    const url=new URL(location.href)
    if(document.hidden||url.origin!=='https://www.linkedin.com'||
       !/^\/jobs\/search(?:-results)?\/?$/.test(url.pathname)||
       url.searchParams.getAll('keywords').length!==1||url.searchParams.get('keywords')!==jobsQuery)throw Error()
    const jobs=new Map()
    const selector='a[href*="/jobs/view/"]'
    const list=document.querySelector('.jobs-search__results-list,.jobs-search-results-list,[data-job-search-results]')||
      document.querySelector('main,[role=main]')
    for(const a of Array.from(list?.querySelectorAll(selector)||[]).slice(0,100)){
      if(jobs.size>=8)break
      if(!visible(a)||a.closest('nav,aside,footer,[role=dialog],form,[contenteditable],[role=textbox]'))continue
      let dest
      try{dest=new URL(a.getAttribute('href'),document.baseURI)}catch{continue}
      if(!['https://www.linkedin.com','https://linkedin.com'].includes(dest.origin)||dest.username||dest.password)continue
      const id=/^\/jobs\/view\/(?:[\p{L}\p{N}_-]+-)?([1-9]\d{0,19})\/?$/u.exec(dest.pathname)?.[1]
      if(!id||jobs.has(id))continue
      const card=a.closest('li,article,[role=listitem],.base-card,[data-job-id]')||a
      const title=a.querySelector('strong,h3,.job-card-list__title')||
        (card.querySelectorAll(selector).length===1&&card.querySelector('h3,.base-search-card__title'))||a
      if(!title.checkVisibility({opacityProperty:true,visibilityProperty:true})||
          title.closest('.sr-only,.visually-hidden,[hidden],[inert]'))continue
      const rect=title.getBoundingClientRect()
      if(rect.height<6||rect.width<8)continue
      const x=rect.left+rect.width/2,y=rect.top+rect.height/2
      const hit=document.elementFromPoint(x,y)
      if(!hit||!title.contains(hit)&&!a.contains(hit))continue
      const label=clean(title.innerText.trim().split('\n')[0])
      if(!label||label.length>150||label!==redact(label,150)||/[<>@]|^view job$/i.test(label))continue
      jobs.set(id,{id,title:label})
    }
    return {view:{login:false,jobs:[...jobs.values()]}}
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const parts = [], cards = new Map(), pricedLists = new Set()
  const product = '[itemtype$="/Product"],[data-product-id],.product,.product-card,.product_card,.product_item,.product-item'
  const card = 'li,article,[role=listitem],.card,[class$="-card"],[class$="_card"],[class$="_item"],[class$="-item"],[class*="_item "],[class*="-item "],[data-test$="-item"],'+product
  const title = 'h1,h2,h3,h4,h5,h6,[role=heading],[itemprop=name],[class*=name i],[class*=title i]'
  const currency = /\p{Sc}|\b(?:USD|EUR|GBP|CAD|AUD|NZD|CNY|JPY|INR|CHF)\b|تومان|ریال/giu
  for (let count = 0, size = 0; walker.nextNode(); count++) {
    if (count >= 30000 || size >= 90000) { view.itemsIncomplete = true; break }
    const node = walker.currentNode, el = node.parentElement
    if (el.closest('script,style,noscript,template,nav,footer,textarea,select,option,[contenteditable],[role=textbox],code,pre') ||
        !visible(el)) continue
    if (node.nodeValue.length > 12000) view.itemsIncomplete = true
    const text = clean(node.nodeValue.slice(0,12000))
    if (!text) continue
    if (size < 12000) parts.push(text)
    size += text.length
    const box = el.closest(card)
    if (!box) {
      if (text.match(currency)) view.itemsIncomplete = true
      continue
    }
    if (!cards.has(box) && cards.size >= 160) { view.itemsIncomplete = true; continue }
    if (!cards.has(box)) cards.set(box,{text:[], names:new Map(), links:new Map()})
    const group = cards.get(box)
    group.text.push(text)
    if (text.match(currency)) pricedLists.add(box.parentElement)
    for (const [selector,map] of [[title,group.names],['a[href]',group.links]]) {
      const node = el.closest(selector)
      if (node && node !== box && box.contains(node)) map.set(node,clean((map.get(node)||'')+' '+text))
    }
  }
  view.title = redact(document.title, 150)
  view.text = redact(parts.join(' '), 4500)
  // Keep unambiguous pairs for display. A ranking also needs evidence that
  // no price-bearing cards were skipped, including those past the item cap.
  const items = []
  for (const [box,group] of cards) {
    const text = group.text.join(' '), marks = text.match(currency)
    if (!marks) {
      if (box.matches(product) || pricedLists.has(box.parentElement)) view.itemsIncomplete = true
      continue
    }
    const prices = text.match(/(?<![a-z+−-])(?:[$€£¥₹]|\b(?:USD|EUR|GBP)\b)\s*\d[\d,.]{0,20}(?![\d,.])|(?<![\d.,+−-])\d[\d.,]{0,20}\s*(?:[$€£¥₹]|USD|EUR|GBP|تومان|ریال)(?!\s*\d)/gi)
    const labels = new Set((group.names.size ? group.names : group.links).values())
    if (marks.length !== 1 || prices?.length !== 1 || labels.size !== 1 || items.length >= 30) {
      view.itemsIncomplete = true
      continue
    }
    const [name] = labels, price = prices[0]
    // The general OTP mask also catches the six digits of $1234.56. Only
    // exempt strictly formatted monetary amounts, never names or page text.
    const decimal = /^(?:(?:\$|USD)\s*\d{1,5}\.\d{2}|\d{1,5}\.\d{2}\s*USD)$/i.test(price)
    if (name.includes(price) || name !== redact(name,140) || (!decimal && price !== redact(price,30))) {
      view.itemsIncomplete = true
      continue
    }
    items.push({name,price:price.replace(/([$€£¥₹])\s+/,'$1')})
  }
  if (items.length) view.items = items

  function destination(raw) {
    try {
      const url = new URL(raw, document.baseURI)
      const path = words(decodeURIComponent(url.pathname + url.search + url.hash))
      if (url.origin !== origin || url.username || url.password || !/^https?:$/.test(url.protocol) ||
          isPrivate(path) || /(?:https?:|\/\/|\b(?:redirect\w*|next|return\w*|url|download|logout|sign out|pay|purchase)\b)/i.test(path) ||
          /\.(?:zip|gz|exe|dmg|apk|pdf|csv|docx?|xlsx?)$/i.test(url.pathname)) return
      return url.href
    } catch { return }
  }
  const baseTarget = document.querySelector('base[target]')?.target
  let optionBudget = 160
  const selector = 'a[href],button,input,textarea,select,[role=button],[role=link]'
  for (const el of document.querySelectorAll(selector)) {
    if (entries.length >= 55) break
    if (!visible(el) || el.closest(':disabled,[aria-disabled=true],[readonly],[aria-readonly=true],[contenteditable],label:has(input[type=file])') ||
        el.matches('[download],[ping]') || el.parentElement.closest('a[href],button') || getComputedStyle(el).pointerEvents === 'none') continue
    const role = el.matches('a[href]') ? 'link' : el.matches('select') ? 'combobox' :
      el.matches('textarea') ? 'textbox' : el.matches('input') ?
        ({search:'textbox',text:'textbox',checkbox:'checkbox',radio:'radio',button:'button',submit:'button'})[el.type] :
        el.matches('[role=link]') ? 'link' : 'button'
    if (!role) continue
    const label = clean(el.getAttribute('aria-label') || el.labels?.[0]?.innerText || (['link','button'].includes(role) && el.innerText) ||
      el.placeholder || el.title || el.getAttribute('data-test') || el.name || el.id)
    const info = describe(el) + ' ' + words(label)
    if (!label || isPrivate(info) || /\b(?:username|user name|e mail|email|address|phone|pin|download|upload|log out|sign out|continue with|pay|purchase|place order|buy now|subscribe|delete account)\b|خروج|خرید|دانلود/i.test(info + ' ' + folded(info)) ||
        el.matches('input[autocomplete]:not([autocomplete=off]):not([autocomplete=on])') ||
        el.matches('[onclick]') && /(?:window\.open|location|download|\.submit\()/i.test(el.getAttribute('onclick'))) continue
    let dest
    if (role === 'link') {
      if (!el.matches('a[href]') || !(dest = destination(el.getAttribute('href')))) continue
    }
    if (el.form) {
      if ([...el.form.elements].some(f => privateField(f) || f.type === 'file')) continue
      dest = destination(el.getAttribute('formaction') || el.form.action)
      if (!dest) continue
    }
    const target = el.getAttribute('target') || el.formTarget || el.form?.target || baseTarget
    if (target && target.toLowerCase() !== '_self') continue

    const control = {role,label:redact(label,120)}
    if (role === 'textbox') control.editable = true
    const options = []
    if (role === 'combobox') {
      if (!optionBudget) continue
      for (const option of el.options) {
        const name = clean(option.label)
        if (!option.matches(':disabled,[hidden],optgroup[hidden] *') && name && name === redact(name,100) && !isPrivate(name))
          options.push({name, index:option.index, value:option.value})
        if (options.length >= Math.min(40,optionBudget)) break
      }
      if (!options.length || new Set(options.map(o=>o.name)).size !== options.length) continue
      optionBudget -= options.length
      control.options = options.map(o=>o.name)
    }
    const intent = info + ' ' + words(dest || '')
    const navigation = role === 'link' && !el.hasAttribute('onclick') &&
      /\b(?:products?|items?|detail|catalog|inventory|category|page|home|view|about)\b|محصول|فهرست|صفحه/i.test(intent)
    const filter = /\b(?:sort|filter|search|order by|page size)\b|مرتب|فیلتر|جستجو/i.test(info)
    if (!(navigation || filter) || el.form?.method === 'post' ||
        /\b(?:add|remove|delete|send|save|cancel|edit|create|confirm|submit|post|update|join|follow|share|cart|accept)\b|حذف|ارسال|ذخیره|ت[اأ]یید|انتشار/i.test(intent + ' ' + folded(intent)))
      control.unsafe = true
    entries.push({el, options, identity:JSON.stringify([control, info, dest, target, options, el.form?.method])})
    view.controls.push(control)
  }
  return result
}

// Scope interception to the approved action. Firefox otherwise follows HTTP
// redirects without running the route handler again for the redirected URL.
async function guarded(page, origin, approved, perform) {
  const context = page.context(), existing = new Set(context.pages())
  let blocked = false
  const closePopup = popup => { blocked = true; void popup.close().catch(()=>{}) }
  const cancel = download => { blocked = true; void download.cancel().catch(()=>{}) }
  const dismiss = dialog => { blocked = true; void dialog.dismiss().catch(()=>{}) }
  const file = () => { blocked = true }
  async function route(r) {
    const req = r.request()
    try {
      const frame = req.frame()
      if (frame.page() !== page && existing.has(frame.page())) return await r.fallback()
      const url = new URL(req.url())
      const readOnly = ['GET','HEAD','OPTIONS'].includes(req.method())
      if (!readOnly && (!approved || url.origin !== origin || frame !== page.mainFrame())) {
        blocked = true
        return await r.abort()
      }
      if (!req.isNavigationRequest()) return await r.fallback()
      if (frame === page.mainFrame() && url.origin === origin && !url.username && !url.password) {
        const response = await r.fetch({maxRedirects:0, timeout:5500})
        const headers = response.headers()
        if (response.ok() && /^text\/(?:html|plain)\b/i.test(headers['content-type'] || '') &&
            !headers['content-disposition'] && !headers.refresh) return await r.fulfill({response})
      }
    } catch {}
    blocked = true
    await r.abort().catch(()=>{})
  }
  await context.route('**/*', route)
  page.on('popup', closePopup).on('download', cancel).on('filechooser', file).on('dialog', dismiss)
  try {
    await perform()
    await page.waitForLoadState('domcontentloaded', {timeout:6000})
    await page.waitForTimeout(150)
  } finally {
    page.off('popup', closePopup).off('download', cancel).off('filechooser', file).off('dialog', dismiss)
    await context.unroute('**/*', route)
    if (blocked) fail('blocked')
  }
}

async function interact(page, action, previous, current) {
  const index = previous?.refs.indexOf(action.ref) ?? -1
  if (index < 0) fail('stale')
  const {op,value} = action
  const target = await current.evaluateHandle((now,{before,index,approved})=>{
    // A user could have approved a different record while a site kept its
    // submit control mounted. Check the same redacted evidence again.
    if (approved && (now.view.text !== before.view.text || now.view.title !== before.view.title)) return null
    const a = before.entries[index], b = now.entries[index]
    return now.href === before.href && a?.el === b?.el && a?.identity === b?.identity ? b.el : null
  }, {before:previous.handle,index,approved:action.approved===true})
  try {
    const el = target.asElement()
    if (!el) fail('stale')
    const {role} = await current.evaluate((now,i)=>now.view.controls[i], index)
    const opts = {timeout:4000}
    await guarded(page, action.origin, action.approved===true, async()=>{
      if (op === 'scroll') return el.scrollIntoViewIfNeeded(opts)
      if (op === 'click' && ['link','button'].includes(role)) return el.click(opts)
      if (op === 'check' && ['checkbox','radio'].includes(role)) return el.setChecked(value !== 'false',opts)
      if (op === 'fill' && role === 'textbox' && typeof value === 'string' && value.length <= 1000 &&
          !/(?:[a-z][\w+.-]*:|\/\/|[\p{Cc}])/iu.test(value)) return el.fill(value,opts)
      if (op === 'select' && role === 'combobox') {
        const choice = await current.evaluate((now,{index,value})=>now.entries[index].options.find(o=>o.name===value)?.index,{index,value})
        if (choice !== undefined) return el.selectOption({index:choice},opts)
      }
      fail('blocked')
    })
  } finally { await target.dispose().catch(()=>{}) }
}

export async function pageAction(page, action) {
  const previous = observed.get(page)
  observed.delete(page)
  let current
  try {
    const {kind} = action
    const jobsQuery=kind==='linkedin_jobs'?action.query:undefined
    const origin=jobsQuery?'https://www.linkedin.com':action.origin
    if(kind==='linkedin_jobs'){
      if(typeof jobsQuery!=='string'||!jobsQuery.trim()||jobsQuery.length>150||new URL(page.url()).origin!==origin)fail('blocked')
      const ready=await page.waitForFunction(()=>!!document.querySelector('a[href*="/jobs/view/"],input[type=password],input[autocomplete=one-time-code],[role=dialog],.jobs-search-no-results-banner')||
        /authwall|login|checkpoint|challenge/i.test(location.pathname),null,{timeout:5000}).catch(()=>null)
      await ready?.dispose()
      if(/authwall|login|checkpoint|challenge|\/uas\//i.test(new URL(page.url()).pathname))return {login:true,jobs:[]}
    }
    const snapshot = async()=>{
      const url = new URL(page.url())
      if (!/^https?:$/.test(url.protocol) || url.origin !== origin || url.username || url.password) fail('blocked')
      return page.evaluateHandle(inspect,{origin,jobsQuery})
    }
    current = await snapshot()
    if(jobsQuery)return current.evaluate(s=>s.view.login?{login:true,jobs:[]}:s.view)
    if (kind === 'interact') {
      if (await current.evaluate(s=>s.view.login)) fail('login')
      await interact(page, action, previous, current)
      await current.dispose().catch(()=>{})
      current = await snapshot()
    } else if (kind !== 'observe') fail('blocked')
    if(action.expected&&!await current.evaluate((s,url)=>s.view.login||s.href===url,action.expected))fail('stale')
    const view = await current.evaluate(s=>s.view)
    if (!view.login) {
      const refs = view.controls.map(c=>c.ref = randomBytes(8).toString('hex'))
      observed.set(page,{refs,handle:current})
      current = null
    }
    return view
  } catch (e) {
    fail(['login','blocked'].includes(e.code) ? e.code : 'stale')
  } finally {
    await previous?.handle.dispose().catch(()=>{})
    await current?.dispose().catch(()=>{})
  }
}
