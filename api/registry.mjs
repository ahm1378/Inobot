import {browserURL} from './public-page.mjs'
import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

// The public directory only receives the app name entered in the finder.
// No account ID, chat context, credentials or registry-supplied headers.
export async function searchConnections(query,fetcher=globalThis.fetch){
  if(typeof query!=='string'||!/^([\p{L}\d][\p{L}\p{N}_.+-]*)( [\p{L}\p{N}_.+-]+){0,4}$/u.test(query)||
    query.length<2||query.length>64||isSecret(query)||/[a-z\d_-]{32,}/i.test(query))
    fail(400,'فقط نام عمومی برنامه رو وارد کن، بدون کلید یا مشخصات حساب.')
  const source=new URL('https://registry.modelcontextprotocol.io/v0.1/servers')
  source.search=new URLSearchParams({search:query,limit:'60',version:'latest'})
  try{
    const response=await fetcher(source.href,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(10500),headers:{accept:'application/json'}})
    if(!response.ok||!response.body)throw Error()
    let size=0
    const chunks=[]
    for await(const part of response.body){
      if((size+=part.byteLength)>1024*1024)throw Error()
      chunks.push(part)
    }
    const {servers}=JSON.parse(Buffer.concat(chunks).toString())
    if(!Array.isArray(servers))throw Error()
    const seen=new Set(),results=[]
    const term=query.toLowerCase().replace(/[^a-z0-9]/g,'')
    for(const entry of servers.slice(0,60)){
      const server=entry?.server
      const meta=entry?._meta?.['io.modelcontextprotocol.registry/official']
      if(!server||meta?.isLatest===false||meta?.status&&meta.status!=='active'||
        typeof server.name!=='string'||server.name.length>150||!/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(server.name)||
        !Array.isArray(server.remotes))continue
      for(const remote of server.remotes.slice(0,8)){
        if(remote?.type!=='streamable-http'||typeof remote.url!=='string'||/[?#{}@%]/.test(remote.url)||
            remote.url.length>512||isSecret(remote.url))continue
        let url
        try{url=browserURL(remote.url)}catch{continue}
        if(seen.has(url))continue
        seen.add(url)
        const host=new URL(url).hostname.split('.')
        const score=(term&&host.at(-2)===term?6:0)+(server.name.toLowerCase().endsWith('/'+term)?2:0)
        results.push({name:server.name,url,score})
      }
    }
    return {results:results.sort((a,b)=>b.score-a.score).slice(0,10).map(({name,url})=>({name,url}))}
  }catch{fail(503,'جست‌وجوی سرویس‌ها کامل نشد. نشانی مستقیم رو وارد کن یا دوباره تلاش کن.')}
}
