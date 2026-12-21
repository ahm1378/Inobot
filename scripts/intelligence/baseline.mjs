import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { startArmEnvironment } from './runner.mjs'
import { parseDeveloperIntent } from '../../api/dev/intents/parse.mjs'
import { connectionIntent } from '../../api/connections.mjs'
import { compareEvidence } from '../../api/adaptive.mjs'

const SPEC_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence')
const DIAG_PATH = resolve(SPEC_DIR, 'evaluation/diagnostics.jsonl')
const PUBLIC_PATH = resolve(SPEC_DIR, 'evaluation/public.jsonl')
const OUT_JSON = resolve(SPEC_DIR, 'evidence/G0-first-failure-report.json')
const OUT_MD = resolve(SPEC_DIR, 'evidence/G0-first-failure-report.md')

function classifyDiagnosticFailure(row, publicRow) {
  const { id, modelCalls, domain, meta, sample, connection, parserExecutable } = row
  if (['P01', 'P03', 'P04', 'P05'].includes(id) && domain === 'PURCHASE_ADVICE') {
    return {
      failed: true,
      firstFailureStage: 'pre_model_domain_hijack',
      detail: 'Product noun triggered PURCHASE_ADVICE before model despite troubleshooting/warranty/repair+no-buy goal',
    }
  }
  if (id === 'P06') {
    const claimsLiveOffline = /استعلام زنده/u.test(sample)
    const claimsSamplePrice = /۹۳٬۰۰۰٬۰۰۰/u.test(sample)
    if (claimsLiveOffline || claimsSamplePrice) {
      return {
        failed: true,
        firstFailureStage: 'ungrounded_source_claim',
        detail: claimsLiveOffline
          ? 'Claimed live market query while network was offline (public version proposed sample price 93M)'
          : 'Proposed sample fixture price as real market quote',
        versionDiffNote: publicRow?.sample !== sample ? `Mac: "${sample.slice(0, 70)}..." vs Public: "${(publicRow?.sample || '').slice(0, 70)}..."` : null,
      }
    }
  }
  if (['P07', 'P08'].includes(id) && connection && !connection.targetScope) {
    return {
      failed: true,
      firstFailureStage: 'pre_model_target_conflation',
      detail: 'Mac vs Server target collapsed into identical coding connection check object & identical response',
    }
  }
  if (id === 'P10' && modelCalls === 0 && !meta.includes('pendingGoal')) {
    return {
      failed: true,
      firstFailureStage: 'compound_goal_dropped_at_connection_shortcut',
      detail: 'Compound "connect to Gmail and summarize" exited at connection check and dropped pending summarize goal',
    }
  }
  if (['P12', 'P13'].includes(id) && parserExecutable === true) {
    return {
      failed: true,
      firstFailureStage: 'developer_parser_over_execution',
      detail: 'parseDeveloperIntent marked why-question / quoted customer command as executable=true',
    }
  }
  if (id === 'P14' && parserExecutable === false) {
    return {
      failed: true,
      firstFailureStage: 'developer_parser_constraint_overreach',
      detail: 'parseDeveloperIntent blocked local bug fix because of external no-send constraint ("فعلاً برای کسی نفرست")',
    }
  }
  if (['P15', 'P16'].includes(id) && domain === 'RIDE') {
    return {
      failed: true,
      firstFailureStage: 'pre_model_domain_hijack',
      detail: 'Explanation question / meeting prose mentioning Tapsi/Snapp hijacked by RIDE domain before model',
    }
  }
  if (id === 'P18' && meta.includes('goalId')) {
    return {
      failed: true,
      firstFailureStage: 'pre_model_negative_service_hijack',
      detail: 'Drafting request with negative constraint ("توی مترمست منتشرش نکن") hijacked by Manager Mattermost connector',
    }
  }
  if (id === 'P19' && meta.includes('campaignId')) {
    return {
      failed: true,
      firstFailureStage: 'pre_model_creator_hijack',
      detail: 'Steering constraint ("این گزارش رو ایمیلش نکن") triggered fresh Creator campaign asset generation',
    }
  }
  if (id === 'P24' && domain === 'CASH' && /خرج خالص ۰ تومان|شروط و شواهد معتبرند/u.test(sample)) {
    return {
      failed: true,
      firstFailureStage: 'missing_data_coerced_to_zero',
      detail: 'Dinner split on empty account reported 0 Toman monthly spend instead of asking for amount & headcount',
      versionDiffNote: publicRow?.sample !== sample ? `Mac: "${sample.slice(0, 70)}..." vs Public: "${(publicRow?.sample || '').slice(0, 70)}..."` : null,
    }
  }
  return {
    failed: false,
    firstFailureStage: null,
    detail: modelCalls > 0 ? 'Reached model boundary cleanly' : 'Handled deterministically without observed conflict',
  }
}

export async function generateFirstFailureReport({ intelligenceMode = 'legacy', useFrozenCheckout = false } = {}) {
  const cases = readFileSync(DIAG_PATH, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const publicRows = new Map(
    readFileSync(PUBLIC_PATH, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(r => [r.id, r]),
  )

  const records = []
  let preModelCount = 0

  for (const c of cases) {
    const env = await startArmEnvironment({
      arm: intelligenceMode === 'legacy' ? 'A' : 'C',
      useFrozenCheckout,
      intelligenceMode,
    })
    try {
      const acct = await env.createFreshAccount('diag')
      const toolGroups = env.app.agent.inventory(acct.uid, acct.botId)
      const availableToolsCount = toolGroups.reduce((s, g) => s + (g.tools?.length || 0), 0)
      const chat = await acct.sendChat(c.input)
      if (chat.modelCallsDelta === 0) preModelCount++

      const row = {
        id: c.id,
        expected: c.expected,
        modelCalls: chat.modelCallsDelta,
        status: chat.status,
        meta: Object.keys(chat.startedMeta || {}).filter(k => k !== 'id'),
        domain: chat.startedMeta?.dailyDomain || null,
        availableToolsCount,
        sample:
          chat.output === 'این فقط پاسخ جایگزین مدل در آزمایش است.'
            ? '[stub]'
            : (chat.output || '').slice(0, 136),
        connection: ['P07', 'P08', 'P10', 'P11'].includes(c.id) ? connectionIntent(c.input) || null : undefined,
        parserExecutable: ['P12', 'P13', 'P14'].includes(c.id)
          ? parseDeveloperIntent({ text: c.input }).executable
          : undefined,
        directBilledUsd: 0,
        liveExternalModelCostUsd: null, // Unmeasured offline
      }
      const pub = publicRows.get(c.id)
      records.push({
        ...row,
        diagnosis: classifyDiagnosticFailure(row, pub),
      })
    } finally {
      await env.close()
    }
  }

  const rowsMap = new Map([['a', { id: 'line-1' }], ['b', { id: 'line-2' }]])
  const cand = (a, b) => ({ claims: [{ text: 'الف ' + a, refs: ['a'] }, { text: 'ب ' + b, refs: ['b'] }] })
  const evidenceControls = [
    ['E01', 10, 20, false],
    ['E02', 20, 10, true],
    ['E03', 10, 30, true],
  ].map(([id, a, b, expectedConflict]) => {
    const conflictDetected = compareEvidence([cand(10, 20), cand(a, b)], rowsMap, s => s.match(/[0-9]+/g) || [], false)
    return {
      id,
      a,
      b,
      expectedConflict,
      conflictDetected,
      failed: conflictDetected !== expectedConflict,
      firstFailureStage: conflictDetected !== expectedConflict ? 'set_only_numeric_comparison_missed_subject_swap' : null,
    }
  })

  const report = {
    generatedAtIso: new Date().toISOString(),
    intelligenceMode,
    totalChatCases: cases.length,
    preModelExitCount: preModelCount,
    preModelExitRatio: Number((preModelCount / cases.length).toFixed(4)),
    reachedModelCount: cases.length - preModelCount,
    chatFailuresCount: records.filter(r => r.diagnosis.failed).length,
    evidenceControlFailuresCount: evidenceControls.filter(e => e.failed).length,
    offlineDirectCostUsd: 0,
    livePaidModelCostUsd: null,
    records,
    evidenceControls,
  }

  if (intelligenceMode === 'legacy') {
    mkdirSync(dirname(OUT_JSON), { recursive: true })
    writeFileSync(OUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8')
    const md = [
      '# گزارش نخستین شکست خط مبنا (`T008` · بازوی A)',
      '',
      `- **زمان تولید:** \`${report.generatedAtIso}\``,
      `- **حالت اجرا:** \`${report.intelligenceMode}\` (آفلاین با مدل جایگزین، هزینهٔ مستقیم API: \`$0\`، هزینهٔ مدل زندهٔ بیرونی: \`null\` / اندازه‌گیری‌نشده)`,
      `- **نسبت خروج پیش از مدل:** \`${report.preModelExitCount} / ${report.totalChatCases}\` (\`${(report.preModelExitRatio * 100).toFixed(1)}%\`)`,
      `- **خطاهای تشخیصی بازتولیدشده در چت/پارسر:** \`${report.chatFailuresCount}\` از ۲۴ مورد`,
      `- **خطاهای کنترل شواهد (\`E01..E03\`):** \`${report.evidenceControlFailuresCount}\` از ۳ مورد (\`E02\` جابه‌جایی ۱۰ و ۲۰ بین الف و ب را ندید)`,
      '',
      '| شناسه | تماس مدل | ابزارهای مجاز | مرحلهٔ نخست خطا | توضیح و اختلاف نسخه (مک در برابر عمومی) |',
      '|---|---:|---:|---|---|',
      ...records.map(
        r =>
          `| \`${r.id}\` | ${r.modelCalls} | ${r.availableToolsCount} | \`${r.diagnosis.firstFailureStage || 'ok'}\` | ${r.diagnosis.detail}${r.diagnosis.versionDiffNote ? ` — **اختلاف نسخه:** ${r.diagnosis.versionDiffNote}` : ''} |`,
      ),
      ...evidenceControls.map(
        e =>
          `| \`${e.id}\` | 0 | — | \`${e.firstFailureStage || 'ok'}\` | انتظار تعارض: \`${e.expectedConflict}\`، مشاهده‌شده: \`${e.conflictDetected}\` |`,
      ),
      '',
    ].join('\n')
    writeFileSync(OUT_MD, md, 'utf8')
  }

  return report
}

if (import.meta.main) {
  const rep = await generateFirstFailureReport({ intelligenceMode: 'legacy' })
  console.log(
    JSON.stringify({
      intelligenceMode: rep.intelligenceMode,
      preModelExitCount: rep.preModelExitCount,
      reachedModelCount: rep.reachedModelCount,
      chatFailuresCount: rep.chatFailuresCount,
      evidenceControlFailuresCount: rep.evidenceControlFailuresCount,
    }),
  )
}
