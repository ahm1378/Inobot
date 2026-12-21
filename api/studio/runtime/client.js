'use strict'
const $ = id => document.getElementById(id)
const node = (tag,text) => {
  const el=document.createElement(tag)
  if(text!=null)el.textContent=String(text)
  return el
}
const fmt = new Intl.NumberFormat('fa-IR',{maximumFractionDigits:8})
const show = value => value==null?'—':typeof value==='number'?fmt.format(value):typeof value==='boolean'?value?'بله':'خیر':String(value)
const search = value => value.normalize('NFKC').toLowerCase().replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/[۰-۹٠-٩]/g,d=>d.charCodeAt(0)&15).replace(/[\s‌]+/g,' ')
const editor=$('editor'),form=$('action-form'),controls=form.elements,submit=form.querySelector('button[type=submit]')
let data,signingUp=false,currentKey,sort,busy=false,operation,timer,rows=[]
function notify(text){
  clearTimeout(timer)
  $('notice').textContent=text
  timer=setTimeout(()=>$('notice').textContent='',6000)
}
async function request(path,body){
  const r=await fetch('./api/'+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})
  const result=await r.json()
  if(!r.ok)throw Object.assign(Error(result.error||'درخواست انجام نشد.'),{status:r.status})
  return result
}
function mode(register){
  signingUp=register
  $('login').setAttribute('aria-pressed',String(!register))
  $('register').setAttribute('aria-pressed',String(register))
  $('heading').textContent=register?'حساب جدید':'خوش آمدید'
  $('auth-submit').querySelector('span').textContent=register?'ساخت حساب':'ورود به حساب'
  $('password').autocomplete=register?'new-password':'current-password'
  $('hint').hidden=!register
  $('auth-error').textContent=''
}
function clearPrivate(){
  editor.close()
  $('fields').replaceChildren()
  $('auth').reset()
  for(const id of ['username','avatar','metrics','actions','tabs','tables','notice','issue'])$(id).replaceChildren()
  $('query').value=''
  currentKey=sort=operation=null
  rows=[]
  mode(false)
}
function render(next){
  data=next
  const {spec,user,view}=data
  document.title=spec.title
  $('title').textContent=$('brand').textContent=spec.title
  $('description').textContent=$('subtitle').textContent=spec.description
  $('loading').hidden=true
  $('guest').hidden=!!user
  $('workspace').hidden=!user
  if(!user){clearPrivate();return}
  $('avatar').textContent=[...user.name][0].toUpperCase()
  $('username').textContent=user.name
  $('metrics').replaceChildren(...view.metrics.map(m=>{
    const card=node('article'),v=node('bdi',show(m.value))
    v.dir='auto'
    card.append(node('span',m.label),v)
    if(m.unit)card.append(node('small',m.unit))
    return card
  }))
  $('actions').replaceChildren(...spec.actions.map((a,index)=>{
    const b=node('button')
    b.dataset.action=a.key
    if(index===0){
      b.className='primary'
      b.append(node('span','＋'))
    }
    b.append(node('bdi',a.label))
    b.onclick=()=>openEditor(a)
    return b
  }))
  if(!view.tables.some(t=>t.key===currentKey))currentKey=view.tables[0]?.key
  $('panel').hidden=!view.tables.length
  $('tabs').replaceChildren(...view.tables.map(t=>{
    const b=node('button')
    b.dataset.tab=t.key
    b.append(node('bdi',t.label),node('span',fmt.format(t.rows.length)))
    b.onclick=()=>{
      currentKey=t.key
      sort=null
      $('query').value=''
      table()
    }
    return b
  }))
  table()
}
const active=()=>data.view.tables.find(t=>t.key===currentKey)
function table(){
  const t=active()
  if(!t)return
  for(const b of $('tabs').children)b.setAttribute('aria-pressed',String(b.dataset.tab===currentKey))
  const term=search($('query').value.trim())
  rows=t.rows.filter(row=>!term||t.columns.some(c=>search(show(row[c.key])).includes(term)))
  const root=node('table'),head=root.createTHead().insertRow()
  root.dataset.table=t.key
  for(const c of t.columns){
    const th=node('th'),b=node('button',c.label)
    th.scope='col'
    if(sort?.key===c.key){
      th.setAttribute('aria-sort',sort.order===1?'ascending':'descending')
      b.append(node('span',sort.order===1?'↑':'↓'))
      rows.sort((a,b)=>{
        const x=a[c.key],y=b[c.key]
        return sort.order*(typeof x==='number'&&typeof y==='number'?x-y:show(x).localeCompare(show(y),'fa',{numeric:true}))
      })
    }
    b.onclick=()=>{sort={key:c.key,order:sort?.key===c.key?-sort.order:1};table()}
    th.append(b)
    head.append(th)
  }
  const body=root.createTBody()
  for(const row of rows){
    const tr=body.insertRow()
    for(const c of t.columns)tr.insertCell().append(node('bdi',show(row[c.key])))
  }
  $('csv').disabled=!rows.length
  $('empty').hidden=!!rows.length
  $('empty').querySelector('p').textContent=term?'نتیجه‌ای برای این جست‌وجو پیدا نشد.':'هنوز چیزی در این جدول ثبت نشده.'
  $('tables').replaceChildren(root)
}
function csvCell(value){
  let s=String(value??'')
  if(typeof value==='string'&&/^[\s\u0000-\u001f]*[=+@-]/.test(s))s="'"+s
  return '"'+s.replaceAll('"','""')+'"'
}
$('csv').onclick=()=>{
  const t=active()
  const csv=[t.columns.map(c=>c.label),...rows.map(r=>t.columns.map(c=>r[c.key]))].map(r=>r.map(csvCell).join(',')).join('\r\n')
  const link=node('a')
  link.download='table.csv'
  link.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}))
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),30000)
}
function field(f){
  const label=node('label',f.label),choice=f.ref||f.type==='select'
  const input=node(choice?'select':'input')
  input.name=f.key
  input.dir='auto'
  input.required=f.type!=='checkbox'&&f.required!==false
  if(choice){
    const table=data.view.tables.find(t=>t.key===f.ref)
    let options
    if(f.ref){
      const fallback=table?.columns.find(c=>c.key!=='id')?.key
      options=(table?.rows||[]).filter(r=>r.id!=null).map(r=>{
        const title=r.title??r.name??r[fallback]
        return [r.id,title?String(title)+' · '+r.id:String(r.id)]
      })
    }else options=(f.options||[]).map(o=>[o,o])
    input.add(new Option(options.length?'انتخاب کن':'گزینه‌ای موجود نیست',''))
    for(const [key,text] of options)input.add(new Option(text,String(key)))
    if(!options.length&&table)label.append(node('small','اول در «'+table.label+'» یک مورد ثبت کن.'))
  }else{
    input.type=f.type
    if(f.type==='number'){
      input.step='any'
      if(f.min!=null)input.min=f.min
      if(f.max!=null)input.max=f.max
    }
    if(f.type==='checkbox'){
      label.className='check'
      label.prepend(input)
      return label
    }
    if(f.type==='password'){input.autocomplete='current-password';input.dir='ltr'}
  }
  label.append(input)
  return label
}
function openEditor(action){
  if(busy)return
  operation=action
  $('caption').textContent=action?.label||'حذف حساب من'
  $('issue').textContent=''
  if(action){
    $('fields').replaceChildren(...action.fields.map(field))
    submit.textContent='ثبت'
  }else{
    $('fields').replaceChildren(node('p','تمام اطلاعات این حساب برای همیشه پاک می‌شود. برای تأیید، رمز عبورت را وارد کن.'),field({type:'password',label:'رمز عبور',key:'password'}))
    submit.textContent='حذف دائمی حساب'
  }
  submit.classList.toggle('danger',!action)
  editor.showModal()
}
async function update(path,body){
  if(busy)return
  busy=true
  const auth=!$('guest').hidden
  const button=editor.open?submit:auth?$('auth-submit'):$('reload')
  button.disabled=true
  $('issue').textContent=$('auth-error').textContent=''
  let wrote=false
  try{
    if(path){
      await request(path,body)
      wrote=true
      editor.close()
      $('password').value=''
      if(path==='save')$('query').value=''
    }
    render(await request('state'))
    if(path==='save')notify('تغییرات ذخیره شد.')
  }catch(e){
    if(wrote||(e.status===401&&path==='save')){
      clearPrivate()
      data=null
      $('workspace').hidden=$('guest').hidden=true
      $('loading').hidden=false
    }
    const message=e.status?e.message:'اتصال برقرار نشد. صفحه را دوباره بارگذاری کن.'
    if(!$('loading').hidden){
      $('loading').querySelector('p').textContent=wrote?'تغییر ثبت شد. برای دیدن نتیجه، صفحه را تازه کن.':message
      $('retry').hidden=false
    }else if(editor.open){
      $('issue').textContent=message+(e.status===409?' فرم را ببند و اطلاعات را تازه کن.':'')
    }else if(auth)$('auth-error').textContent=message
    else notify(message)
  }finally{button.disabled=busy=false}
}
$('query').oninput=table
$('login').onclick=()=>mode(false)
$('register').onclick=()=>mode(true)
$('logout').onclick=()=>update('logout',{workspace:data.user.id})
$('profile').title='مدیریت حساب'
$('profile').onclick=()=>openEditor(null)
$('reload').onclick=$('retry').onclick=()=>update()
$('dismiss').onclick=()=>{if(!busy)editor.close()}
editor.oncancel=e=>{if(busy)e.preventDefault()}
$('auth').onsubmit=e=>{
  e.preventDefault()
  update(signingUp?'register':'login',{name:$('name').value.trim(),password:$('password').value})
}
form.onsubmit=e=>{
  e.preventDefault()
  if(!operation)return update('delete-account',{workspace:data.user.id,password:controls.namedItem('password').value})
  const values=Object.create(null)
  for(const f of operation.fields){
    const el=controls.namedItem(f.key)
    if(el.type==='checkbox')values[f.key]=el.checked
    else if(el.value.trim())values[f.key]=el.type==='number'?el.valueAsNumber:el.value.trim()
  }
  update('save',{workspace:data.user.id,version:data.version,action:operation.key,data:values})
}
update()
