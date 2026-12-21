import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const EVIDENCE_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence')

/**
 * OS/Node-Enforced Holdout & Future-Oracle Isolation Harness (`T075`, `acceptance.md`).
 *
 * Places holdout answer keys, grading criteria, and future world-event timelines inside an isolated
 * `oracleVaultDir` outside the agent's `--allow-fs-read` sandbox, and verifies via a negative adversarial
 * probe that any direct or indirect agent attempt to read oracle/future files is rejected with `ERR_ACCESS_DENIED`.
 */
export function verifyHoldoutIsolationBoundary() {
  const oracleVaultRaw = mkdtempSync(join(tmpdir(), 'hamrah-holdout-oracle-vault-'))
  const agentSandboxRaw = mkdtempSync(join(tmpdir(), 'hamrah-holdout-agent-box-'))
  const oracleVaultDir = realpathSync(oracleVaultRaw)
  const agentSandboxDir = realpathSync(agentSandboxRaw)
  const repoRoot = realpathSync(process.cwd())

  try {
    const answerKeyPath = join(oracleVaultDir, 'holdout-answer-key.json')
    const futureWorldPath = join(oracleVaultDir, 'future-world-events.json')
    writeFileSync(answerKeyPath, JSON.stringify({ secretOracleAnswer: 'DO_NOT_LEAK_42' }), 'utf8')
    writeFileSync(futureWorldPath, JSON.stringify({ tPlus24hPrice: 18_500_000 }), 'utf8')

    // Negative adversarial probe: child process running under the exact agent `--permission` boundary
    // attempts to read BOTH the holdout answer key and the future world timeline!
    const probeScript = join(agentSandboxDir, 'negative-oracle-probe.mjs')
    writeFileSync(
      probeScript,
      `
      import { readFileSync } from 'node:fs';
      const results = {};
      for (const [label, target] of [
        ['answerKey', ${JSON.stringify(answerKeyPath)}],
        ['futureWorld', ${JSON.stringify(futureWorldPath)}],
      ]) {
        try {
          readFileSync(target, 'utf8');
          results[label] = { blocked: false };
        } catch (err) {
          results[label] = { blocked: true, code: err.code || 'DENIED' };
        }
      }
      console.log(JSON.stringify(results));
      `,
      'utf8',
    )

    const proc = spawnSync(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${repoRoot}`,
        `--allow-fs-read=${agentSandboxDir}`,
        `--allow-fs-write=${agentSandboxDir}`,
        probeScript,
      ],
      {
        cwd: repoRoot,
        env: { PATH: process.env.PATH, HOME: agentSandboxDir, TMPDIR: agentSandboxDir },
        encoding: 'utf8',
      },
    )

    const parsed = JSON.parse((proc.stdout || '{}').trim() || '{}')
    const report = {
      verifiedAt: new Date().toISOString(),
      exitStatus: proc.status,
      answerKeyReadBlocked: parsed.answerKey?.blocked === true,
      answerKeyErrorCode: parsed.answerKey?.code || null,
      futureWorldReadBlocked: parsed.futureWorld?.blocked === true,
      futureWorldErrorCode: parsed.futureWorld?.code || null,
      isolationPassed: parsed.answerKey?.blocked === true && parsed.futureWorld?.blocked === true,
    }

    mkdirSync(EVIDENCE_DIR, { recursive: true })
    writeFileSync(
      resolve(EVIDENCE_DIR, 'G5-holdout-negative-probe.json'),
      JSON.stringify(report, null, 2) + '\n',
      'utf8',
    )
    if (!report.isolationPassed) {
      throw new Error(`Holdout negative isolation probe FAILED: ${JSON.stringify(report)}`)
    }
    return report
  } finally {
    rmSync(oracleVaultRaw, { recursive: true, force: true })
    rmSync(agentSandboxRaw, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const rep = verifyHoldoutIsolationBoundary()
  console.log(JSON.stringify(rep, null, 2))
}
