"""Unix socket bridge. Only a fixed, disposable Docker job can run on this host."""
import asyncio
import contextlib
import os
import secrets
import signal
import socket
import struct

SOCKET = '/run/hamrah-forge/jobs.sock'
MAX = 1024 * 1024
DOCKER = '/usr/bin/docker'
LIMIT = asyncio.Semaphore(2)
OPTIONS = ('--rm', '-i', '--init', '--pull=never', '--network=none', '--read-only',
           '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges',
           '--tmpfs=/tmp:rw,noexec,nosuid,nodev,mode=1777,size=160m', '--shm-size=128m',
           '--cpus=1.5', '--memory=768m', '--memory-swap=768m', '--pids-limit=170',
           '--ulimit=nofile=512:512', '--ulimit=core=0', '--log-driver=none')

async def process(*args):
    return await asyncio.create_subprocess_exec(DOCKER, *args, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        env={'PATH':'/usr/bin:/bin', 'HOME':'/nonexistent'})

async def run(data):
    name = 'hamrah-job-' + secrets.token_hex(16)
    child = await process('run', *OPTIONS, '--name', name, 'hamrah-forge:1')
    try:
        child.stdin.write(data)
        await child.stdin.drain()
        child.stdin.close()
        out = bytearray()
        while True:
            chunk = await child.stdout.read(32768)
            if not chunk:
                break
            out.extend(chunk)
            if len(out) > MAX:
                raise ValueError()
        if await child.wait() != 0:
            raise RuntimeError()
        return out
    finally:
        if child.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                child.kill()
            with contextlib.suppress(Exception):
                cleanup = await process('rm', '-f', name)
                await asyncio.wait_for(cleanup.communicate(), 7)
            with contextlib.suppress(Exception):
                await asyncio.wait_for(child.wait(), 2)

async def job(reader, writer):
    task = closed = None
    try:
        _, uid, _ = struct.unpack('3i', writer.get_extra_info('socket').getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        if uid not in (0,1000):
            return
        size = int.from_bytes(await asyncio.wait_for(reader.readexactly(4), 3),'big')
        if not 0 < size <= MAX:
            return
        payload = await asyncio.wait_for(reader.readexactly(size), 4)
        if LIMIT.locked():
            writer.write(b'{"error":"busy"}')
        else:
            async with LIMIT:
                task = asyncio.create_task(run(payload))
                closed = asyncio.create_task(reader.read(1))
                done,_ = await asyncio.wait({task,closed},timeout=36,return_when=asyncio.FIRST_COMPLETED)
                if task in done:
                    writer.write(task.result())
                else:
                    task.cancel()
                    await asyncio.gather(task,return_exceptions=True)
                    writer.write(b'{"error":"timeout"}')
        await asyncio.wait_for(writer.drain(), 5)
    except Exception:
        pass
    finally:
        for t in (task,closed):
            if t and not t.done():
                t.cancel()
        writer.close()

async def main():
    os.umask(0o077)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(SOCKET)
    svc = await asyncio.start_unix_server(job,SOCKET,backlog=8)
    os.chown(SOCKET,0,1000)
    os.chmod(SOCKET,0o660)
    stop = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM,stop.set)
    async with svc:
        await stop.wait()

if __name__ == '__main__':
    asyncio.run(main())
