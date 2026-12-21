// Line-Diff & Hunk Parser, Version Comparator & Partial-Delivery Invalidation Engine (T042 · FR17, FR19 · A13, A15).
//
// Invariants (contracts/accounts-git.md §Git #4 & tasks.md T042):
//   1. Parses unified Git patches into structured per-file diffs (added, deleted, modified, renamed,
//      mode changes, lockfile/dependency flag, sensitive-path flag) and individually addressable hunks
//      with exact old/new line numbers!
//   2. Compares two revisions/checkpoints (`compareRevisionSnapshots`) so the user can inspect what
//      changed between revision N and revision M.
//   3. Selective hunk/file delivery (`createSelectiveDiffRevision`): applying a subset of files or hunks
//      onto the base snapshot creates a new `RunRevision`, recomputes `manifestDigest` & `grantDigest`,
//      and IMMEDIATELY invalidates prior approvals and verification verdicts (`verificationInvalidated: true`)
//      so an untested partial diff can NEVER be published as verified!

import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|requirements\.txt)$/i
const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.github\/workflows\/|Dockerfile|compose\.ya?ml|\.env|auth|security|migrations\/)/i

export function parseUnifiedDiff(patchText = '') {
  const lines = String(patchText || '').split('\n')
  const files = []
  let currentFile = null
  let currentHunk = null
  let oldLine = 0
  let newLine = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+) b\/(.+)$/)
      const oldPath = m ? m[1] : ''
      const newPath = m ? m[2] : ''
      currentFile = {
        fileIndex: files.length,
        oldPath,
        newPath,
        path: newPath || oldPath,
        status: 'modified',
        oldMode: null,
        newMode: null,
        isLockfile: LOCKFILE_RE.test(newPath || oldPath),
        isSensitivePath: SENSITIVE_PATH_RE.test(newPath || oldPath),
        additions: 0,
        deletions: 0,
        headerLines: [line],
        hunks: [],
      }
      files.push(currentFile)
      currentHunk = null
      continue
    }

    if (!currentFile) continue

    if (line.startsWith('@@ ')) {
      const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/)
      oldLine = Number(hm?.[1] || 1)
      newLine = Number(hm?.[3] || 1)
      const hunkId = `${currentFile.path}#h${currentFile.hunks.length + 1}`
      currentHunk = {
        id: hunkId,
        header: line,
        oldStart: oldLine,
        oldCount: Number(hm?.[2] ?? 1),
        newStart: newLine,
        newCount: Number(hm?.[4] ?? 1),
        contextHeading: (hm?.[5] || '').trim(),
        rawLines: [line],
        lines: [],
      }
      currentFile.hunks.push(currentHunk)
      continue
    }

    if (!currentHunk) {
      currentFile.headerLines.push(line)
      if (line.startsWith('new file mode ')) {
        currentFile.status = 'added'
        currentFile.newMode = line.slice('new file mode '.length).trim()
      } else if (line.startsWith('deleted file mode ')) {
        currentFile.status = 'deleted'
        currentFile.oldMode = line.slice('deleted file mode '.length).trim()
      } else if (line.startsWith('old mode ')) {
        currentFile.oldMode = line.slice('old mode '.length).trim()
      } else if (line.startsWith('new mode ')) {
        currentFile.newMode = line.slice('new mode '.length).trim()
      } else if (line.startsWith('rename from ')) {
        currentFile.status = 'renamed'
        currentFile.oldPath = line.slice('rename from '.length).trim()
      } else if (line.startsWith('rename to ')) {
        currentFile.status = 'renamed'
        currentFile.newPath = line.slice('rename to '.length).trim()
        currentFile.path = currentFile.newPath
      }
      continue
    }

    // Inside a hunk:
    if (line === '' && i === lines.length - 1) continue
    currentHunk.rawLines.push(line)
    if (line.startsWith('+')) {
      currentFile.additions++
      currentHunk.lines.push({ type: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      currentFile.deletions++
      currentHunk.lines.push({ type: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) })
    } else if (line.startsWith('\\ No newline')) {
      currentHunk.lines.push({ type: 'meta', oldLine: null, newLine: null, text: line })
    } else {
      currentHunk.lines.push({
        type: 'context',
        oldLine: oldLine++,
        newLine: newLine++,
        text: line.startsWith(' ') ? line.slice(1) : line,
      })
    }
  }

  const totalAdditions = files.reduce((s, f) => s + f.additions, 0)
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0)
  const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0)

  return {
    fileCount: files.length,
    totalHunks,
    totalAdditions,
    totalDeletions,
    hasLockfileChanges: files.some(f => f.isLockfile),
    hasSensitivePathChanges: files.some(f => f.isSensitivePath),
    files,
  }
}

export function applyHunksToFileText(baseText = '', selectedHunks = []) {
  if (!selectedHunks.length) return baseText
  const hasTrailingNewline = baseText.endsWith('\n')
  const baseLines = baseText === '' ? [] : (hasTrailingNewline ? baseText.slice(0, -1) : baseText).split('\n')
  const out = []
  let cursor = 0 // 0-indexed into baseLines

  const ordered = [...selectedHunks].sort((a, b) => a.oldStart - b.oldStart)
  for (const hunk of ordered) {
    const startIdx = Math.max(0, hunk.oldStart - 1)
    while (cursor < startIdx && cursor < baseLines.length) {
      out.push(baseLines[cursor++])
    }
    for (const hl of hunk.lines) {
      if (hl.type === 'meta') continue
      if (hl.type === 'context') {
        if (cursor < baseLines.length && baseLines[cursor] !== hl.text) {
          fail(422, `عدم تطابق خط زمینه در Hunk (${hunk.id}).`)
        }
        out.push(hl.text)
        cursor++
      } else if (hl.type === 'del') {
        if (cursor >= baseLines.length || baseLines[cursor] !== hl.text) {
          fail(422, `عدم تطابق خط حذفی در Hunk (${hunk.id}).`)
        }
        cursor++
      } else if (hl.type === 'add') {
        out.push(hl.text)
      }
    }
  }
  while (cursor < baseLines.length) {
    out.push(baseLines[cursor++])
  }
  return out.length === 0 ? '' : out.join('\n') + (hasTrailingNewline || baseText === '' ? '\n' : '')
}

export function compareSnapshotRevisions(snapshotStore, actorUid, fromSnapshotId, toSnapshotId) {
  const fromSnap = snapshotStore.readVerifiedSnapshotFiles(actorUid, fromSnapshotId)
  const toSnap = snapshotStore.readVerifiedSnapshotFiles(actorUid, toSnapshotId)
  const allPaths = new Set([...fromSnap.files.keys(), ...toSnap.files.keys()])
  const summary = []

  for (const p of [...allPaths].sort()) {
    const a = fromSnap.files.get(p)
    const b = toSnap.files.get(p)
    if (!a && b) summary.push({ path: p, status: 'added', bytesAfter: b.buffer.length })
    else if (a && !b) summary.push({ path: p, status: 'deleted', bytesBefore: a.buffer.length })
    else if (a && b) {
      const ha = createHash('sha256').update(a.buffer).digest('hex')
      const hb = createHash('sha256').update(b.buffer).digest('hex')
      if (ha !== hb || a.mode !== b.mode) {
        summary.push({
          path: p,
          status: 'modified',
          modeChanged: a.mode !== b.mode,
          shaBefore: ha,
          shaAfter: hb,
        })
      }
    }
  }
  return {
    fromSnapshotId,
    toSnapshotId,
    changedCount: summary.length,
    changes: summary,
  }
}

export function createSelectiveDiffRevision({
  store,
  runStore,
  snapshotStore,
  checkpoints,
  eventEngine,
  actorUid,
  runId,
  baseSnapshotId,
  parsedDiff,
  selectedHunkIds, // Array<string> of hunk IDs chosen by user
}) {
  if (!Array.isArray(selectedHunkIds) || selectedHunkIds.length === 0) {
    fail(400, 'حداقل یک Hunk برای ساخت نسخهٔ انتخابی باید انتخاب شود.')
  }
  const chosenSet = new Set(selectedHunkIds)
  const allHunkIds = parsedDiff.files.flatMap(f => f.hunks.map(h => h.id))
  const isPartial =
    chosenSet.size < allHunkIds.length || allHunkIds.some(id => !chosenSet.has(id))

  const baseRead = snapshotStore.readVerifiedSnapshotFiles(actorUid, baseSnapshotId)
  const nextFiles = new Map()
  for (const [p, info] of baseRead.files.entries()) {
    nextFiles.set(p, info.buffer)
  }

  for (const fileDiff of parsedDiff.files) {
    const chosenHunks = fileDiff.hunks.filter(h => chosenSet.has(h.id))
    if (chosenHunks.length === 0) continue

    if (fileDiff.status === 'deleted' && chosenHunks.length === fileDiff.hunks.length) {
      nextFiles.delete(fileDiff.oldPath || fileDiff.path)
      continue
    }
    const baseText = baseRead.files.has(fileDiff.oldPath || fileDiff.path)
      ? baseRead.files.get(fileDiff.oldPath || fileDiff.path).buffer.toString('utf8')
      : ''
    const patchedText = applyHunksToFileText(baseText, chosenHunks)
    nextFiles.set(fileDiff.newPath || fileDiff.path, Buffer.from(patchedText, 'utf8'))
  }

  const currentRun = runStore.getRun(actorUid, runId)

  // Invalidate all previous pending/approved grants for this Run!
  if (store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dev_approvals'")) {
    store.run(
      "UPDATE dev_approvals SET status = 'invalidated' WHERE run_id = ? AND status IN ('pending','approved')",
      runId,
    )
  }

  // Advance to a new RunRevision (`revision + 1`) and mark outcome `unknown` + state `queued` or `preflight`
  // so old test verdicts CANNOT apply to the partial selection!
  const newRevRun = runStore.addRevision({
    runId,
    actorUid,
    goal: `${currentRun.goal} [انتخاب جزئی Diff: ${chosenSet.size} از ${allHunkIds.length} بخش]`,
    plan: {
      ...(currentRun.revision?.plan || {}),
      partialDiffSelection: {
        selectedHunkIds: [...chosenSet],
        totalAvailableHunks: allHunkIds.length,
        isPartial,
      },
    },
  })

  const partialChk = checkpoints.commitCheckpoint({
    ownerId: currentRun.ownerId,
    runId,
    revision: newRevRun.currentRevision,
    stage: 'partial_diff_unverified',
    baseSha: baseRead.meta.baseSha,
    parentSnapshotId: baseSnapshotId,
    files: nextFiles,
    testSpec: {
      verdict: null,
      verificationInvalidated: true,
      reason: 'partial_diff_selected_requires_fresh_verification',
    },
  })

  // Reset run state from `ready` -> `awaiting_approval` (or `preflight`) with `outcome = 'unknown'`!
  const freshRun = runStore.getRun(actorUid, runId)
  const targetState = freshRun.state === 'ready' ? 'awaiting_approval' : freshRun.state
  eventEngine.applyCommand({
    actorUid,
    runId,
    requestId: `partial_diff_r${newRevRun.currentRevision}_${partialChk.id}`,
    expectedVersion: freshRun.version,
    command: 'select_partial_diff',
    nextState: targetState,
    nextPhase: 'test',
    nextOutcome: 'unknown',
    nextDeliveryState: 'none',
    checkpointId: partialChk.id,
    eventKind: 'instruction.applied',
    eventBody: {
      action: 'select_partial_diff',
      revision: newRevRun.currentRevision,
      selectedHunks: chosenSet.size,
      totalHunks: allHunkIds.length,
      verificationInvalidated: true,
      previousApprovalsInvalidated: true,
    },
  })

  return {
    runId,
    newRevision: newRevRun.currentRevision,
    checkpointId: partialChk.id,
    snapshotId: partialChk.snapshotId,
    isPartial,
    verificationInvalidated: true,
    previousApprovalsInvalidated: true,
    state: targetState,
    outcome: 'unknown',
  }
}
