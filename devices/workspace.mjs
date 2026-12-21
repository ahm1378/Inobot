import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { homedir, arch, platform, release, availableParallelism, totalmem } from 'node:os';
import { join, relative, sep } from 'node:path';
import { reject, safeName, standardTools, validate } from './protocol.mjs';

// Keep a dedicated, operator-selected export folder. Pin its identity so
// replacing it between pairing and service startup invalidates the pairing.
export function workspace(folder) {
  const root = realpathSync.native(folder);
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || root === sep || root === realpathSync.native(homedir()) ||
      root.split(sep).some(part => part.startsWith('.'))) {
    reject('یک پوشهٔ اختصاصی برای اشتراک فایل‌ها انتخاب کنید.');
  }
  return { root, identity: `${stat.dev}:${stat.ino}` };
}

function inaccessible() {
  reject('این مسیر در پوشهٔ اشتراکی قابل دسترسی نیست.', 403);
}

async function check(folder, path, isFile) {
  const full = join(folder.root, path);
  if (await realpath(full) !== full) inaccessible();
  const root = await lstat(folder.root, { bigint: true });
  const stat = await lstat(full, { bigint: true });
  if (`${root.dev}:${root.ino}` !== folder.identity || stat.dev !== root.dev ||
      (isFile ? (!stat.isFile() || stat.nlink !== 1n) : !stat.isDirectory())) inaccessible();
  return { full, stat };
}

export async function textFile(folder, path) {
  const { full, stat } = await check(folder, path, true);
  if (stat.size > 65_536n) reject('اندازهٔ فایل از ۶۴ کیلوبایت بیشتر است.');
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.nlink !== 1n) inaccessible();
    await check(folder, path, true);
    const bytes = Buffer.alloc(65_537);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > 65_536 || bytesRead !== Number(opened.size)) inaccessible();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]|-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-[\w-]{15,}|AKIA[A-Z\d]{16}|Bearer\s+\S+)|(?:api[_-]?key|password|token|secret)["']?\s*[:=]\s*["']?\S{6}/i.test(text)) {
      reject('فایل شامل دادهٔ غیرمتنی یا اطلاعات حساس است.');
    }
    return text;
  } finally {
    await file.close();
  }
}

async function scan(folder, path, query) {
  const search = query?.toLowerCase();
  const pending = [{ path, depth: 0 }];
  const entries = [];
  let scanned = 0;
  let opened = 0;
  let truncated = false;
  const deadline = Date.now() + 4000;
  while (pending.length) {
    const current = pending.shift();
    const { full } = await check(folder, current.path, false);
    const directory = await opendir(full);
    try {
      await check(folder, current.path, false);
      for (;;) {
        const entry = await directory.read();
        if (!entry) break;
        if (++scanned > 2000 || Date.now() > deadline) return { entries, truncated: true };
        if (!safeName(entry.name) || (!entry.isFile() && !entry.isDirectory())) continue;
        const item = { path: relative(folder.root, join(full, entry.name)), type: entry.isFile() ? 'file' : 'directory' };
        if (item.path.length > 1024) { truncated = true; continue; }
        if (entry.isDirectory() && search) {
          if (current.depth < 4) pending.push({ path: item.path, depth: current.depth + 1 });
          else truncated = true;
        }
        if (search && !entry.name.toLowerCase().includes(search)) {
          if (!entry.isFile()) continue;
          if (opened++ >= 100) { truncated = true; continue; }
          try {
            const text = await textFile(folder, item.path);
            const index = text.toLowerCase().indexOf(search);
            if (index < 0) continue;
            item.snippet = text.slice(Math.max(index - 60, 0), index + search.length + 60);
          } catch { continue; } // Skip unreadable, sensitive and binary files.
        }
        if (entries.length >= (search ? 20 : 100) ||
            Buffer.byteLength(JSON.stringify([...entries, item])) > 40_000) {
          return { entries, truncated: true };
        }
        entries.push(item);
      }
    } finally {
      await directory.close();
    }
  }
  return { entries, truncated };
}

export async function inspectWorkspace(folder, tool, args) {
  validate(tool, args, standardTools);
  if (tool === 'info') {
    return { platform: platform(), release: release(), arch: arch(), cores: availableParallelism(), memoryMiB: Math.round(totalmem() / 2 ** 20) };
  }
  if (tool === 'read') {
    const text = await textFile(folder, args.path);
    return { path: args.path, text: text.slice(0, 10_000), truncated: text.length > 10_000 };
  }
  return scan(folder, args.path ?? '.', args.query);
}
