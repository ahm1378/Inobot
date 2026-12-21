import {build} from 'esbuild'
import {chmod,copyFile,mkdir,mkdtemp,readdir,readFile,rm,unlink,writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

function buildIcoFromPng(png,size=192){
  const header=Buffer.alloc(22)
  header.writeUInt16LE(0,0)
  header.writeUInt16LE(1,2)
  header.writeUInt16LE(1,4)
  header.writeUInt8(size>=256?0:size,6)
  header.writeUInt8(size>=256?0:size,7)
  header.writeUInt8(0,8)
  header.writeUInt8(0,9)
  header.writeUInt16LE(1,10)
  header.writeUInt16LE(32,12)
  header.writeUInt32LE(png.byteLength,14)
  header.writeUInt32LE(22,18)
  return Buffer.concat([header,png])
}

function buildIosMobileConfig(iconBase64){
  const origin = new URL(process.env.BASE_URL || 'https://app.inobot.example')
  if (origin.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(origin.hostname)) {
    throw new Error('Use an HTTPS origin for mobile profiles')
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
      <key>Icon</key>
      <data>${iconBase64}</data>
      <key>IsRemovable</key>
      <true/>
      <key>Label</key>
      <string>همراه</string>
      <key>PayloadDescription</key>
      <string>افزودن برنامهٔ تمام‌صفحهٔ همراه به صفحهٔ اصلی iOS</string>
      <key>PayloadDisplayName</key>
      <string>همراه (Web App)</string>
      <key>PayloadIdentifier</key>
      <string>org.inobot.hamrah.webclip</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>3f7e91c2-5b1a-4d8c-8e34-19a0b4c7d202</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>Precomposed</key>
      <true/>
      <key>URL</key>
      <string>${origin.origin}/?app=1</string>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>نصب میان‌بر تمام‌صفحهٔ همراه (کامپیوتری که از شما یاد می‌گیرد) روی آیفون و آیپد.</string>
  <key>PayloadDisplayName</key>
  <string>همراه — نسخهٔ iOS</string>
  <key>PayloadIdentifier</key>
  <string>org.inobot.hamrah.mobile</string>
  <key>PayloadOrganization</key>
  <string>Hamrah</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>8a2c31e0-7d4b-4f9e-9a12-45c8e0f19a01</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`
}

await mkdir('dist',{recursive:true})
await build({entryPoints:['web/main.jsx'],bundle:true,format:'esm',target:'es2022',minify:true,external:['/hamrah-story.webp'],loader:{'.woff2':'file'},outdir:'dist',legalComments:'eof'})
await Promise.all(['index.html','mark.svg','manifest.webmanifest','icon-192.png','icon-512.png','hamrah-journey.webp','hamrah-story.webp','hamrah-night.webp'].map(name=>copyFile('web/'+name,'dist/'+name)))

const archive='dist/hamrah-device.zip'
const coding='dist/coding.zip'
await unlink(coding).catch(e=>{if(e.code!=='ENOENT')throw e})
execFileSync('zip',['-q','-X',coding,'Code.command','devices/client.mjs','devices/advisors.mjs','devices/protocol.mjs','devices/workspace.mjs','devices/coding.mjs','devices/coding-contract.mjs','devices/mac-presence.mjs','devices/mac-discovery.mjs','docs/coding.md'])
await unlink(archive).catch(e=>{if(e.code!=='ENOENT')throw e})
execFileSync('zip',['-q','-X',archive,'Share.command','devices/share.mjs','devices/screen-protocol.mjs','devices/macos/build.sh','devices/macos/Info.plist','devices/macos/Hamrah.swift','devices/macos/Action.swift','Connect.command','devices/client.mjs','devices/advisors.mjs','devices/protocol.mjs','devices/workspace.mjs','docs/devices.md','docs/screens.md','docs/computer.md','docs/rakazo.md'])

await copyFile('output/install/Hamrah.dmg','dist/Hamrah.dmg').catch(async e=>{
  if(e.code!=='ENOENT')throw e
  await unlink('dist/Hamrah.dmg').catch(err=>{if(err.code!=='ENOENT')throw err})
})

const stageRoot=await mkdtemp(path.join(os.tmpdir(),'hamrah-pkg-'))
try{
  const iconPng=await readFile('web/icon-192.png')
  const deviceFiles=['client.mjs','advisors.mjs','protocol.mjs','workspace.mjs']

  // 1. macOS Download Bundle (dist/Hamrah-macOS.zip)
  const macDir=path.join(stageRoot,'Hamrah-macOS')
  await mkdir(path.join(macDir,'devices/macos'),{recursive:true})
  if(existsSync('output/install/Hamrah.dmg'))await copyFile('output/install/Hamrah.dmg',path.join(macDir,'Hamrah.dmg'))
  await copyFile('desktop-mac/README-macOS.txt',path.join(macDir,'README-macOS.txt'))
  await copyFile('Connect.command',path.join(macDir,'Connect.command'))
  await copyFile('Share.command',path.join(macDir,'Share.command'))
  await chmod(path.join(macDir,'Connect.command'),0o755)
  await chmod(path.join(macDir,'Share.command'),0o755)
  for(const f of [...deviceFiles,'share.mjs','screen-protocol.mjs'])await copyFile('devices/'+f,path.join(macDir,'devices',f))
  for(const f of ['build.sh','Info.plist','Hamrah.swift','Action.swift'])await copyFile('devices/macos/'+f,path.join(macDir,'devices/macos',f))
  const macZip=path.resolve('dist/Hamrah-macOS.zip')
  await unlink(macZip).catch(e=>{if(e.code!=='ENOENT')throw e})
  execFileSync('zip',['-q','-r','-X',macZip,'Hamrah-macOS'],{cwd:stageRoot})

  // 2. Windows Download Bundle (dist/Hamrah-Windows.zip)
  const winDir=path.join(stageRoot,'Hamrah-Windows')
  await mkdir(path.join(winDir,'devices'),{recursive:true})
  for(const f of ['Hamrah.cmd','Install-Desktop-App.cmd','Install-Hamrah-Desktop.ps1','Connect-Windows.cmd']){
    const raw=await readFile('desktop-windows/'+f,'utf8')
    await writeFile(path.join(winDir,f),raw.replace(/\r?\n/g,'\r\n'),'utf8')
  }
  const winReadme=await readFile('desktop-windows/README-Windows.txt','utf8')
  await writeFile(path.join(winDir,'README-Windows.txt'),'\ufeff'+winReadme.replace(/\r?\n/g,'\r\n'),'utf8')
  await writeFile(path.join(winDir,'hamrah.ico'),buildIcoFromPng(iconPng,192))
  for(const f of deviceFiles)await copyFile('devices/'+f,path.join(winDir,'devices',f))
  const winZip=path.resolve('dist/Hamrah-Windows.zip')
  await unlink(winZip).catch(e=>{if(e.code!=='ENOENT')throw e})
  execFileSync('zip',['-q','-r','-X',winZip,'Hamrah-Windows'],{cwd:stageRoot})

  // 3. Mobile (iOS & Android) Download Bundle (dist/Hamrah-Mobile.zip)
  const mobDir=path.join(stageRoot,'Hamrah-Mobile')
  await mkdir(path.join(mobDir,'devices'),{recursive:true})
  await writeFile(path.join(mobDir,'Hamrah-iOS.mobileconfig'),buildIosMobileConfig(iconPng.toString('base64')),'utf8')
  await copyFile('mobile/Hamrah-Mobile-Guide.html',path.join(mobDir,'Hamrah-Mobile-Guide.html'))
  await copyFile('mobile/README-Mobile.txt',path.join(mobDir,'README-Mobile.txt'))
  await copyFile('mobile/Connect-Android-Termux.sh',path.join(mobDir,'Connect-Android-Termux.sh'))
  await chmod(path.join(mobDir,'Connect-Android-Termux.sh'),0o755)
  for(const f of deviceFiles)await copyFile('devices/'+f,path.join(mobDir,'devices',f))
  const mobZip=path.resolve('dist/Hamrah-Mobile.zip')
  await unlink(mobZip).catch(e=>{if(e.code!=='ENOENT')throw e})
  execFileSync('zip',['-q','-r','-X',mobZip,'Hamrah-Mobile'],{cwd:stageRoot})
}finally{
  await rm(stageRoot,{recursive:true,force:true})
}

await chmod('dist',0o755)
for(const entry of await readdir('dist'))await chmod('dist/'+entry,0o644)
