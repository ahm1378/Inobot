// Outbound HTTPS tunnels for the isolated interactive desktops. No HTTP body,
// cookies or credentials are decrypted or stored by the gateway.
import http from 'node:http'
import net from 'node:net'
import {browserURL,resolvePublic} from './public-page.mjs'
export async function destination(authority,{resolve=resolvePublic,denied=[]}={}){
  if(typeof authority!=='string'||!/^[a-z0-9.-]{3,253}:443$/i.test(authority))throw Error('invalid')
  const url=new URL(browserURL('https://'+authority.slice(0,-4)+'/'))
  const address=await resolve(url.hostname,AbortSignal.timeout(6000))
  if(denied.includes(address)||!net.isIP(address))throw Error('invalid')
  return address
}
export function gateway(denied){
  const server=http.createServer({headersTimeout:12000,maxHeaderSize:8192},(req,res)=>{res.writeHead(403,{connection:'close'});res.end()})
  server.maxConnections=360
  server.on('clientError',(_,socket)=>socket.destroy())
  server.on('connect',async(req,client,head)=>{
    let upstream
    const destroy=()=>{upstream?.destroy();client.destroy()}
    client.on('close',()=>upstream?.destroy())
    client.on('error',destroy)
    client.setTimeout(14000,destroy)
    try{
      const address=await destination(req.url,{denied})
      if(client.destroyed)return
      upstream=net.createConnection({host:address,port:443})
      upstream.on('error',destroy)
      upstream.on('close',()=>client.destroy())
      upstream.once('connect',()=>{
        if(client.destroyed)return destroy()
        client.setTimeout(180000)
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if(head.length)upstream.write(head)
        client.pipe(upstream);upstream.pipe(client)
      })
    }catch{if(!client.destroyed)client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')}
  })
  return server
}
if(import.meta.main){
  const denied=(process.env.COMPUTER_DENY_IPS||'').split(',').map(s=>s.trim())
  if(!denied.length||!denied.every(ip=>net.isIP(ip)))throw Error('Configure blocked public host addresses')
  gateway(denied).listen(3128,'0.0.0.0')
}
