// Private systemd socket service. All CLI operations run as a single seat UID.
// No HTTP, no forwarded process environment and no logging of subprocess output.
import {studioFormat,normalizeStudio} from './studio-format.mjs'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {lstatSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {mkdtemp, rm} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const denied = {ok:false, error:'denied'}
const fail = error => ({ok:false, error})
const state = connected => ({ok:true, connected})
const hex = /^[a-f0-9]{64}$/
const fields = new Map([
  ['status', []], ['start', []], ['finish', ['session','code']], ['cancel', ['session']],
  ['disconnect', []], ['model', ['prompt']],
])
function valid(input) {
  const keys = fields.get(input?.op)
  if (!keys || typeof input.owner !== 'string' || !hex.test(input.owner)) return false
  if (Object.keys(input).length !== keys.length + 2 || !keys.every(key => typeof input[key] === 'string')) return false
  if (keys.includes('session') && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.session)) return false
  if (input.op === 'finish') return /^[\x21-\x7e]{1,4096}$/.test(input.code)
  if (input.op === 'model') return input.prompt.length <= 98000 && !!input.prompt.trim() && !input.prompt.includes('\0')
  return true
}

// Only the first explicit login can claim an empty directory. A missing marker
// in a populated home is unsafe, even after logout or a server restart.
function checkOwner(home,owner,claim) {
  const dir = lstatSync(home)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) return 'denied'
  const marker = join(home,'.hamrah-owner')
  const file = lstatSync(marker,{throwIfNoEntry:false})
  if (file) {
    if (!file.isFile() || file.uid !== dir.uid || (file.mode & 0o077) || file.size !== 64) return 'denied'
    return readFileSync(marker,'ascii') === owner ? 'bound' : 'denied'
  }
  if (readdirSync(home).length) return 'denied'
  if (claim) writeFileSync(marker,owner,{flag:'wx',mode:0o600,flush:true})
  return 'empty'
}

// A login URL must be a complete token, never a partial network chunk. Check
// the parsed origin as well as the literal prefix. Do not return CLI prose.
function googleURL(...streams) {
  const links = new Set(streams.flatMap(text=>{
    const clean = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'')
    return clean.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s<>"'\x00-\x1f]+(?=[\s<>"'\x00-\x1f])/g) || []
  }))
  if (links.size > 1) throw Error()
  if (!links.size) return
  const [url] = links
  if (url.length > 16384 || new URL(url).origin !== 'https://accounts.google.com') throw Error()
  return url
}

function launch(cli, env, cwd, args, timeout, input) {
  const interactive = input === undefined
  const proc = spawn(cli, args, {cwd, env, shell:false, detached:true, stdio:['pipe','pipe','pipe']})
  const done = Promise.withResolvers()
  const url = Promise.withResolvers()
  let out = '', err = '', size = 0, ended = false, killed = false, timer, linked = false
  function stop() {
    if (ended || killed) return
    killed = true
    try { process.kill(-proc.pid,'SIGKILL') } catch { proc.kill('SIGKILL') }
  }
  function limit(ms) {
    clearTimeout(timer)
    if (!ended) timer = setTimeout(stop,ms)
  }
  function close(code) {
    ended = true
    clearTimeout(timer)
    url.resolve(null)
    done.resolve({code:killed ? null : code, text:!interactive && code === 0 ? out : ''})
  }
  function read(chunk,stderr) {
    size += chunk.length
    if (size > (interactive ? 131072 : 2097152)) return stop()
    if (linked) return
    if (!stderr) out += chunk
    else if (interactive) err += chunk
    if (interactive) {
      try {
        const link = googleURL(out,err)
        if (link) {
          linked = true
          out = err = ''
          url.resolve(link)
        }
      } catch { stop() }
    }
  }
  proc.stdin.on('error',()=>{})
  proc.stdout.setEncoding('utf8').on('data',data=>read(data,false))
  proc.stderr.setEncoding('utf8').on('data',data=>read(data,true))
  proc.once('error',()=>close(null))
  proc.once('close',close)
  limit(timeout)
  if (!interactive) proc.stdin.end(input)
  return {done:done.promise, url:url.promise, stop, limit, send:code=>proc.stdin.end(code+'\n')}
}

const strict = {toolPermission:'strict',permissions:{
  deny:['read_file(*)','write_file(*)','read_url(*)','execute_url(*)','command(*)','mcp(*)'],
}}
const modelArgs = ['--input-format','stream-json','--output-format','stream-json','--mode','plan',
  '--sandbox','--disable-slash-commands','--settings',JSON.stringify(strict)]

// Keep these fixed contracts in sync with requestEdit in devices/coding.mjs.
// The isolated service has no access to the application or its dependencies.
const object = properties => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const string = {type:'string'}
const acceptance = object({criteria:string,module:string,suite:string,tests:string})
const implementation = object({edits:{type:'array',minItems:1,items:object({name:string,text:string})}})
function invocation(prompt) {
  // editPrompt appends a single JSON record after the instructions. Only the
  // top-level phase selects a schema. Never infer it from untrusted source text.
  const boundary = prompt.indexOf('\n\n')
  if (boundary < 0) return modelArgs
  let task
  try { task = JSON.parse(prompt.slice(boundary+2)) } catch { return modelArgs }
  const schema = task?.phase==='acceptance' ? acceptance :
    task?.phase==='implement' || typeof task?.report==='string' ? implementation : null
  return schema ? [...modelArgs,'--json-schema',JSON.stringify(schema)] : modelArgs
}
function response(text) {
  try {
    const events = text.trim().split('\n').map(line=>JSON.parse(line))
    if (events.some(e=>e.step_update?.step_type==='tool' || e.step_update?.tool_info || e.step_update?.subagent_info)) return
    const last = events.pop()
    if (last?.event!=='result' || events.some(e=>e.event==='result')) return
    const result = last.result
    if (result?.status==='SUCCESS' && typeof result.response==='string' && result.response.trim()) {
      return result.response.trim()
    }
  } catch {}
}

export function createAccount({home, cli='/opt/hamrah/agy-account/agy', ttl=300000}) {
  const env = {HOME:home, PATH:'/opt/hamrah/agy-account:/opt/hamrah/agy-runtime:/usr/bin:/bin',LANG:'C.UTF-8'}
  if (process.env.USER) env.USER = process.env.USER
  const run = (args,ms,input='',cwd=home) => launch(cli,env,cwd,args,ms,input).done
  let busy = false, pending, connected = false
  async function check() {
    const {code} = await run(['login','--status'],13000)
    connected = code===0
    if (code===null) throw Error()
    return connected
  }
  async function begin() {
    const child = launch(cli,env,home,['login','--no-browser'],35000)
    const url = await child.url
    if (!url) return fail('login')
    const reply = {...state(false),session:randomUUID(),url,expires:Date.now()+ttl}
    pending = {child,reply}
    child.limit(ttl)
    child.done.then(()=>{if(pending?.child===child) pending=undefined})
    return reply
  }
  async function model(prompt) {
    const dir = await mkdtemp(join(tmpdir(),'agy-text-'))
    try {
      const format=studioFormat(prompt)
      const input = JSON.stringify({event:'user',message:{content:format?.prompt||prompt}})+'\n'
      const args=format?[...modelArgs,'--json-schema',JSON.stringify(format.schema)]:invocation(prompt)
      const {code,text} = await run(args,prompt.startsWith('Hamrah Studio v1. Repository ')?570000:250000,input,dir)
      const content = code===0 && response(text)
      if (!content) {
        connected = false
        return fail('model')
      }
      return {...state(true),content:normalizeStudio(content,format)}
    } finally { await rm(dir,{recursive:true,force:true}) }
  }
  return async request => {
    if (!valid(request)) return denied
    const {op,owner,session} = request
    try {
      const binding = checkOwner(home,owner,op==='start')
      if (binding==='denied') return denied
      if (busy) return fail('busy')
      busy = true
      try {
        if (op==='finish' || op==='cancel') {
          if (!pending || pending.reply.session!==session) return fail('expired')
          const {child,reply} = pending
          pending = undefined
          if (op==='cancel' || Date.now()>=reply.expires) {
            child.stop()
            await child.done
            return op==='cancel' ? state(false) : fail('expired')
          }
          child.limit(30000)
          child.send(request.code)
          const {code} = await child.done
          if (code !== 0 || !await check()) return fail('login')
          return state(true)
        }
        if (pending) {
          if (op==='start') return pending.reply
          if (op==='status') return state(false)
          return fail('busy')
        }
        if (op==='status') return state(binding==='bound' && await check())
        if (op==='start') return binding==='bound' && await check() ? state(true) : await begin()
        if (op==='disconnect') {
          connected = false
          if (binding==='empty') return state(false)
          const {code} = await run(['logout'],30000)
          return code===0 && !await check() ? state(false) : fail('login')
        }
        if (binding==='empty' || !(connected || await check())) return fail('login')
        return await model(request.prompt)
      } finally { busy = false }
    } catch { return fail('unavailable') }
  }
}

export function accountServer(handle) {
  const server = createServer({allowHalfOpen:true}, socket=>{
    const parts = []
    let size = 0, submitted = false
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(8000,()=>socket.destroy())
    function submit(invalid=false) {
      if (submitted) return
      submitted = true
      socket.setTimeout(0)
      function reply(result) { if (!socket.destroyed) socket.end(JSON.stringify(result)+'\n') }
      try {
        if (invalid) return reply(denied)
        const request = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)))
        handle(request).then(reply,()=>reply(fail('unavailable')))
      } catch { reply(denied) }
    }
    socket.on('data',chunk=>{
      if (submitted) return
      size += chunk.length
      if (size > 600000) return submit(true)
      const line = chunk.indexOf(10)
      if (line===-1) parts.push(chunk)
      else {
        parts.push(chunk.subarray(0,line))
        submit(!!chunk.subarray(line+1).toString().trim())
      }
    })
    socket.once('end',()=>submit())
  })
  server.maxConnections = 12
  return server
}

if (import.meta.main) {
  process.umask(0o077)
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') process.exit(1)
  accountServer(createAccount({home:process.env.HOME})).listen({fd:3})
}
