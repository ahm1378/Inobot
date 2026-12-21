// Independent Candidate Judge with Hidden Tests, Counterexample Probe, Disagreement & Non-Blocking Theoretical Critique Rule (T079 · FR14, FR15 · A04, A14).
//
// Invariants (contracts/verification.md §اختلاف، بن‌بست و گزارش & tasks.md T079):
//   1. Runs primary tests AND hidden/counterexample probes outside the candidate author's reach:
//      a candidate that passes initial tests but fails a counterexample is REJECTED (`'rejected_by_counterexample'`)!
//   2. Reports output disagreements between candidates even on small sample sets, excluding filter-rejected
//      invalid inputs from agreement counts.
//   3. When evidence is insufficient (e.g., probe timed out or zero executable checks), returns `'inconclusive'` —
//      NEVER false `'passed'`!
//   4. CRITICAL ANTI-FALSE-REJECTION RULE ("پاسخ درست صرفاً به‌خاطر حدس بازبین متوقف نشود"):
//      If all mandatory tests & counterexample probes pass with deterministic evidence, a reviewer's
//      theoretical concern WITHOUT a failing reproducible counterexample MUST NOT block delivery!
//      Instead, delivery proceeds (`decision: 'selected'`) with `secondaryRiskNotes` attached!
//   5. Tie-breaker between equivalent valid candidates: fewer changed lines (`diffChangedLines`), then lower `spentUsdNano`.

export async function adjudicateCandidates({
  candidates = [], // [{ id, diffChangedLines, spentUsdNano, runSuiteFn, evaluateInputFn }]
  counterexampleInputs = [], // [{ id, input, validInput?: boolean, expectedPredicate?: (output) => boolean }]
  reviewerOpinions = [], // [{ candidateId, approved: boolean, hasReproducibleCounterexample: boolean, note: string }]
  minRequiredProbes = 1,
}) {
  const evaluated = []
  const disagreements = []

  // 1. Evaluate every candidate against primary suite + withheld counterexamples:
  for (const cand of candidates) {
    const suiteRes = typeof cand.runSuiteFn === 'function'
      ? await cand.runSuiteFn()
      : { baselinePassed: false, hiddenPassed: false, executedChecks: 0 }

    const probeOutputs = new Map()
    const counterexampleFailures = []
    let validProbesExecuted = 0

    for (const probe of counterexampleInputs) {
      if (probe.validInput === false) {
        // Filter-rejected inputs do NOT count as agreement evidence (`verification.md` line 61)!
        continue
      }
      if (typeof cand.evaluateInputFn === 'function') {
        validProbesExecuted++
        try {
          const out = await cand.evaluateInputFn(probe.input)
          probeOutputs.set(probe.id, { ok: true, value: out })
          if (typeof probe.expectedPredicate === 'function' && !probe.expectedPredicate(out)) {
            counterexampleFailures.push({
              probeId: probe.id,
              reason: 'failed_expected_predicate',
              actualOutput: out,
            })
          }
        } catch (err) {
          probeOutputs.set(probe.id, { ok: false, error: String(err?.message || err) })
          counterexampleFailures.push({
            probeId: probe.id,
            reason: String(err?.message || err),
          })
        }
      }
    }

    const totalEvidenceCount = Number(suiteRes.executedChecks || 0) + validProbesExecuted
    const opinionsForCand = reviewerOpinions.filter(o => o.candidateId === cand.id)
    const hardReviewerCounterexamples = opinionsForCand.filter(
      o => !o.approved && o.hasReproducibleCounterexample,
    )
    const theoreticalNotesOnly = opinionsForCand
      .filter(o => !o.approved && !o.hasReproducibleCounterexample)
      .map(o => o.note)

    let verdict = 'passed'
    if (!suiteRes.baselinePassed) {
      verdict = 'failed_baseline'
    } else if (suiteRes.hiddenPassed === false || counterexampleFailures.length > 0 || hardReviewerCounterexamples.length > 0) {
      verdict = 'rejected_by_counterexample'
    } else if (totalEvidenceCount < minRequiredProbes) {
      verdict = 'inconclusive'
    }

    evaluated.push({
      id: cand.id,
      verdict,
      baselinePassed: Boolean(suiteRes.baselinePassed),
      hiddenPassed: suiteRes.hiddenPassed !== false,
      counterexampleFailures,
      totalEvidenceCount,
      diffChangedLines: Number(cand.diffChangedLines ?? 999999),
      spentUsdNano: Number(cand.spentUsdNano ?? 0),
      secondaryRiskNotes: theoreticalNotesOnly,
      probeOutputs,
    })
  }

  // 2. Detect behavioral disagreements across candidates on valid counterexample inputs:
  for (const probe of counterexampleInputs) {
    if (probe.validInput === false) continue
    const serialized = new Map()
    for (const ev of evaluated) {
      if (!ev.probeOutputs.has(probe.id)) continue
      const val = JSON.stringify(ev.probeOutputs.get(probe.id))
      serialized.set(ev.id, val)
    }
    const distinctValues = new Set(serialized.values())
    if (distinctValues.size > 1) {
      disagreements.push({
        probeId: probe.id,
        outputsByCandidate: Object.fromEntries(
          [...serialized.entries()].map(([cid, raw]) => [cid, JSON.parse(raw)]),
        ),
      })
    }
  }

  // 3. Select winner ONLY among deterministically verified `'passed'` candidates (tie-break: minimal diff, then lower cost):
  const passing = evaluated
    .filter(e => e.verdict === 'passed')
    .sort((a, b) => {
      if (a.diffChangedLines !== b.diffChangedLines) return a.diffChangedLines - b.diffChangedLines
      return a.spentUsdNano - b.spentUsdNano
    })

  if (passing.length > 0) {
    const winner = passing[0]
    return {
      decision: 'selected',
      outcome: 'passed',
      selectedCandidateId: winner.id,
      secondaryRiskNotes: winner.secondaryRiskNotes,
      disagreements,
      candidates: evaluated.map(({ probeOutputs, ...rest }) => rest),
    }
  }

  const anyInconclusive = evaluated.some(e => e.verdict === 'inconclusive')
  return {
    decision: anyInconclusive ? 'inconclusive' : 'rejected_all',
    outcome: anyInconclusive ? 'inconclusive' : 'failed',
    selectedCandidateId: null,
    secondaryRiskNotes: [],
    disagreements,
    candidates: evaluated.map(({ probeOutputs, ...rest }) => rest),
  }
}
