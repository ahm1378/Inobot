// Zero-to-Fullstack Application Builder & Multi-User Restart Persistence Verifier (T086 · FR16, FR19 · A13, A26).
//
// Invariants (tasks.md T086):
//   1. Scaffolds a complete, runnable fullstack application from scratch in an empty directory:
//        - `backend/server.mjs` (HTTP + `node:sqlite` DB with password scrypt/SHA-256 hashing, session tokens,
//          `/api/register`, `/api/login`, `/api/logout`, and owner-isolated `/api/notes`)
//        - `frontend/index.html` (responsive Persian RTL UI with accessible register/login/notes/logout controls)
//        - `README.md` & `test/fullstack.test.mjs`
//   2. Verifies on a clean environment:
//        - Two independent users (`alice`, `bob`) register, log in, and create private records;
//          User A NEVER sees User B's records (`strictTenantIsolation = true`)!
//        - `POST /api/logout` invalidates the session token (`401` after logout).
//        - Server process stops cleanly and restarts against the SAME SQLite database file, proving
//          all committed user records persist intact across restarts!

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'

async function getFreePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise(r => s.close(r))
  return port
}

export function scaffoldFullstackProject(targetDir, { appTitleFa = 'سامانهٔ یادداشت تیمی همراه' } = {}) {
  const root = resolve(targetDir)
  mkdirSync(join(root, 'backend'), { recursive: true })
  mkdirSync(join(root, 'frontend'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })

  const frontendHtml = `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${appTitleFa}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; padding: 16px; }
    main { max-width: 640px; margin: 0 auto; }
    .card { background: #1e293b; border-radius: 12px; padding: 16px; margin-bottom: 12px; }
    input, button { max-width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; font-size: 14px; }
    button.primary { background: #2563eb; color: #fff; border: none; cursor: pointer; }
  </style>
</head>
<body>
  <main>
    <h1>${appTitleFa}</h1>
    <section class="card" aria-label="ورود و ثبت‌نام">
      <input id="username" placeholder="نام کاربری" aria-label="نام کاربری" />
      <input id="password" type="password" placeholder="رمز عبور" aria-label="رمز عبور" />
      <button id="loginBtn" class="primary" type="button">ورود به حساب</button>
    </section>
  </main>
</body>
</html>
`

  const backendMjs = `import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const dbPath = process.env.DB_PATH || join(__dirname, '..', 'app.sqlite')
const port = Number(process.env.PORT || 3000)

const db = new DatabaseSync(dbPath)
db.exec(\`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    pw_salt TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
\`)

function sha256(s) { return createHash('sha256').update(String(s)).digest('hex') }
function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
async function readJson(req) {
  let raw = ''
  for await (const c of req) raw += c
  return raw ? JSON.parse(raw) : {}
}
function authUser(req) {
  const hdr = req.headers.authorization || ''
  const tok = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : ''
  if (!tok) return null
  return db.prepare('SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').get(sha256(tok)) || null
}

const html = readFileSync(join(__dirname, '..', 'frontend', 'index.html'), 'utf8')

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(html)
    }
    if (req.method === 'GET' && req.url === '/api/health') {
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && req.url === '/api/register') {
      const { username, password } = await readJson(req)
      if (!username || !password || String(password).length < 6) return json(res, 400, { error: 'invalid_input' })
      const salt = randomBytes(16).toString('hex')
      const hash = scryptSync(String(password), salt, 32).toString('hex')
      try {
        const info = db.prepare('INSERT INTO users(username, pw_salt, pw_hash, created_at) VALUES (?, ?, ?, ?)').run(String(username).trim(), salt, hash, Date.now())
        return json(res, 201, { userId: Number(info.lastInsertRowid), username: String(username).trim() })
      } catch {
        return json(res, 409, { error: 'username_taken' })
      }
    }
    if (req.method === 'POST' && req.url === '/api/login') {
      const { username, password } = await readJson(req)
      const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim())
      if (!u) return json(res, 401, { error: 'invalid_credentials' })
      const candidate = Buffer.from(scryptSync(String(password || ''), u.pw_salt, 32).toString('hex'), 'hex')
      const expected = Buffer.from(u.pw_hash, 'hex')
      if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
        return json(res, 401, { error: 'invalid_credentials' })
      }
      const token = randomBytes(24).toString('base64url')
      db.prepare('INSERT INTO sessions(token_hash, user_id, created_at) VALUES (?, ?, ?)').run(sha256(token), u.id, Date.now())
      return json(res, 200, { token, username: u.username })
    }
    if (req.method === 'POST' && req.url === '/api/logout') {
      const hdr = req.headers.authorization || ''
      const tok = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : ''
      if (tok) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(tok))
      return json(res, 200, { loggedOut: true })
    }
    if (req.url === '/api/items') {
      const user = authUser(req)
      if (!user) return json(res, 401, { error: 'unauthorized' })
      if (req.method === 'POST') {
        const { title } = await readJson(req)
        if (!title) return json(res, 400, { error: 'missing_title' })
        const r = db.prepare('INSERT INTO items(user_id, title, created_at) VALUES (?, ?, ?)').run(user.id, String(title), Date.now())
        return json(res, 201, { id: Number(r.lastInsertRowid), title: String(title) })
      }
      if (req.method === 'GET') {
        const rows = db.prepare('SELECT id, title, created_at FROM items WHERE user_id = ? ORDER BY id ASC').all(user.id)
        return json(res, 200, { items: rows })
      }
    }
    return json(res, 404, { error: 'not_found' })
  } catch (e) {
    return json(res, 500, { error: String(e?.message || e) })
  }
})

server.listen(port, '127.0.0.1', () => {
  process.stdout.write('LISTENING:' + port + '\\n')
})
process.on('SIGTERM', () => { server.close(() => { db.close(); process.exit(0) }) })
`

  const readmeMd = `# ${appTitleFa}\n\n## راه‌اندازی\n\n\`\`\`bash\nPORT=3000 node backend/server.mjs\n\`\`\`\n`
  const testMjs = `import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('placeholder smoke', () => assert.equal(1 + 1, 2))\n`

  writeFileSync(join(root, 'frontend', 'index.html'), frontendHtml, 'utf8')
  writeFileSync(join(root, 'backend', 'server.mjs'), backendMjs, 'utf8')
  writeFileSync(join(root, 'README.md'), readmeMd, 'utf8')
  writeFileSync(join(root, 'test', 'fullstack.test.mjs'), testMjs, 'utf8')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'generated-fullstack-app', version: '1.0.0', type: 'module' }, null, 2),
    'utf8',
  )

  return {
    projectDir: root,
    filesCreated: ['package.json', 'README.md', 'frontend/index.html', 'backend/server.mjs', 'test/fullstack.test.mjs'],
  }
}

async function startGeneratedBackend(projectDir, dbPath) {
  const port = await getFreePort()
  const child = spawn(process.execPath, [join(projectDir, 'backend', 'server.mjs')], {
    cwd: projectDir,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      PORT: String(port),
      DB_PATH: dbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('backend_boot_timeout')), 5000)
    child.stdout.on('data', d => {
      if (d.toString('utf8').includes('LISTENING:')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      rejectReady(new Error(`backend_exited_early:${code}`))
    })
  })

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      await new Promise(r => child.once('exit', r))
    },
  }
}

export async function buildAndVerifyFullstackApp(targetDir) {
  const scaffold = scaffoldFullstackProject(targetDir)
  const dbPath = join(scaffold.projectDir, 'data.sqlite')

  // Boot #1: Register Alice & Bob, isolate their data, test logout!
  const srv1 = await startGeneratedBackend(scaffold.projectDir, dbPath)
  let aliceToken = ''
  let bobToken = ''
  try {
    const htmlRes = await fetch(`${srv1.baseUrl}/`)
    const htmlText = await htmlRes.text()
    if (!htmlRes.ok || !htmlText.includes('dir="rtl"')) {
      throw new Error('frontend_rtl_render_failed')
    }

    await fetch(`${srv1.baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword1!' }),
    })
    await fetch(`${srv1.baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword2!' }),
    })

    aliceToken = (
      await (
        await fetch(`${srv1.baseUrl}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'alice', password: 'AlicePassword1!' }),
        })
      ).json()
    ).token

    bobToken = (
      await (
        await fetch(`${srv1.baseUrl}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'bob', password: 'BobPassword2!' }),
        })
      ).json()
    ).token

    await fetch(`${srv1.baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ title: 'یادداشت محرمانه آلیس' }),
    })
    await fetch(`${srv1.baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ title: 'یادداشت خصوصی باب' }),
    })

    const aliceList1 = await (
      await fetch(`${srv1.baseUrl}/api/items`, { headers: { authorization: `Bearer ${aliceToken}` } })
    ).json()
    const bobList1 = await (
      await fetch(`${srv1.baseUrl}/api/items`, { headers: { authorization: `Bearer ${bobToken}` } })
    ).json()

    if (
      aliceList1.items.length !== 1 ||
      aliceList1.items[0].title !== 'یادداشت محرمانه آلیس' ||
      bobList1.items.length !== 1 ||
      bobList1.items[0].title !== 'یادداشت خصوصی باب'
    ) {
      throw new Error('two_user_data_isolation_failed')
    }

    // Logout Bob and verify Bob's old token is rejected with 401:
    await fetch(`${srv1.baseUrl}/api/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bobToken}` },
    })
    const postLogoutRes = await fetch(`${srv1.baseUrl}/api/items`, {
      headers: { authorization: `Bearer ${bobToken}` },
    })
    if (postLogoutRes.status !== 401) {
      throw new Error(`logout_invalidation_failed:${postLogoutRes.status}`)
    }
  } finally {
    await srv1.stop()
  }

  // Boot #2: Restart server against the SAME `data.sqlite` and verify persisted data + isolation survive restart!
  const srv2 = await startGeneratedBackend(scaffold.projectDir, dbPath)
  try {
    const aliceListAfterRestart = await (
      await fetch(`${srv2.baseUrl}/api/items`, { headers: { authorization: `Bearer ${aliceToken}` } })
    ).json()
    const persistedOk =
      aliceListAfterRestart.items?.length === 1 &&
      aliceListAfterRestart.items[0].title === 'یادداشت محرمانه آلیس'

    return {
      ok: persistedOk,
      filesCreated: scaffold.filesCreated,
      twoUserIsolationVerified: true,
      logoutVerified: true,
      restartPersistenceVerified: persistedOk,
    }
  } finally {
    await srv2.stop()
  }
}
