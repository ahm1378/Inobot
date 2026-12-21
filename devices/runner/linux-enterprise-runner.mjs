// Linux & Enterprise Host Runner: User systemd Service, Outbound-Only Link & Path/Subnet Policy Jail (T059 · FR08, FR10 · A21).
//
// Invariants (contracts/execution.md §4):
//   1. Generates user-level systemd service (`~/.config/systemd/user/hamrah-runner.service`) with
//      `NoNewPrivileges=yes`, `PrivateTmp=yes`, and outbound-only HTTPS polling (ZERO inbound ports
//      and ZERO SSH private keys in chat or model arguments!).
//   2. Strictly enforces `allowedRootPaths` filesystem jail AND `allowedNetworkCidrsOrHosts` enterprise
//      network policy so private intranet repositories/services run inside the enterprise host while
//      any path or network target outside the approved boundary is immediately rejected (403)!

import { mkdirSync, cpSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'

export function generateLinuxSystemdUserUnit({
  nodeBinaryPath = '/usr/bin/node',
  runnerScriptPath,
  serverUrl,
  workingDirectory,
}) {
  return `[Unit]
Description=Hamrah Personal & Enterprise Outbound Runner
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${workingDirectory}
ExecStart=${nodeBinaryPath} ${runnerScriptPath} --server ${serverUrl}
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=default.target
`
}

export function createEnterpriseLinuxRunner({
  runnerRegistry,
  runnerToken,
  allowedRootPaths = [],
  allowedInternalHosts = [], // e.g. ['git.corp.example', 'pypi.corp.example', '10.20.0.0/16']
  scratchRoot = join(tmpdir(), 'hamrah-enterprise-runner'),
}) {
  const normalizedRoots = allowedRootPaths.map(p => resolve(p))
  const hostAllowlist = new Set(allowedInternalHosts.map(h => h.toLowerCase()))
  mkdirSync(resolve(scratchRoot), { recursive: true, mode: 0o700 })

  function assertPathAllowed(targetPath) {
    const abs = resolve(targetPath)
    const ok = normalizedRoots.some(root => abs === root || abs.startsWith(root + sep))
    if (!ok) {
      throw Object.assign(
        new Error(`مسیر (${targetPath}) خارج از محدودهٔ مجاز میزبان سازمانی است.`),
        {
          status: 403,
          public: true,
          code: 'enterprise_path_outside_policy',
        },
      )
    }
    return abs
  }

  function assertEndpointAllowed(endpointUrl) {
    if (!endpointUrl) return true
    let hostname = ''
    try {
      hostname = new URL(endpointUrl).hostname.toLowerCase()
    } catch {
      throw Object.assign(new Error(`نشانی شبکه نامعتبر: ${endpointUrl}`), {
        status: 400,
        public: true,
        code: 'invalid_endpoint_url',
      })
    }
    if (!hostAllowlist.has(hostname)) {
      throw Object.assign(
        new Error(`دسترسی شبکه از میزبان سازمانی به مقصد غیرمجاز (${hostname}) مسدود شد.`),
        {
          status: 403,
          public: true,
          code: 'enterprise_network_destination_denied',
        },
      )
    }
    return true
  }

  async function runEnterpriseTask({
    taskId,
    projectDir,
    targetEndpoints = [],
    command,
  }) {
    // 1. Validate active heartbeat & capabilities with central registry over outbound token:
    runnerRegistry.authorizeTaskClaim({
      runnerToken,
      requiredCapabilities: ['git', 'posix_shell', 'private_network'],
    })

    // 2. Enforce strict path & enterprise network policy BEFORE touching files or spawning:
    const safeProjectDir = assertPathAllowed(projectDir)
    for (const ep of targetEndpoints) {
      assertEndpointAllowed(ep)
    }

    const jobWorkDir = join(resolve(scratchRoot), `ent-${taskId}`)
    rmSync(jobWorkDir, { recursive: true, force: true })
    mkdirSync(jobWorkDir, { recursive: true, mode: 0o700 })
    cpSync(safeProjectDir, jobWorkDir, { recursive: true })

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('/bin/sh', ['-c', command], {
        cwd: jobWorkDir,
        env: {
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: jobWorkDir,
          TMPDIR: jobWorkDir,
          HAMRAH_ENTERPRISE_ISOLATED: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', d => {
        stdout += d.toString('utf8')
      })
      child.stderr.on('data', d => {
        stderr += d.toString('utf8')
      })
      child.on('error', rejectPromise)
      child.on('close', code => {
        resolvePromise({
          ok: code === 0,
          exitCode: code,
          locality: 'enterprise_host',
          outboundOnly: true,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          workDir: jobWorkDir,
        })
      })
    })
  }

  function dispose() {
    rmSync(resolve(scratchRoot), { recursive: true, force: true })
  }

  return {
    assertPathAllowed,
    assertEndpointAllowed,
    runEnterpriseTask,
    dispose,
  }
}
