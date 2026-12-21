"""Narrow Unix-only launcher. App containers never receive daemon access or Hamrah secrets."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import struct
import shutil

ROOT = Path('/opt/hamrah/apps')
ROUTES = ROOT / 'routes'
CTL = ROUTES / 'manage.sock'
LIMIT = asyncio.Semaphore(2)
LOCKS = [asyncio.Lock() for _ in range(32)]
MAX = 512 * 1024
BASE = ['--pull=never','--init','--network=none','--read-only','--user=1000:1000','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--ulimit=nofile=512:512','--ulimit=core=0','--log-driver=none']
TEST = ['--tmpfs=/tmp:rw,noexec,nosuid,nodev,mode=1777,size=256m','--shm-size=128m','--memory=850m','--memory-swap=850m','--cpus=1.5','--pids-limit=190']
LIVE = ['--tmpfs=/tmp:rw,noexec,nosuid,nodev,mode=1777,size=96m','--memory=290m','--memory-swap=290m','--cpus=0.8','--pids-limit=55','--restart=unless-stopped']

async def docker(*cmd, data=b'', timeout=24):
    child = await asyncio.create_subprocess_exec('/usr/bin/docker', *cmd,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.DEVNULL,
        env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'})
    try:
        out,_ = await asyncio.wait_for(child.communicate(data), timeout)
        if child.returncode != 0 or len(out)>MAX:
            raise RuntimeError('docker')
        return out
    finally:
        if child.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                child.kill()
            await child.wait()

async def execute(req):
    op=req['op']
    app=req['id']
    if not re.fullmatch('[a-f0-9]{32}',app) or op not in ('test','launch','stop'):
        raise ValueError()
    name='hamrah-stack-'+app
    if op=='stop':
        async with LOCKS[int(app[:2],16)%len(LOCKS)]:
            if (await docker('ps','-aq','--filter','name=^/'+name+'$')).strip():
                await docker('rm','-f',name)
            # Retain this application's database for operator recovery.
            return {'ok':True}
    bundle=req['files']
    build=req['build']
    studio='logic.js' in bundle
    image='hamrah-stack:2' if studio else 'hamrah-stack:1'
    if studio:
        if len(bundle)>13 or not {'app.json','logic.js','checks.json'} <= set(bundle):
            raise ValueError()
        if any(f not in ('app.json','checks.json') and (not re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,62}\.js',f) or f.lower()=='client.js') for f in bundle):
            raise ValueError()
    if not re.fullmatch('[a-f0-9]{64}',build) or (not studio and set(bundle)!=set(('app.json','domain.mjs','checks.json'))):
        raise ValueError()
    if any(type(s)!=str or len(s.encode())>54000 for s in bundle.values()):
        raise ValueError()
    if op=='test':
        temp='hamrah-trial-'+secrets.token_hex(16)
        try:
            out=await docker('run','--rm','-i','--name',temp,*BASE,*TEST,
                '-e','BUILD_ID='+build,image,'--test',
                data=json.dumps(bundle,ensure_ascii=False).encode(),timeout=82)
            return json.loads(out)
        finally:
            with contextlib.suppress(Exception):
                await docker('rm','-f',temp,timeout=6)
    origin=req['origin']
    if not re.fullmatch(r'https://[a-z0-9.-]{1,140}(?::[0-9]{2,5})?',origin):
        raise ValueError()
    async with LOCKS[int(app[:2],16)%len(LOCKS)]:
        path=ROOT/'payloads'/app
        path.mkdir(mode=0o755,exist_ok=True)
        for file,value in bundle.items():
            dest=path/file
            if dest.exists() and dest.read_text()!=value:
                raise ValueError()
            if not dest.exists():
                tmp=path/('new-'+secrets.token_hex(4))
                tmp.write_text(value)
                tmp.chmod(0o444)
                os.replace(tmp,dest)
        path.chmod(0o755)
        route=ROUTES/app
        db=ROOT/'storage'/app
        for directory in (route,db):
            directory.mkdir(mode=0o700,exist_ok=True)
            os.chown(directory,1000,1000)
        existing=await docker('ps','-aq','--filter','name=^/'+name+'$')
        if existing.strip():
            state=await docker('inspect','--format','{{.State.Status}}',name)
            if state.strip() not in (b'running',b'restarting'):
                await docker('start',name)
        else:
            await docker('run','-d','--name',name,*BASE,*LIVE,
               '-v',str(path)+':/bundle:ro','-v',str(db)+':/state:rw','-v',str(route)+':/run-app:rw',
               '-e','BUILD_ID='+build,'-e','APP_ORIGIN='+origin,'-e','BASE_PATH=/a/'+app+'/',
               '-e','DB_PATH=/state/data.sqlite','-e','SOCKET_PATH=/run-app/http.sock',image)
        return {'ok':True}

async def handle(reader,writer):
    try:
        _,uid,_=struct.unpack('3i',writer.get_extra_info('socket').getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        if uid not in (0,1000):
            return
        size=int.from_bytes(await asyncio.wait_for(reader.readexactly(4),4),'big')
        if not 0<size<=MAX:
            raise ValueError()
        req=json.loads(await asyncio.wait_for(reader.readexactly(size),4))
        if LIMIT.locked():
            result={'busy':True}
        else:
            async with LIMIT:
                result=await execute(req)
        writer.write(json.dumps(result,ensure_ascii=False).encode())
        await writer.drain()
    except Exception as err:
        print('Stack request failed:',type(err).__name__,flush=True)
        with contextlib.suppress(Exception):
            writer.write(b'{"error":"unavailable"}')
            await writer.drain()
    finally:
        writer.close()

async def main():
    os.umask(0o077)
    for name in ('routes','storage','payloads'):
        (ROOT/name).mkdir(exist_ok=True)
    ROUTES.chmod(0o755)
    CTL.unlink(missing_ok=True)
    server=await asyncio.start_unix_server(handle,CTL,backlog=12)
    os.chown(CTL,0,1000)
    CTL.chmod(0o660)
    stop=asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM,stop.set)
    async with server:
        await stop.wait()

if __name__=='__main__':
    asyncio.run(main())
