// Optional local integration check. Uses a throwaway home folder and server,
// never a real pairing code, account, profile or external connection.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createDeviceBridge } from './server.mjs';

const db = new DatabaseSync(':memory:');
const bridge = createDeviceBridge(db);
const home = await mkdtemp(join(tmpdir(), 'device-check-'));
const root = join(home, 'shared');
const server = createServer(async (req, res) => {
  try {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    const token = req.headers.authorization?.slice(7);
    const action = {
      '/api/devices/pair': () => bridge.pair(body),
      '/api/devices/poll': () => bridge.poll(token),
      '/api/devices/result': () => bridge.complete(token, body),
    }[req.url];
    res.end(JSON.stringify(action()));
  } catch (error) {
    res.writeHead(error.status ?? 500).end();
  }
});

const cli = (...args) => spawn(process.execPath, ['devices/client.mjs', ...args], {
  env: { HOME: home }, stdio: ['pipe', 'ignore', 'inherit'], timeout: 12_000,
});
let worker;
try {
  await mkdir(root);
  await writeFile(join(root, 'hello.txt'), 'سلام');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pair = cli('pair', '--server', `http://127.0.0.1:${server.address().port}`, '--root', root, '--name', 'sample');
  pair.stdin.end(bridge.pairCode('owner').code + '\n');
  assert.equal((await once(pair, 'exit'))[0], 0);
  assert.equal((await stat(join(home, '.config/hamrah-bot/default.json'))).mode & 0o777, 0o600);
  const [{ id }] = bridge.list('owner');
  const job = bridge.enqueue('owner', id, 'read', { path: 'hello.txt' });
  worker = cli('start');
  for (let n = 0; n < 100; n++) {
    if (bridge.getJob('owner', job.id).status === 'done') break;
    await sleep(100);
  }
  assert.equal(bridge.getJob('owner', job.id).result?.text, 'سلام');
  assert.ok(bridge.list('owner')[0].online);
  assert.ok(bridge.revoke('owner', id));
  console.log('Pairing, permissions, polling, file read and revoke passed.');
} finally {
  worker?.kill();
  server.close();
  db.close();
  await rm(home, { force: true, recursive: true });
}
