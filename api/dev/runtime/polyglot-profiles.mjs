// Staged Polyglot Stack Profiles (Go, Java, Rust, .NET, Node, Python) & Ephemeral DB/Cache Lifecycle (T084 · FR13, FR16 · A11, A26).
//
// Invariants (platform-matrix.md §حداقل پروفایل ابزارها & tasks.md T084):
//   1. Probes real installed toolchains (`go`, `javac`, `cargo`/`rustc`, `dotnet`, `node`, `python3`) with
//      actual execution (catching macOS `/usr/bin/javac` stub!) and produces an honest capability report
//      with real version strings or explicit `toolchain_not_installed` reason.
//   2. Provides independent `setup -> build -> test -> teardown` lifecycle per stack inside an isolated
//      scratch directory so zero global host state is mutated.
//   3. Provides ephemeral SQLite DB (`createEphemeralDbService`) and ephemeral in-process TCP key-value
//      cache (`createEphemeralCacheService`) with health check and guaranteed teardown!

import {
  existsSync,
  mkdirSync,
  rmSync,
  readdirSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { fail } from '../../store.mjs'

const STACK_SPECS = {
  go: {
    id: 'go',
    markers: ['go.mod', 'go.work'],
    versionCmd: ['go', ['version']],
    defaultSetup: 'go mod download',
    defaultBuild: 'go build ./...',
    defaultTest: 'go test ./...',
  },
  java: {
    id: 'java',
    markers: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'gradlew', 'mvnw'],
    versionCmd: ['javac', ['-version']],
    defaultSetup: 'true',
    defaultBuild: 'javac *.java',
    defaultTest: 'java -ea MainTest',
  },
  rust: {
    id: 'rust',
    markers: ['Cargo.toml', 'Cargo.lock'],
    versionCmd: ['cargo', ['--version']],
    defaultSetup: 'cargo fetch --locked',
    defaultBuild: 'cargo build --locked',
    defaultTest: 'cargo test --locked',
  },
  dotnet: {
    id: 'dotnet',
    markers: ['global.json', 'Directory.Build.props'],
    extMarkers: ['.csproj', '.sln', '.fsproj'],
    versionCmd: ['dotnet', ['--version']],
    defaultSetup: 'dotnet restore',
    defaultBuild: 'dotnet build --no-restore',
    defaultTest: 'dotnet test --no-build',
  },
  node: {
    id: 'node',
    markers: ['package.json'],
    versionCmd: [process.execPath, ['--version']],
    defaultSetup: 'true',
    defaultBuild: 'node --check index.mjs || true',
    defaultTest: 'node --test',
  },
  python: {
    id: 'python',
    markers: ['pyproject.toml', 'requirements.txt', 'setup.py'],
    versionCmd: ['python3', ['--version']],
    defaultSetup: 'true',
    defaultBuild: 'python3 -m py_compile *.py || true',
    defaultTest: 'python3 -m unittest',
  },
}

export function detectProjectStacks(projectDir) {
  const abs = resolve(projectDir)
  if (!existsSync(abs)) return []
  const names = readdirSync(abs)
  const detected = []
  for (const [id, spec] of Object.entries(STACK_SPECS)) {
    const hasMarker = spec.markers.some(m => names.includes(m))
    const hasExt = (spec.extMarkers || []).some(ext => names.some(n => n.endsWith(ext)))
    if (hasMarker || hasExt) detected.push(id)
  }
  return detected
}

export function probePolyglotCapabilities() {
  const report = {}
  const cleanEnv = {
    PATH: process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  }

  for (const [id, spec] of Object.entries(STACK_SPECS)) {
    const [bin, args] = spec.versionCmd
    const res = spawnSync(bin, args, {
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 4000,
    })
    const combined = `${res.stdout || ''} ${res.stderr || ''}`.trim()
    // Detect macOS stub (`Unable to locate a Java Runtime`):
    const isStubFailure = /Unable to locate a Java Runtime|No Java runtime present/i.test(combined)
    const available = res.status === 0 && !res.error && !isStubFailure

    report[id] = {
      stack: id,
      available,
      status: available ? 'ready' : 'toolchain_not_installed_on_host',
      version: available ? combined.split(/\r?\n/)[0].trim() : null,
      unavailableReason: available
        ? null
        : isStubFailure
          ? 'macOS_java_stub_without_jdk'
          : res.error?.code || combined.slice(0, 140) || 'binary_missing',
    }
  }
  return report
}

export function runStackLifecycle({
  stack,
  projectDir,
  scratchBuildDir,
  setupCommand = null,
  buildCommand = null,
  testCommand = null,
}) {
  const spec = STACK_SPECS[stack]
  if (!spec) fail(422, `پروفایل زبان پشتیبانی نمی‌شود: ${stack}`)
  const caps = probePolyglotCapabilities()
  const cap = caps[stack]

  if (!cap.available) {
    return {
      stack,
      supportedOnCurrentHost: false,
      capabilityReport: cap,
      stages: [],
      teardownCompleted: true,
    }
  }

  const absProj = resolve(projectDir)
  const absScratch = resolve(scratchBuildDir)
  mkdirSync(absScratch, { recursive: true, mode: 0o700 })

  const cleanEnv = {
    PATH: process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: absScratch,
    TMPDIR: absScratch,
    GOCACHE: join(absScratch, 'gocache'),
    GOPATH: join(absScratch, 'gopath'),
    CARGO_TARGET_DIR: join(absScratch, 'cargo-target'),
    DOTNET_CLI_HOME: join(absScratch, 'dotnet-home'),
  }

  const stages = []
  const pipeline = [
    ['setup', setupCommand ?? spec.defaultSetup],
    ['build', buildCommand ?? spec.defaultBuild],
    ['test', testCommand ?? spec.defaultTest],
  ]

  let allPassed = true
  try {
    for (const [stageName, cmd] of pipeline) {
      const started = Date.now()
      const res = spawnSync('/bin/sh', ['-c', cmd], {
        cwd: absProj,
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 30_000,
      })
      const ok = res.status === 0
      stages.push({
        stage: stageName,
        command: cmd,
        ok,
        exitCode: res.status,
        durationMs: Date.now() - started,
        output: `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(0, 1500),
      })
      if (!ok) {
        allPassed = false
        break
      }
    }
  } finally {
    rmSync(absScratch, { recursive: true, force: true })
  }

  return {
    stack,
    supportedOnCurrentHost: true,
    capabilityReport: cap,
    allPassed,
    stages,
    teardownCompleted: !existsSync(absScratch),
  }
}

export function createEphemeralDbService({ scratchDir, initialSchemaSql = '' }) {
  const dir = resolve(scratchDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dbPath = join(dir, 'ephemeral.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  if (initialSchemaSql) db.exec(initialSchemaSql)

  let closed = false
  return {
    kind: 'ephemeral_sqlite',
    dbPath,
    db,
    healthCheck() {
      if (closed) return { healthy: false }
      const r = db.prepare('SELECT 1 AS ok').get()
      return { healthy: r?.ok === 1 }
    },
    async teardown() {
      if (!closed) {
        closed = true
        try {
          db.close()
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true })
      return { cleaned: !existsSync(dir) }
    },
  }
}

export async function createEphemeralCacheService() {
  const store = new Map()
  const sockets = new Set()

  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    let buf = ''
    socket.on('data', chunk => {
      buf += chunk
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() || ''
      for (const line of lines) {
        const parts = line.trim().split(/\s+/)
        const cmd = (parts[0] || '').toUpperCase()
        if (cmd === 'PING') socket.write('+PONG\r\n')
        else if (cmd === 'SET' && parts[1]) {
          store.set(parts[1], parts.slice(2).join(' '))
          socket.write('+OK\r\n')
        } else if (cmd === 'GET' && parts[1]) {
          const val = store.get(parts[1])
          socket.write(val === undefined ? '$-1\r\n' : `$${Buffer.byteLength(val)}\r\n${val}\r\n`)
        } else {
          socket.write('-ERR unknown\r\n')
        }
      }
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  let closed = false

  return {
    kind: 'ephemeral_kv_cache',
    host: '127.0.0.1',
    port,
    url: `tcp://127.0.0.1:${port}`,
    healthCheck() {
      return { healthy: !closed && server.listening, keys: store.size }
    },
    async teardown() {
      if (!closed) {
        closed = true
        for (const s of sockets) s.destroy()
        await new Promise(r => server.close(r))
      }
      store.clear()
      return { cleaned: true }
    },
  }
}
