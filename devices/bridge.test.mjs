import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, writeFile, rm, symlink, link, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDeviceBridge } from './server.mjs';
import { advisorInvocation, consult } from './advisors.mjs';
import { inspectWorkspace, workspace } from './workspace.mjs';
import { serverOrigin, runJob, post } from './client.mjs';
import { standardTools } from './protocol.mjs';
import { openStore } from '../api/store.mjs';

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = Date.now();
  const bridge = createDeviceBridge(db, () => time);
  const connect = owner => bridge.pair({ code: bridge.pairCode(owner).code, name: 'Mac' });
  return { bridge, db, connect, advance: ms => { time += ms; } };
}

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'device-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const root = join(dir, 'shared');
  await mkdir(root);
  return { dir, root, config: { ...workspace(root), capabilities: standardTools } };
}

test('one-time codes replace older codes, expire, and never persist as plaintext', t => {
  const { bridge, db, advance } = setup(t);
  const pair = code => bridge.pair({ code, name: 'Mac' });
  const first = bridge.pairCode('a');
  const second = bridge.pairCode('a');
  assert.throws(() => pair(first.code), { status: 401 });
  assert.ok(!db.prepare('SELECT digest FROM device_codes').get().digest.includes(second.code.replaceAll('-', '')));
  const device = pair(second.code.toLowerCase());
  assert.notEqual(db.prepare('SELECT digest FROM paired_devices').get().digest, device.token);
  assert.throws(() => pair(second.code), { status: 401 });
  const stale = bridge.pairCode('b');
  advance(300_000);
  assert.throws(() => pair(stale.code), { status: 401 });
  assert.throws(() => bridge.poll('unrelated'), { status: 401 });
});

test('owners, devices and results are isolated, including across restart and revoke', t => {
  const { bridge, db, connect } = setup(t);
  const mac = connect('a');
  const linux = connect('a');
  const other = connect('b');
  assert.equal(bridge.list('b').length, 1);
  assert.equal(bridge.list('a').length, 2);
  assert.equal(bridge.revoke('b', mac.id), false);
  assert.throws(() => bridge.enqueue('a', other.id, 'info'), { status: 404 });
  const { id } = bridge.enqueue('a', mac.id, 'info');
  const reopened = createDeviceBridge(db);
  assert.equal(reopened.getJob('b', id), null);
  assert.equal(reopened.poll(other.token).job, null);
  assert.equal(reopened.poll(mac.token).job.id, id);
  assert.equal(reopened.poll(mac.token).job, null);
  assert.equal(bridge.getJob('a', id).status, 'running');
  const body = { id, result: { platform: 'darwin' } };
  assert.throws(() => reopened.complete(linux.token, body), { status: 409 });
  assert.throws(() => reopened.complete(other.token, body), { status: 409 });
  assert.throws(() => reopened.complete(mac.token, { id, result: 'a'.repeat(48_001) }), { status: 413 });
  reopened.complete(mac.token, body);
  assert.throws(() => reopened.complete(mac.token, body), { status: 409 });
  assert.deepEqual(bridge.getJob('a', id), { ...body, status: 'done', error: null });
  assert.equal(bridge.revoke('a', mac.id), true);
  assert.throws(() => bridge.poll(mac.token), { status: 401 });
  assert.equal(bridge.getJob('a', id), null);
  assert.equal(bridge.list('a').length, 1);
});

test('the queue is bounded, oldest job is claimed first, late results fail and expire', t => {
  const { bridge, advance, connect } = setup(t);
  const { id, token } = connect('a');
  assert.equal(bridge.list('a')[0].online, false);
  const enqueue = () => bridge.enqueue('a', id, 'info');
  const jobs = Array.from({ length: 8 }, enqueue);
  assert.throws(enqueue, { status: 429 });
  assert.equal(bridge.poll(token).job.id, jobs[0].id);
  assert.equal(bridge.list('a')[0].online, true);
  advance(180_001);
  assert.equal(bridge.list('a')[0].online, false);
  assert.equal(bridge.poll(token).job, null);
  assert.equal(bridge.getJob('a', jobs[1].id).status, 'failed');
  assert.throws(() => bridge.complete(token, { id: jobs[0].id, result: true }), { status: 409 });
  assert.ok(enqueue().id);
  advance(3_600_001);
  assert.equal(bridge.getJob('a', jobs[1].id), null);
});

test('application queue encrypts arguments and authenticates each result against its job ID', async t => {
  const { dir } = await temp(t);
  const store = openStore(dir, {});
  t.after(() => store.db.close());
  const bridge = createDeviceBridge(store);
  const { id, token } = bridge.pair({ code: bridge.pairCode('owner').code, name: 'Mac' });
  const jobs = [];
  for (const mark of ['first', 'second']) {
    const args = { query: 'private value ' + mark };
    const ticket = bridge.enqueue('owner', id, 'search', args);
    const stored = store.get('SELECT args FROM device_jobs WHERE id=?', ticket.id);
    assert.ok(!stored.args.includes('private value'));
    assert.deepEqual(bridge.poll(token).job.args, args);
    bridge.complete(token, { id: ticket.id, result: { snippet: 'private reply ' + mark } });
    const saved = store.get('SELECT result FROM device_jobs WHERE id=?', ticket.id);
    assert.ok(!saved.result.includes('private reply'));
    assert.equal(bridge.getJob('owner', ticket.id).result.snippet, 'private reply ' + mark);
    jobs.push(ticket.id);
  }
  store.run('UPDATE device_jobs SET result=(SELECT result FROM device_jobs WHERE id=?) WHERE id=?', ...jobs);
  assert.throws(() => bridge.getJob('owner', jobs[1]));
});

test('both endpoints reject unapproved tools, extraneous arguments and escaping paths', async t => {
  const { bridge, connect } = setup(t);
  const { id } = connect('a');
  const { config } = await temp(t);
  const invalid = [
    ['exec', { command: 'ls' }], ['codex', { prompt: 'hello' }], ['info', { shell: true }],
    ['search', { query: '' }], ['read', {}], ['search', { path: '..', query: 'x' }],
    ...['', '.', '/etc/passwd', '../outside', 'foo/../outside', '.env', 'a\\b', 'a/b/', 'a/.git/config', 'token.txt', 'x.key']
      .map(path => ['read', { path }]),
  ];
  for (const [tool, args] of invalid) {
    assert.throws(() => bridge.enqueue('a', id, tool, args));
    const outcome = await runJob(config, { id, tool, args, ttlMs: 120_000 });
    assert.ok(outcome.error);
  }
});

test('worker can read and search Persian text, and blocks links, secrets and oversized files', async t => {
  const { config, root, dir } = await temp(t);
  const { bridge, connect } = setup(t);
  const { id, token } = connect('a');
  const execute = async (tool, args) => {
    const ticket = bridge.enqueue('a', id, tool, args);
    const outcome = await runJob(config, bridge.poll(token).job);
    bridge.complete(token, outcome);
    return bridge.getJob('a', ticket.id);
  };
  await mkdir(join(root, 'پروژه'));
  const text = 'سلام از تهران';
  const path = 'پروژه/پیام.md';
  await writeFile(join(root, path), text);
  await writeFile(join(dir, 'outside.txt'), 'outside secret');
  await symlink(join(dir, 'outside.txt'), join(root, 'link.txt'));
  await symlink(dir, join(root, 'outside'));
  await link(join(dir, 'outside.txt'), join(root, 'hard.txt'));
  await writeFile(join(root, 'big.txt'), 'a'.repeat(65_537));
  await writeFile(join(root, 'config.txt'), 'API_KEY=not-a-real-secret');
  await writeFile(join(root, 'image.png'), Buffer.of(0, 0, 255));
  await writeFile(join(root, '.env'), 'private');
  assert.equal((await execute('info', {})).result.platform, process.platform);
  assert.equal((await execute('read', { path })).result.text, text);
  const listed = (await execute('list', {})).result.entries;
  assert.ok(listed.some(item => item.path === 'پروژه'));
  assert.ok(!listed.some(item => ['link.txt', 'outside', '.env'].includes(item.path)));
  const match = (await execute('search', { query: 'تهران' })).result;
  assert.deepEqual(match.entries, [{ path, snippet: text, type: 'file' }]);
  for (const path of ['outside/outside.txt', 'link.txt', 'hard.txt', 'big.txt', 'config.txt', 'image.png', 'missing']) {
    const job = await execute('read', { path });
    assert.equal(job.status, 'failed', path);
    assert.ok(!job.error.includes(dir));
  }
  await rename(root, join(dir, 'old'));
  await mkdir(root);
  await assert.rejects(inspectWorkspace(config, 'list', {}), { status: 403 });
});

test('advisors require local approval, avoid shell arguments, and constrain tools', async () => {
  const prompt = '--model example\n/something';
  const codex = advisorInvocation('codex', prompt);
  const agy = advisorInvocation('antigravity', prompt);
  assert.ok(codex.args.includes('read-only') && codex.args.includes('shell_tool'));
  assert.ok(agy.args.includes('--sandbox') && agy.args.includes('plan'));
  for (const invocation of [codex, agy]) {
    assert.ok(!invocation.args.some(value => value.includes('example')));
    assert.ok(invocation.stdin.includes('example'));
  }
  await assert.rejects(consult('codex', prompt, Date.now() + 5000, async () => false), /تأیید نشد/);
});

test('client uses HTTPS or local loopback only, refuses redirects and passes the token in a header', async t => {
  for (const address of ['http://bot.example.org', 'https://user:pass@host', 'https://bot.example.org/path', 'http://127.0.0.1.example.org']) {
    assert.throws(() => serverOrigin(address));
  }
  assert.equal(serverOrigin('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://bot.example.org/api/devices/poll');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer key');
    return Response.json({ job: null });
  });
  assert.deepEqual(await post('https://bot.example.org', 'poll', {}, 'key'), { job: null });
});
