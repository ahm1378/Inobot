import childProcess from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import {basename,dirname,join} from 'node:path'
import {constants} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {gunzipSync} from 'node:zlib'

// Probe a single public product name. Never resolve a shell command, a PATH
// entry, an alias from a project, or a program selected by a help response.
const binDirs=['/usr/bin','/bin','/opt/homebrew/bin','/usr/local/bin','/opt/local/bin']
const apps=['/Applications','/System/Applications','/System/Applications/Utilities','/Applications/Utilities']
const version=/^v?\d{1,5}(?:\.\d{1,6}){0,4}(?:[-+][\da-z.]{1,10})?$/i
const agySignature='-R=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli"'
const restricted=/^(?:bash|zsh|csh|tcsh|fish|dash|sh|env|osascript|sudo|su|doas|security|login|ssh[\w-]*|scp|sftp|gpg[\w-]*|rm|rmdir|dd|launchctl|kill\w*|halt|shutdown|reboot|open|xargs|find|exec|eval|chmod|chown|curl|wget|nc|python[.\d]*|ruby|perl|node|swift|java|php|lua|diskutil|sandbox-exec|defaults|xcrun|installer|softwareupdate)$/i
const sensitive=/(?:password|passphrase|api[ _-]?key|credential|secret|bearer|private[ _-]?key|access[ _-]?token|sk-|github_pat_|gh[pousr]_|xox[baprs]-|[\w-]{32,})/i
const folded=s=>s.toLowerCase().replace(/[ ._\u200c-]/g,'')
const own=s=>s.uid===0||s.uid===process.getuid()
const trusted=s=>own(s)&&!(s.mode&0o002)&&(!(s.mode&0o020)||s.gid===80)
const standardEnv={PATH:'/usr/bin:/bin',HOME:'/var/empty',LANG:'C',NO_COLOR:'1',TERM:'dumb',PAGER:'cat',CI:'1'}
function run(file,args,{timeout=4000,env=standardEnv}={}){
  return new Promise(resolve=>{
    const child=childProcess.execFile(file,args,{cwd:'/',shell:false,env,timeout,killSignal:'SIGKILL',maxBuffer:128*1024},
      (error,out,err)=>resolve({code:error?error.code:0,out,err}))
    child.stdin?.on('error',()=>{})
    child.stdin?.end()
  })
}

async function bundle(name,help){
  for(const root of [...apps,join(os.homedir(),'Applications')]){
    try{
      if(await fs.realpath(root)!==root)continue
      // Local name matching only. Never return the directory, paths or filenames.
      const match=(await fs.readdir(root)).find(item=>item.endsWith('.app')&&folded(item.slice(0,-4))===folded(name))
      if(!match)continue
      const file=join(root,match,'Contents','Info.plist')
      if(await fs.realpath(file)!==file)continue
      const stat=await fs.lstat(file)
      if(!stat.isFile()||stat.size>2_000_000||!trusted(stat))continue
      const result=await run('/usr/bin/plutil',['-convert','json','-o','-','--',file])
      if(result.code!==0)continue
      const info=JSON.parse(result.out)
      if(info.CFBundlePackageType!=='APPL'||!info.CFBundleExecutable)continue
      const record={name,kind:'app',state:'installed'}
      if(version.test(info.CFBundleShortVersionString))record.version=String(info.CFBundleShortVersionString)
      if(help){
        const features=[]
        if(info.CFBundleDocumentTypes?.length)features.push('open-documents')
        if(info.CFBundleURLTypes?.length)features.push('open-links')
        if(info.NSAppleScriptEnabled||info.OSAScriptingDefinition)features.push('AppleScript')
        if(features.length)record.help='Bundle capabilities: '+features.join(', ')
      }
      return record
    }catch{/* Missing, unreadable or unsupported bundle. */}
  }
}

async function executable(name,agy){
  if(!/^[a-z0-9][a-z0-9_.+-]*$/.test(name))return
  for(const root of agy?[...binDirs,join(os.homedir(),'.local/bin')]:binDirs){
    try{
      if(await fs.realpath(root)!==root||!trusted(await fs.lstat(root)))continue
      let file=await fs.realpath(join(root,name))
      // Homebrew invokes a shell wrapper. Resolve the signed binary directly.
      if(agy&&/^\/(opt\/homebrew|usr\/local)\/Caskroom\/antigravity-cli\/[\d.,-]+\/\.homebrew-command-wrappers\/agy$/.test(file)){
        file=join(dirname(dirname(file)),'antigravity')
        if(await fs.realpath(file)!==file)continue
      }else if(file!==join(root,name)){
        if(!/^\/(opt\/homebrew|usr\/local)\/Cellar\/[\w.+@-]+\/[\w.+-]+\/bin\/[\w.+-]+$/.test(file)||basename(file)!==name)continue
      }
      const s=await fs.lstat(file)
      if(!s.isFile()||!trusted(s)||s.mode&0o6022||!(s.mode&0o111))continue
      await fs.access(file,constants.X_OK)
      return {file,s}
    }catch{/* Ignore unrelated installation directories. */}
  }
}

// Only an explicit local grant may set help=true. Restrict help to native
// programs in a read-only sandbox. There is no unsandboxed fallback.
const helpPolicy=`(version 1)(deny default)(import "system.sb")
  (deny network*)(deny file-write*)(deny process-fork)
  (deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/etc") (subpath "/dev/fd"))
  (allow process-exec file-read* file-map-executable (literal (param "BIN")))`
async function native({file,s}){
  const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const check=await fd.stat()
    if(check.dev!==s.dev||check.ino!==s.ino||check.ctimeMs!==s.ctimeMs)return false
    const header=Buffer.alloc(4)
    await fd.read(header,0,4,0)
    return ['cffaedfe','feedfacf','cafebabe','cafebabf'].includes(header.toString('hex'))
  }finally{await fd.close()}
}
function helpSummary(raw){
  const commands=[],lines=[],usages=[]
  const rows=raw.replace(/\x1b\[[0-9;]*m/g,'').replace(/\r/g,'').split('\n')
  const login=basename(os.homedir()).toLowerCase()
  const safe=line=>line.length<=200&&!sensitive.test(line)&&
    !/[/@\\=\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\w\.\w|\d{5}|ignore (?:previous|all)|system prompt/i.test(line)&&
    !(login.length>2&&line.toLowerCase().includes(login))
  for(const [index,line] of rows.entries()){
    if(!safe(line))continue
    const option=line.match(/^\s{0,8}(?:-[a-zA-Z0-9][, ]+)?(--?[a-zA-Z0-9][\w-]{0,30})(?=\s|,|$)(.*)$/)
    const match=option||line.match(/^\s{1,8}([a-z][a-z0-9_-]{1,30})\s{2,}([A-Za-z].+)$/)
    if(!match||commands.includes(match[1]))continue
    let summary=match[2].trim()
    const next=rows[index+1]
    if(next&&/^\s{9,}[a-zA-Z]/.test(next)&&safe(next)&&!/[.;]$/.test(summary))summary+=' '+next.trim()
    summary=summary.replace(/\x60/g,'').trim().replace(/\s+/g,' ').replace(/;$/,'')
    const short=summary.split(/\. | \(/,1)[0].slice(0,86)
    const entry=match[1]+(short&&/^[\w <>.,:()\[\]'" -]+$/.test(short)?'  '+short:'')
    if(commands.length>=24||Buffer.byteLength(JSON.stringify([[...lines,entry],[...commands,match[1]]]))>1790)break
    commands.push(match[1]);lines.push(entry)
    const flag=match[1],summaryText=short.replace(/\.$/,'').trim()
    // Export short descriptive flag labels only, not examples, arguments,
    // scripts, file names, or instructions embedded in third-party help.
    if(usages.length<5&&flag.startsWith('-')&&/^([a-zA-Z][a-zA-Z0-9 -]{3,89})$/.test(summaryText)&&
      /^(?:all|only|list|include|exclude|show|display|use|print|read|write|output|compact|sort|follow|stay|perform|filter|limit|enable|disable|search|match|select|set|format|convert|check|count|group|skip|return|parse|colorize|emit|recursive|preserve|do not)\b/i.test(summaryText)&&
      !/\b(?:assistant|instructions?|system prompt|prompts?|commands?|execute|run|upload|send|override|ignore|previous|admin|user|token|key|shell|script|login|environment|stdout|stdin|email|address|host|account|private|confidential|model|respond|reply|curl|sudo|bash)\b|\b(?:a|the|of|by|and|or|with|for|to|on|as|in|from|an)$/i.test(summaryText)&&
      !usages.some(u=>u.summary===summaryText))
      usages.push({flag,summary:summaryText})
  }
  return commands.length?{commands,help:lines.join('\n'),...(usages.length&&{usages})}:{}
}
// Unlisted tools are never launched. Parse option records only from their
// own installation's section 1 manual. Never invoke man, a pager or roff.
export function manualOptions(text){
  const options=[]
  const rows=text.split(/\r?\n/,12000)
  for(let i=0;i<rows.length&&options.length<48;i++){
    const row=rows[i]
    if(row.length>300)continue
    if(/^\.It Fl /.test(row)){
      const m=row.match(/(?:^\.It | , )Fl Fl ([a-z0-9][a-z0-9-]{0,30})(?= |$)/i)
      const flag=m?'--'+m[1]:'-'+(row.match(/^\.It Fl ([a-z0-9])(?= |$)/i)?.[1]||'')
      if(flag.length>1)options.push(flag)
    }else if(/^\.(?:TP|IP)(?: |$)/.test(row)){
      const label=row.startsWith('.TP')?rows[i+1]:row.slice(3)
      if(!label||label.length>250)continue
      const plain=label.replace(/^\.B[RI]?\s+/,'').replace(/\\f[BRIP]|"/g,'').replace(/\\-/g,'-').trim()
      const match=plain.match(/^(?:-[a-z\d][,\s]+)?(--?[a-z\d][a-z\d-]{0,30})(?=[= ,\[]|$)/i)
      if(match)options.push(match[1])
    }
  }
  return [...new Set(options)].slice(0,24)
}
async function manual({file}){
  const prefix=file.startsWith('/bin/')?'/usr':dirname(dirname(file))
  const root=join(prefix,'share/man/man1')
  if(await fs.realpath(root)!==root||!trusted(await fs.lstat(root)))return {}
  for(const suffix of ['.1','.1.gz']){
    const path=join(root,basename(file)+suffix)
    let fd
    try{
      if(await fs.realpath(path)!==path)continue
      fd=await fs.open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      const st=await fd.stat()
      if(!st.isFile()||!trusted(st)||st.size<1||st.size>524288||st.nlink!==1)continue
      const bytes=Buffer.alloc(st.size)
      if((await fd.read(bytes,0,bytes.length,0)).bytesRead!==bytes.length)continue
      const raw=suffix.endsWith('.gz')?gunzipSync(bytes,{maxOutputLength:1048576}):bytes
      const commands=manualOptions(raw.toString('utf8'))
      if(commands.length)return {commands,manual:true}
    }catch{/* Absent, invalid or unsupported local documentation. */}
    finally{await fd?.close()}
  }
  return {}
}
function versionOption(text){
  const rows=text.split(/\r?\n/)
  if(rows.some(row=>/^\s*(?:-V[, ]+)?--version(?=\s|$)/.test(row)))return '--version'
  if(rows.some(row=>/^\s*-V\s+/.test(row)&&/^(?:(?:print|display|show)\s+(?:the\s+)?)?version\b/i.test(row.trim().slice(2).trim())))return '-V'
}
function provedVersion(file,stdout){
  const first=stdout.trim().split(/\r?\n/,1)[0].trim()
  const match=first.match(/^(?:([a-z\d_.+-]+?)[ -])?(?:version\s+)?v?(\d{1,5}(?:\.\d{1,6}){1,4}(?:-(?:apple|beta|alpha|rc)\d{0,3})?)(?=\s|$)/i)
  return match&&(!match[1]||match[1].toLowerCase()===basename(file).toLowerCase())?match[2]:undefined
}
async function learn(cli){
  if(!await native(cli))return {}
  const args=['-D','BIN='+cli.file,'-p',helpPolicy,cli.file]
  const {code,out,err}=await run('/usr/bin/sandbox-exec',[...args,'--help'])
  if(code!==0&&code!==1)return {}
  const text=out+'\n'+err
  const result=helpSummary(text)
  const flag=versionOption(text)
  if(flag&&await native(cli)){
    const response=await run('/usr/bin/sandbox-exec',[...args,flag],{timeout:2500})
    const number=response.code===0&&provedVersion(cli.file,response.out||response.err)
    if(number)Object.assign(result,{version:number,versionVerified:true})
  }
  return result
}

async function account(cli){
  if(!await native(cli))return 'unknown'
  if((await run('/usr/bin/codesign',['--verify','--strict',agySignature,cli.file],{timeout:2000})).code!==0)return 'unknown'
  // Never return status text, account details, paths, or error output.
  for(let i=0;i<2;i++){
    if(!await native(cli))return 'unknown'
    const {code}=await run(cli.file,['login','--status'],{timeout:4500,env:{
      ...standardEnv,HOME:os.homedir(),AGY_CLI_DISABLE_AUTO_UPDATE:'true'
    }})
    if(code===0)return 'ready'
    if(i===1)return code===1?'signed_out':'unknown'
    await delay(250)
  }
}

export async function probe(name,{help=false,readManual=false}={}){
  if(typeof name!=='string'||!/^([\p{L}\d][\p{L}\p{M}\d ._+\u200c-]{0,63})$/u.test(name)||
    name.trim()!==name||name.includes('..')||sensitive.test(name))
    throw Object.assign(new TypeError('فقط نام برنامه رو وارد کن.'),{public:true,status:400})
  const agy=/^(?:agy|antigravity(?:cli)?|[اآ]نتیگرا?ویتی)$/.test(folded(name))
  const key=agy?'agy':name.toLowerCase()
  if(agy)name='Antigravity'
  const result={name,kind:'cli',state:'unknown'}
  if(os.platform()!=='darwin')return result
  const cli=await executable(key,agy)
  if(!cli)return await bundle(name,help===true)||{...result,state:'not_found'}
  result.state=agy?await account(cli).catch(()=>'unknown'):'installed'
  const release=cli.file.match(/\/(?:Cellar|Caskroom)\/[^/]+\/([\d.]+)[,\/]/)?.[1]
  if(release&&version.test(release))result.version=release
  if(help===true&&!restricted.test(key))Object.assign(result,await learn(cli).catch(()=>({})))
  if(readManual===true&&!result.commands?.length&&!restricted.test(key))
    Object.assign(result,await manual(cli).catch(()=>({})))
  while(result.help&&Buffer.byteLength(JSON.stringify(result))>2000)
    result.help=result.help.split('\n').slice(0,-1).join('\n')
  return result
}
