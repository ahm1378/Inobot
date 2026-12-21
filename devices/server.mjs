import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { codingTools } from './coding-contract.mjs';
import { advisorTools, jobLifetime, maxResultBytes, reject, standardTools, validate, validText } from './protocol.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const allTools = [...standardTools, ...advisorTools, 'screen', ...codingTools];

export function createDeviceBridge(store, now = Date.now) {
  // The app supplies its authenticated encryption context. A bare in-memory
  // database also works for standalone protocol tests.
  const db = store.db ?? store;
  const encode = (tag, value) => store.db
    ? store.seal('devices/' + tag, value).toString('base64') : JSON.stringify(value);
  const decode = (tag, value) => store.db
    ? store.open('devices/' + tag, Buffer.from(value, 'base64')) : JSON.parse(value);
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_codes (
      owner TEXT PRIMARY KEY NOT NULL, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS paired_devices (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
      digest TEXT NOT NULL UNIQUE, capabilities TEXT NOT NULL, seen INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS device_owner ON paired_devices(owner);
    CREATE TABLE IF NOT EXISTS device_jobs (
      id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES paired_devices(id) ON DELETE CASCADE,
      tool TEXT NOT NULL, args TEXT NOT NULL, status TEXT NOT NULL,
      expires INTEGER NOT NULL, result TEXT, error TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS device_pending ON device_jobs(device, status, expires);
    CREATE INDEX IF NOT EXISTS device_retention ON device_jobs(expires);
  `);

  function transaction(fn) {
    db.exec('SAVEPOINT device_operation');
    try {
      const value = fn();
      db.exec('RELEASE device_operation');
      return value;
    } catch (error) {
      db.exec('ROLLBACK TO device_operation; RELEASE device_operation');
      throw error;
    }
  }

  function authenticate(token) {
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) reject('دسترسی دستگاه معتبر نیست.', 401);
    const device = db.prepare('UPDATE paired_devices SET seen=? WHERE digest=? RETURNING id')
      .get(now(), digest(token));
    if (!device) reject('اتصال دستگاه لغو شده است.', 401);
    return device.id;
  }

  // Opportunistic cleanup avoids timers and works after a process restart.
  let nextPurge = 0;
  function purge() {
    if (now() < nextPurge) return;
    db.prepare('DELETE FROM device_jobs WHERE expires<?').run(now() - 3_600_000);
    db.prepare('DELETE FROM device_codes WHERE expires<=?').run(now());
    db.prepare(`DELETE FROM paired_devices WHERE capabilities='["screen"]' AND seen IS NOT NULL AND seen<?`).run(now()-900000);
    nextPurge = now() + 60_000;
  }

  return {
    authenticate,
    pairCode(owner) {
      purge();
      const raw = randomBytes(12).toString('hex').toUpperCase();
      const expiresAt = now() + 300_000;
      db.prepare('INSERT OR REPLACE INTO device_codes VALUES(?,?,?)').run(owner, digest(raw), expiresAt);
      return { code: raw.match(/.{4}/g).join('-'), expiresAt };
    },

    pair(body) {
      const { code, name, capabilities = standardTools } = body ?? {};
      if(Array.isArray(capabilities)&&capabilities.some(c=>c==='screen'||codingTools.includes(c))&&capabilities.length!==1)reject();
      if (!validText(name, 60) || name.includes('\n')) reject('یک نام کوتاه برای دستگاه انتخاب کنید.');
      if (!Array.isArray(capabilities) || !capabilities.length || capabilities.length > allTools.length ||
          capabilities.some(tool => !allTools.includes(tool))) reject();
      if (!validText(code, 64)) reject('کد اتصال معتبر نیست.');
      return transaction(() => {
        const key = digest(code.replace(/[ -]/g, '').toUpperCase());
        const match = db.prepare('DELETE FROM device_codes WHERE digest=? AND expires>? RETURNING owner').get(key, now());
        if (!match) reject('کد نامعتبر است یا زمان آن تمام شده.', 401);
        const id = randomUUID();
        const token = randomBytes(32).toString('base64url');
        db.prepare('INSERT INTO paired_devices VALUES (?,?,?,?,?,?)')
          .run(id, match.owner, name.trim(), digest(token), JSON.stringify([...new Set(capabilities)]),capabilities[0]==='screen'?now():null);
        return { id, token };
      });
    },

    list(owner) {
      purge();
      return db.prepare('SELECT id,name,capabilities,seen AS lastSeen FROM paired_devices WHERE owner=? ORDER BY seen DESC')
        .all(owner).map(row => ({
          ...row, capabilities: JSON.parse(row.capabilities),
          online: row.lastSeen != null && now() - row.lastSeen < 30_000,
        }));
    },

    revoke(owner, id) {
      return transaction(() => {
        db.prepare('DELETE FROM device_jobs WHERE device IN (SELECT id FROM paired_devices WHERE owner=? AND id=?)')
          .run(owner, id);
        return db.prepare('DELETE FROM paired_devices WHERE owner=? AND id=?').run(owner, id).changes === 1;
      });
    },

    enqueue(owner, deviceId, tool, args = {}) {
      purge();
      return transaction(() => {
        const device = db.prepare('SELECT capabilities FROM paired_devices WHERE owner=? AND id=?').get(owner, deviceId);
        if (!device) reject('دستگاه پیدا نشد.', 404);
        validate(tool, args, JSON.parse(device.capabilities));
        const pending = db.prepare("SELECT count(*) AS n FROM device_jobs WHERE device=? AND status IN ('queued','running') AND expires>?")
          .get(deviceId, now());
        if (pending.n >= 8) reject('این دستگاه مشغول است. کمی صبر کنید.', 429);
        const id = randomUUID();
        db.prepare("INSERT INTO device_jobs(id,device,tool,args,status,expires) VALUES (?,?,?,?,'queued',?)")
          .run(id, deviceId, tool, encode(id + '/args', args), now() + jobLifetime);
        return { id };
      });
    },

    getJob(owner, jobId) {
      purge();
      const job = db.prepare(`SELECT j.id,j.status,j.expires,j.result,j.error FROM device_jobs j
          JOIN paired_devices d ON d.id=j.device WHERE d.owner=? AND j.id=?`).get(owner, jobId);
      if (!job) return null;
      const { id, status, expires, result, error } = job;
      if (['queued', 'running'].includes(status) && expires <= now()) {
        return { id, status: 'failed', result: null, error: 'مهلت پاسخ دستگاه تمام شد.' };
      }
      return { id, status, result: result == null ? null : decode(id + '/result', result), error };
    },

    poll(token) {
      purge();
      return transaction(() => {
        const deviceId = authenticate(token);
        // Claim once. A lost response must not trigger a second paid CLI run.
        const job = db.prepare(`UPDATE device_jobs SET status='running' WHERE id=(
            SELECT id FROM device_jobs WHERE device=? AND status='queued' AND expires>?
            ORDER BY expires,rowid LIMIT 1
          ) RETURNING id,tool,args,expires`).get(deviceId, now());
        if (!job) return { job: null };
        return { job: { id: job.id, tool: job.tool, args: decode(job.id + '/args', job.args), ttlMs: job.expires - now() } };
      });
    },

    complete(token, body) {
      const deviceId = authenticate(token);
      const { id, result, error } = body ?? {};
      if (!validText(id, 64) || (result === undefined) === (error === undefined)) reject();
      if (error !== undefined && !validText(error, 300)) reject();
      if (result !== undefined && Buffer.byteLength(JSON.stringify(result)) > maxResultBytes) {
        reject('پاسخ دستگاه بیش از حد طولانی است.', 413);
      }
      const encoded = result === undefined ? null : encode(id + '/result', result);
      const updated = db.prepare(`UPDATE device_jobs SET status=?, result=?, error=?, args='{}'
        WHERE id=? AND device=? AND status='running' AND expires>?`)
        .run(error ? 'failed' : 'done', encoded, error ?? null, id, deviceId, now());
      if (!updated.changes) reject('این درخواست دیگر فعال نیست.', 409);
      return { ok: true };
    },
  };
}
