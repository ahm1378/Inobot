#!/usr/bin/env node
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { advisorTools, jobLifetime, reject, standardTools, validate, validText } from './protocol.mjs';
import { inspectWorkspace, workspace } from './workspace.mjs';
import { consult } from './advisors.mjs';

export function serverOrigin(address) {
  const url = new URL(address);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    reject('نشانی سرور را با https وارد کنید. برای اجرای محلی از localhost استفاده کنید.');
  }
  return url.origin;
}

export async function post(server, endpoint, body, token, timeout=10000) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${serverOrigin(server)}/api/devices/${endpoint}`, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    await response.body?.cancel();
    reject(response.status === 401 ? 'کد اتصال یا دسترسی دستگاه معتبر نیست.' : 'سرور درخواست را نپذیرفت.', response.status);
  }
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    if (buffer.length > 65_536) reject('پاسخ سرور بیش از حد طولانی است.');
  }
  return JSON.parse(buffer);
}

export async function ask(question, { hidden = false, timeout = 120_000 } = {}) {
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stdout;
  const input = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
  if (hidden) process.stdout.write(question);
  try {
    return (await input.question(hidden ? '' : question, { signal: AbortSignal.timeout(timeout) })).trim();
  } finally {
    input.close();
    if (hidden) console.log();
  }
}

async function confirm(label, text, deadline) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || deadline <= Date.now()) return false;
  // Quote untrusted content as one value so it cannot impersonate the prompt
  // or inject terminal escapes and directional overrides.
  const quoted = JSON.stringify(text).replace(/[\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, '�');
  console.log(`\n${label}\n${quoted}`);
  const timeout = Math.min(45_000, deadline - Date.now());
  return timeout > 0 && await ask('برای تأیید yes بنویسید  ', { timeout }) === 'yes';
}

export async function runJob(config, job) {
  const { id, tool, args, ttlMs } = job;
  if (!validText(id, 64)) reject();
  try {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > jobLifetime) reject('مهلت درخواست معتبر نیست.');
    validate(tool, args, config.capabilities);
    const result = advisorTools.includes(tool)
      ? await consult(tool, args.prompt, Date.now() + ttlMs, confirm)
      : await inspectWorkspace(config, tool, args);
    return { id, result };
  } catch (error) {
    // Native filesystem and CLI errors can contain private paths and details.
    return { id, error: error.status ? error.message : 'انجام درخواست روی دستگاه ممکن نبود.' };
  }
}

async function start(config) {
  const { server, token, root, identity } = config;
  if (workspace(root).identity !== identity) reject('پوشهٔ اشتراکی تغییر کرده است. دستگاه را دوباره وصل کنید.');
  let delay = 1000;
  let outcome;
  console.log(`اتصال به ${serverOrigin(server)} از پوشهٔ ${root} برقرار می‌شود. برای توقف Ctrl+C بزنید.`);
  for (;;) {
    try {
      if (outcome) {
        await post(server, 'result', outcome, token);
        outcome = undefined;
      } else {
        const { job } = await post(server, 'poll', {}, token);
        if (job) outcome = await runJob(config, job);
        else await sleep(2000 + Math.random() * 500);
      }
      delay = 1000;
    } catch (error) {
      if (error.status === 401 || error.status === 403) throw error;
      if ([400, 409, 413].includes(error.status)) outcome = undefined;
      console.warn('ارتباط با سرور برقرار نشد. دوباره تلاش می‌کنم.');
      await sleep(delay + Math.random() * 500);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

async function main() {
  const { values, positionals: [action] } = parseArgs({
    allowPositionals: true, options: {
      server: { type: 'string' }, root: { type: 'string' }, name: { type: 'string' },
      profile: { type: 'string', default: 'default' },
      codex: { type: 'boolean' }, antigravity: { type: 'boolean' },
    },
  });
  if (!/^[\w-]{1,60}$/.test(values.profile)) reject('نام پروفایل معتبر نیست.');
  const dir = join(homedir(), '.config', 'hamrah-bot');
  const file = join(dir, values.profile + '.json');
  if (action === 'pair' && values.server && values.root) {
    const server = serverOrigin(values.server);
    const name = values.name ?? hostname();
    const folder = workspace(values.root);
    const capabilities = standardTools.concat(advisorTools.filter(tool => values[tool]));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const existing = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) reject('این پروفایل قبلاً وصل شده است. نام دیگری برای آن انتخاب کنید.');
    console.log(`دسترسی خواندن فایل‌های ${folder.root} برای حساب شما در ${server} فعال خواهد شد.`);
    console.log('فقط کدی را وارد کنید که خودتان در حساب شخصی‌تان ساخته‌اید.');
    const code = await ask('کد اتصال  ', { hidden: true });
    const { token } = await post(server, 'pair', { code, name, capabilities });
    if (!/^[\w-]{43}$/.test(token)) reject('اتصال انجام نشد.');
    await writeFile(file, JSON.stringify({ server, token, capabilities, ...folder }), { flag: 'wx', mode: 0o600 });
    console.log(`دستگاه وصل شد. برای شروع این دستور را اجرا کنید.\nnode devices/client.mjs start --profile ${values.profile}`);
    return;
  }
  if (action === 'forget') {
    await unlink(file);
    console.log('کلید محلی حذف شد. برای لغو دسترسی، دستگاه را از حساب خود هم حذف کنید.');
    return;
  }
  if (action === 'start') {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) reject('دسترسی فایل اتصال را به مالک آن محدود کنید.');
    return start(JSON.parse(await readFile(file, 'utf8')));
  }
  console.log(`node devices/client.mjs pair --server https://bot.example.org --root ./share [--name Mac] [--codex] [--antigravity] [--profile default]
node devices/client.mjs start [--profile default]
node devices/client.mjs forget [--profile default]`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.status ? error.message : 'اتصال انجام نشد. نشانی سرور، مسیر پوشه و پروفایل دستگاه را بررسی کنید.');
    process.exitCode = 1;
  });
}
