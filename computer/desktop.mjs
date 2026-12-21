import {execFile, spawn} from 'node:child_process'
import {mkdir} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'

export function reject(code='invalid'){
  throw Object.assign(new Error(code),{code})
}

function run(binary,args,input){
  return new Promise((resolve,reject)=>{
    const p=execFile(binary,args,{encoding:'buffer',timeout:4500,maxBuffer:1600000},
      (err,out)=>err?reject(err):resolve(out))
    p.stdin.on('error',()=>{})
    p.stdin.end(input)
  })
}
const xdo=(...args)=>run('/usr/bin/xdotool',args)
function launch(binary,args){
  const child=spawn(binary,args,{cwd:'/work',stdio:'ignore'})
  child.on('error',()=>{})
  return child
}

let capture
export function frame(){
  if(!capture)capture=run('/usr/bin/import',['-window','root','-quality','77','jpeg:-'])
    .then(image=>{
      if(image.length<4||image.readUInt16BE()!==0xffd8||image.readUInt16BE(image.length-2)!==0xffd9)reject('failed')
      return image
    }).finally(()=>{capture=null})
  return capture
}

export async function desktop(onExit){
  for(const path of ['/tmp/runtime','/tmp/cache','/work/Downloads','/work/profile'])
    await mkdir(path,{mode:0o700,recursive:true})
  const x=launch('/usr/bin/Xvfb',[':99','-screen','0','1280x800x24','-dpi','96','-nolisten','tcp','-noreset'])
  x.once('exit',onExit)
  for(let i=0;;i++){
    try{await xdo('getdisplaygeometry');break}
    catch{if(i===90)reject('failed');await delay(60)}
  }
  await run('/usr/bin/xsetroot',['-solid','#1c344b','-cursor_name','left_ptr'])
  const wm=launch('/usr/bin/openbox',['--sm-disable'])
  wm.once('exit',onExit)
  launch('/usr/bin/tint2',[])
  await frame()
  return ()=>{wm.kill(); x.kill()}
}

// Use the X11 window class rather than a mutable page title.
export async function firefoxActive(){
  const [active,windows]=await Promise.all([
    xdo('getactivewindow'),xdo('search','--onlyvisible','--class','firefox|nightly')
  ])
  return windows.toString().trim().split('\n').includes(active.toString().trim())
}
export async function focusFirefox(maximize){
  if(!await firefoxActive().catch(()=>false)){
    const windows=await xdo('search','--class','firefox|nightly')
    const id=windows.toString().trim().split('\n').at(-1)
    if(!/^\d+$/.test(id))reject('closed')
    await xdo('windowactivate','--sync',id)
  }
  if(maximize)await run('/usr/bin/wmctrl',['-r',':ACTIVE:','-b','add,maximized_vert,maximized_horz'])
}

const keys={enter:'Return',return:'Return',tab:'Tab',escape:'Escape',space:'space',delete:'BackSpace',
  backspace:'BackSpace',forwardDelete:'Delete',left:'Left',right:'Right',up:'Up',down:'Down',
  home:'Home',end:'End',pageUp:'Page_Up',pageDown:'Page_Down'}
const mods={command:'ctrl',control:'ctrl',option:'alt',shift:'shift'}
function point(x,y){
  if(![x,y].every(v=>Number.isFinite(v)&&v>=0&&v<=1))reject()
  return ['mousemove',String(Math.round(x*1279)),String(Math.round(y*799))]
}
export function checkText(text,max){
  if(typeof text!=='string'||!text.length||text.length>max||!text.isWellFormed()||
     /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text))reject()
}
export function fields(action,...names){
  if(Object.keys(action).some(k=>k!=='kind'&&!names.includes(k)))reject()
}

export async function manual(a){
  const {kind,key,modifiers=[],delta}=a
  if(kind==='files'||kind==='terminal'){
    fields(a)
    if(kind==='files')launch('/usr/bin/pcmanfm',['/work'])
    else launch('/usr/bin/xterm',['-u8','-fa','DejaVu Sans Mono','-fs','12','-bg','#152132','-fg','#f3f5fc'])
  }else if(kind==='text'){
    fields(a,'text')
    checkText(a.text,500)
    // Keep typed text out of process arguments and never evaluate it as a command.
    await run('/usr/bin/xdotool',['type','--clearmodifiers','--delay','2','--file','-'],a.text)
  }else if(kind==='key'){
    fields(a,'key','modifiers')
    if(typeof key!=='string'||(!Object.hasOwn(keys,key)&&!/^[a-zA-Z0-9]$/.test(key))||
      !Array.isArray(modifiers)||modifiers.length>4||new Set(modifiers).size!==modifiers.length||
      modifiers.some(m=>typeof m!=='string'||!Object.hasOwn(mods,m)))reject()
    const symbols=[...new Set(modifiers.map(m=>mods[m])),keys[key]||key.toLowerCase()]
    await xdo('key','--clearmodifiers',symbols.join('+'))
  }else{
    const args=point(a.x,a.y)
    if(kind==='drag'){
      fields(a,'x','y','endX','endY')
      args.push('mousedown','1','sleep','0.06',...point(a.endX,a.endY),'sleep','0.08','mouseup','1')
    }else if(kind==='scroll'){
      fields(a,'x','y','delta')
      if(!Number.isInteger(delta)||!delta||Math.abs(delta)>1200)reject()
      args.push('click','--repeat',String(Math.ceil(Math.abs(delta)/100)),'--delay','18',delta>0?'5':'4')
    }else{
      fields(a,'x','y')
      if(kind==='click'||kind==='doubleClick')args.push('click','--repeat',kind==='click'?'1':'2','--delay','60','1')
      else if(kind!=='move')reject()
    }
    await xdo(...args)
  }
}
