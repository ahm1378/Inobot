"""Bridge to isolated disposable repository containers with optional persisted /env volumes."""
import asyncio
import contextlib
import json
import os
import re
import secrets
import signal
import socket
import struct

SOCKET = '/run/hamrah-forge/repo.sock'
MAX = 48 * 1024 * 1024
LIMIT = asyncio.Semaphore(1)
DOCKER = '/usr/bin/docker'
PROXY_NET = os.environ.get('REPO_PROXY_NETWORK', 'app_reponet')
PROXY_URL = os.environ.get('REPO_HTTPS_PROXY', 'http://egress:3128')
ENV_RE = re.compile(r'^[a-f0-9]{32}$')

BASE_OPTIONS = (
    '--rm', '-i', '--init', '--pull=never', '--read-only',
    '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,mode=1777,size=384m',
    '--tmpfs=/work:rw,exec,nosuid,nodev,mode=1777,size=768m', '--shm-size=128m',
    '--cpus=1.8', '--memory=1800m', '--memory-swap=1800m', '--pids-limit=240',
    '--ulimit=nofile=2048:2048', '--ulimit=core=0', '--log-driver=none',
)

async def process(*args):
    return await asyncio.create_subprocess_exec(
        DOCKER, *args,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent'},
    )

def result(code, log):
    return {'ok': code == 0, 'code': code, 'log': log}

def parse_routing(data):
    try:
        meta = json.loads(data.decode('utf-8'))
    except Exception:
        return None, False, None
    if not isinstance(meta, dict):
        return None, False, None
    purge = meta.get('purgeEnv')
    if isinstance(purge, str) and ENV_RE.fullmatch(purge) and len(meta) == 1:
        return None, False, purge
    env_id = meta.get('envId')
    if env_id is not None and not (isinstance(env_id, str) and ENV_RE.fullmatch(env_id)):
        return 'invalid', False, None
    net = meta.get('net') is True
    if net and not env_id:
        return 'invalid', False, None
    return env_id, net, None

async def purge_volume(env_id):
    vol = 'hamrah-repo-env-' + env_id
    child = await process('volume', 'rm', '-f', vol)
    with contextlib.suppress(Exception):
        await asyncio.wait_for(child.communicate(), 10)
    return result(0, '')

async def run(data, env_id, net):
    name = 'hamrah-repo-' + secrets.token_hex(16)
    opts = list(BASE_OPTIONS)
    if env_id:
        vol = 'hamrah-repo-env-' + env_id
        if net:
            opts.extend((
                f'--network={PROXY_NET}',
                '-v', f'{vol}:/env:rw',
                '-e', 'HAMRAH_REPO_NET=proxy',
                '-e', f'HTTPS_PROXY={PROXY_URL}',
                '-e', f'HTTP_PROXY={PROXY_URL}',
            ))
        else:
            opts.extend(('--network=none', '-v', f'{vol}:/env:ro'))
    else:
        opts.append('--network=none')

    child = await process('run', *opts, '--name', name, 'hamrah-repo:1')
    try:
        # Keep the tail while draining stdout and stderr. Never interpret
        # output as a result, even if a test prints a forged JSON response.
        child.stdin.write(data)
        await child.stdin.drain()
        child.stdin.close()
        total = 0
        out = bytearray()
        while True:
            chunk = await child.stdout.read(32768)
            if not chunk:
                break
            total += len(chunk)
            if total > 6 * 1024 * 1024:
                return result(122, 'Output limit exceeded')
            out.extend(chunk)
            del out[:-16384]
        code = await child.wait()
        if code == 125 or code < 0:
            return {'error': 'offline'}
        log = out.decode('utf-8', errors='replace')[-12000:]
        return result(code, log)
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
        _, uid, _ = struct.unpack('3i', writer.get_extra_info('socket').getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid not in (0, 1000):
            return
        size = int.from_bytes(await asyncio.wait_for(reader.readexactly(4), 3), 'big')
        if not 0 < size <= MAX:
            return
        if LIMIT.locked():
            writer.write(b'B')
        else:
            async with LIMIT:
                writer.write(b'R')
                await writer.drain()
                payload = await asyncio.wait_for(reader.readexactly(size), 18)
                env_id, net, purge_id = parse_routing(payload)
                if purge_id:
                    reply = await purge_volume(purge_id)
                elif env_id == 'invalid':
                    reply = result(65, 'Invalid repository environment specification')
                else:
                    limit_sec = 300 if net else 180
                    task = asyncio.create_task(run(payload, env_id, net))
                    closed = asyncio.create_task(reader.read(1))
                    done, _ = await asyncio.wait({task, closed}, timeout=limit_sec, return_when=asyncio.FIRST_COMPLETED)
                    if task in done:
                        reply = task.result()
                    else:
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                        reply = result(124, f'Repository command exceeded {limit_sec} seconds')
                writer.write(json.dumps(reply, ensure_ascii=False).encode())
        await asyncio.wait_for(writer.drain(), 5)
    except (OSError, ValueError, asyncio.TimeoutError, asyncio.IncompleteReadError):
        pass
    finally:
        for t in (task, closed):
            if t and not t.done():
                t.cancel()
        writer.close()

async def main():
    os.umask(0o077)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(SOCKET)
    svc = await asyncio.start_unix_server(job, SOCKET, backlog=8)
    os.chown(SOCKET, 0, 1000)
    os.chmod(SOCKET, 0o660)
    stop = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop.set)
    async with svc:
        await stop.wait()

if __name__ == '__main__':
    asyncio.run(main())
