import {firefox} from 'playwright-core'
import {mkdir} from 'node:fs/promises'
const secret=process.env.BROWSER_TOKEN
if(!/^[a-f0-9]{64}$/.test(secret||''))throw Error('Missing internal browser key')
delete process.env.BROWSER_TOKEN
await mkdir('/tmp/user',{recursive:true,mode:0o700})
const server=await firefox.launchServer({
 host:'0.0.0.0',port:7900,wsPath:'/'+secret,headless:true,
 firefoxUserPrefs:{'media.peerconnection.enabled':false,'network.prefetch-next':false,'network.dns.disablePrefetch':true,
 'network.http.speculative-parallel-limit':0,'dom.webnotifications.enabled':false,'geo.enabled':false}
})
server.on('close',()=>process.exit(1))
