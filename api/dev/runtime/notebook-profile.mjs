// Reproducible Seeded Data / Notebook Profile with Pre-Reservation GPU & Budget Gate and Empty-Kernel Replay (T089 · FR13, FR19 · A07, A25).
//
// Invariants (platform-matrix.md §داده & tasks.md T089):
//   1. Pre-reservation hardware & budget check (`preflightExperimentResources`):
//      If `requiresGpu === true` and `gpuAvailable === false`, OR if estimated experiment cost exceeds
//      the user's budget headroom, blocks BEFORE reserving any compute slot or holding budget
//      (`422 gpu_unavailable_before_reservation` / `402 budget_insufficient_before_reservation`)!
//   2. Executes `.ipynb` (or structured Python notebook cells) from a **brand-new empty Python kernel**
//      subprocess with deterministic `PYTHONHASHSEED=<seed>` and seeded `random.seed(<seed>)`, saving
//      per-cell checkpoints (`cellIndex`, `stdout`, `outputSha256`).
//   3. Verifies clean-kernel reproducibility (`verifyCleanKernelReproducibility`): runs the notebook twice
//      in two completely independent fresh Python processes and proves cell-by-cell output SHA-256 match!

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(String(val)).digest('hex')
}

export function detectHostGpuCapability({ simulatedGpuDevice = null } = {}) {
  if (simulatedGpuDevice) {
    return { gpuAvailable: true, vendor: simulatedGpuDevice, probed: true }
  }
  const cleanEnv = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' }
  const nv = spawnSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 2500,
  })
  if (nv.status === 0 && (nv.stdout || '').trim()) {
    return { gpuAvailable: true, vendor: nv.stdout.trim().split(/\r?\n/)[0], probed: true }
  }
  return { gpuAvailable: false, vendor: null, probed: true }
}

export function preflightNotebookExperiment({
  requiresGpu = false,
  estimatedUsdNano = 1_000_000,
  availableBudgetUsdNano = 10_000_000,
  simulatedGpuDevice = null,
}) {
  if (Number(estimatedUsdNano) > Number(availableBudgetUsdNano)) {
    throw Object.assign(
      new Error(
        `بودجهٔ موجود (${availableBudgetUsdNano} نانو‌دلار) برای اجرای این آزمایش (${estimatedUsdNano} نانو‌دلار) کافی نیست؛ پیش از رزرو متوقف شد.`,
      ),
      {
        status: 402,
        public: true,
        code: 'budget_insufficient_before_reservation',
        reservedResources: 0,
      },
    )
  }

  const gpu = detectHostGpuCapability({ simulatedGpuDevice })
  if (requiresGpu && !gpu.gpuAvailable) {
    throw Object.assign(
      new Error('سخت‌افزار GPU موردنیاز این آزمایش در محیط فعلی موجود نیست؛ پیش از رزرو منابع اعلام و متوقف شد.'),
      {
        status: 422,
        public: true,
        code: 'gpu_unavailable_before_reservation',
        reservedResources: 0,
      },
    )
  }

  return {
    ready: true,
    computeProfile: requiresGpu ? 'gpu' : 'cpu',
    gpuVendor: gpu.vendor,
    estimatedUsdNano,
  }
}

export function executeNotebookInFreshKernel({
  notebookCells = [], // Array<string> of Python code cells OR parsed `.ipynb` code cells
  ipynbFilePath = null,
  seed = 42,
  workDir,
  checkpointFile = null,
}) {
  if (!workDir) fail(400, 'مسیر کاری اجرای نوت‌بوک الزامی است.')
  const absWork = resolve(workDir)
  mkdirSync(absWork, { recursive: true, mode: 0o700 })

  let cells = notebookCells
  if (ipynbFilePath) {
    const raw = JSON.parse(readFileSync(resolve(ipynbFilePath), 'utf8'))
    cells = (raw.cells || [])
      .filter(c => c.cell_type === 'code')
      .map(c => (Array.isArray(c.source) ? c.source.join('') : String(c.source || '')))
  }
  if (!Array.isArray(cells) || cells.length === 0) {
    fail(422, 'نوت‌بوک فاقد سلول کد قابل اجرا است.')
  }

  // Build a single fresh-kernel Python driver that seeds `random`, executes every cell in shared kernel globals,
  // captures each cell's stdout deterministically, and checkpoints after every cell:
  const runnerPy = `
import sys, io, json, random, hashlib

SEED = int(sys.argv[1])
CELLS = json.loads(sys.argv[2])
CHK_PATH = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None

random.seed(SEED)
kernel_globals = {"__name__": "__main__", "SEED": SEED, "random": random}
results = []

for idx, src in enumerate(CELLS):
    buf = io.StringIO()
    old_out = sys.stdout
    sys.stdout = buf
    try:
        exec(compile(src, f"<cell_{idx}>", "exec"), kernel_globals)
    finally:
        sys.stdout = old_out
    out_text = buf.getvalue()
    digest = hashlib.sha256(out_text.encode("utf-8")).hexdigest()
    rec = {"cellIndex": idx, "output": out_text, "outputSha256": digest}
    results.append(rec)
    if CHK_PATH:
        with open(CHK_PATH, "w", encoding="utf-8") as f:
            json.dump({"seed": SEED, "completedCells": idx + 1, "cells": results}, f)

print(json.dumps({"ok": True, "seed": SEED, "cells": results}))
`

  const driverPath = join(absWork, '_hamrah_nb_kernel.py')
  writeFileSync(driverPath, runnerPy, 'utf8')

  const res = spawnSync(
    'python3',
    [driverPath, String(seed), JSON.stringify(cells), checkpointFile ? resolve(checkpointFile) : ''],
    {
      cwd: absWork,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: absWork,
        TMPDIR: absWork,
        PYTHONHASHSEED: String(seed),
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  )

  if (res.status !== 0) {
    throw Object.assign(new Error(`خطا در اجرای کرنل نوت‌بوک: ${(res.stderr || '').trim()}`), {
      status: 422,
      public: true,
      code: 'notebook_kernel_execution_failed',
      stderr: res.stderr,
    })
  }

  const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop())
  const notebookDigest = sha256Hex(parsed.cells.map(c => `${c.cellIndex}:${c.outputSha256}`).join('|'))

  return {
    ok: true,
    seed,
    cellCount: parsed.cells.length,
    cells: parsed.cells,
    notebookDigest,
    checkpointSaved: checkpointFile ? existsSync(resolve(checkpointFile)) : false,
  }
}

export function verifyNotebookCleanKernelReproducibility(opts) {
  const run1 = executeNotebookInFreshKernel(opts)
  const run2 = executeNotebookInFreshKernel({ ...opts, checkpointFile: null })
  return {
    reproducibleFromEmptyKernel: run1.notebookDigest === run2.notebookDigest,
    seed: opts.seed ?? 42,
    run1Digest: run1.notebookDigest,
    run2Digest: run2.notebookDigest,
    cells: run1.cells,
    checkpointSaved: run1.checkpointSaved,
  }
}
