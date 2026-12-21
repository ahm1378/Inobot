// Unified Multi-Surface Developer Intent Parser (T013 · FR01 · A01).
//
// Normalizes 5 input surfaces into a single canonical Intent structure:
//   1. Natural Persian/English chat message
//   2. `/repo <source> <goal>`
//   3. `/agy <source|goal>`
//   4. File / archive upload attachment (`attachmentRefs`)
//   5. Structured Start/Clarification Card response (`cardResponse`)
//
// Safety invariant (A01):
//   - Quoted commands (`> /repo ...`), code-fenced examples (```/repo ...```), meta-questions
//     ("چطور با /repo کار کنم؟", "what does /agy do?"), and critiques/negations ("اجرا نکن، فقط نقدش کن")
//     NEVER produce an executable intent (`executable: false`, `kind: 'critique_or_question'`).

import { extractQuotedAndOuterText, analyzePersianUtterance } from '../../intelligence/normalize.mjs'

const GITHUB_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git|\/|\s|$)/i
const GITLAB_URL_RE = /https:\/\/gitlab\.com\/([A-Za-z0-9_./-]+?)(?:\.git|\/|\s|$)/i
const UPLOAD_REF_RE = /\bupload:([a-f0-9-]{8,64})\b/i

const STATUS_ONLY_RE =
  /^(?:این\s+کار\s+|پروژه\s+|اون\s+|همون\s+)?(?:چی\s*شد|در\s*چه\s*حالیه|چه\s*خبر|وضعیت(?:ش)?\s*(?:چیه|چطوره)?|کجا\s*رسید|تمام\s*شد|تموم\s*شد|what(?:'s|\s+is)\s+the\s+status|status\??|how\s+is\s+it\s+going)\s*[؟?!.]*$/i

const NEGATION_OR_CRITIQUE_RE =
  /(?:اجرا\s*نکن|شروع\s*نکن|نساز|به\s+(?:antigravity|آنتی‌?گرویتی|آنتی‌?گراویتی)\s+نده|نمی‌?خوام\s+اجرا|فقط\s+(?:نقد|بررسی\s+متن|توضیح|ترجمه|خلاصه(?:\s+می‌?خوام)?|پرامپت(?:ش)?(?:\s+رو)?\s+بده|متن(?:ش)?(?:\s+رو)?\s+بده)|این\s+مثال\s+را?\s+نقد\s+کن|چطور\s+(?:از|با|به)|چگونه\s+(?:از|با)|چرا\s+[\s\S]{0,60}?(?:باگ|خطا|ارور|مشکل|پیش\s+می‌?آد|پیش\s+میاد|اتفاق\s+می‌?افته)|علت\s+(?:این\s+)?(?:باگ|خطا|مشکل)|چیست[؟?]?|یعنی\s+چی|how\s+to\s+use\s+\/(?:repo|agy)|why\s+does\s+this\s+bug|do\s+not\s+(?:run|execute|start)|only\s+(?:critique|summarize|explain)|critique\s+this\s+example)/iu

const CODING_ACTION_RE =
  /(?:باگ|خطا|تست|آزمون|اصلاح|درست\s*کن|پیاده(?:‌|\s*)سازی|بنویس|اضافه\s*کن|رفکتور|ریپو|مخزن|پچ|برنچ|ادامه\s*بده|همونو\s*ادامه|رویش\s*کار\s*کن|ببر\s*جلو|تکمیل\s*کن|fix|bug|implement|refactor|patch|test|continue\s+(?:it|that|working)|repository|repo\b)/i

function stripQuotedAndFenced(rawText) {
  const { outerText } = extractQuotedAndOuterText(String(rawText || ''))
  return outerText.replace(/\[نقل‌قول\]/gu, ' ').replace(/\s+/g, ' ').trim()
}

function hadQuotedCommand(rawText) {
  const s = String(rawText || '')
  return (
    /```[\s\S]*?\/(?:repo|agy)\b[\s\S]*?```/i.test(s) ||
    /^\s*>.*\/(?:repo|agy)\b/im.test(s) ||
    /["«][^"»]*\/(?:repo|agy)\b[^"»]*["»]/i.test(s)
  )
}

function extractInlineDirectives(body) {
  const directives = {}
  const cleaned = String(body || '')
    .replace(/^(days|calls|test|setup|branch|ref):[ \t]*(.*)$/gim, (_, key, val) => {
      const k = key.toLowerCase()
      if (k === 'days') directives.days = Number(val.trim())
      else if (k === 'calls') directives.calls = Number(val.trim())
      else if (k === 'test') directives.testCommand = val.trim()
      else if (k === 'setup') directives.setupCommand = val.trim()
      else if (k === 'branch' || k === 'ref') directives.ref = val.trim()
      return ''
    })
    .trim()
  return { goalText: cleaned, directives }
}

function normalizeGoalSummary(text) {
  return String(text || '')
    .replace(/https:\/\/(?:github|gitlab)\.com\/\S+/gi, '')
    .replace(/\bupload:[a-f0-9-]{8,64}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseDeveloperIntent(input = {}) {
  const {
    messageId = '',
    text = '',
    replyTo = null,
    activeProject = null,
    selectedRun = null,
    attachmentRefs = [],
    cardResponse = null,
  } = input

  // 1. Surface 5: Explicit Card Response
  if (cardResponse && typeof cardResponse === 'object') {
    const action = String(cardResponse.action || 'start')
    if (action === 'cancel' || action === 'dismiss') {
      return {
        surface: 'card',
        kind: 'card_cancel',
        executable: false,
        messageId,
        goalSummary: '',
        sourceSpec: null,
        directives: {},
        references: {
          replyTo,
          activeProject: cardResponse.projectId || activeProject || null,
          selectedRun: cardResponse.runId || selectedRun || null,
        },
        cardResponse,
      }
    }
    const rawGoal = cardResponse.goal || text || ''
    const { goalText, directives } = extractInlineDirectives(rawGoal)
    const gh = GITHUB_URL_RE.exec(cardResponse.sourceUrl || rawGoal)
    return {
      surface: 'card',
      kind: 'coding_task',
      executable: true,
      messageId,
      goalSummary: normalizeGoalSummary(goalText) || cardResponse.goalSummary || 'ادامهٔ کار انتخاب‌شده',
      rawGoal: goalText || cardResponse.goalSummary || '',
      sourceSpec: cardResponse.uploadId
        ? { kind: 'upload', uploadId: cardResponse.uploadId, projectHint: cardResponse.projectName || null }
        : gh
          ? {
              kind: 'git_url',
              url: `https://github.com/${gh[1]}/${gh[2]}`,
              owner: gh[1],
              repo: gh[2],
              projectHint: `${gh[1]}/${gh[2]}`,
              ref: cardResponse.ref || directives.ref || 'HEAD',
            }
          : cardResponse.sourceSpec || null,
      directives,
      references: {
        replyTo,
        activeProject: cardResponse.projectId || activeProject || null,
        selectedRun: cardResponse.runId || selectedRun || null,
      },
      cardResponse,
    }
  }

  const raw = String(text || '').trim()
  const utterance = analyzePersianUtterance(raw)
  const unquoted = stripQuotedAndFenced(raw)
  const constraints = {
    forbidExternalSend: utterance.prohibitionClauses.some(c => c.prohibitionOperation === 'external_send'),
    forbidExternalPublish: utterance.prohibitionClauses.some(c => c.prohibitionOperation === 'external_publish'),
    forbidDeploy: utterance.prohibitionClauses.some(c => c.prohibitionOperation === 'deploy'),
  }

  // Check quoted-command / critique / meta-question BEFORE slash or natural matching!
  if (
    (hadQuotedCommand(raw) && !/^\/(?:repo|agy)\b/i.test(unquoted)) ||
    NEGATION_OR_CRITIQUE_RE.test(unquoted)
  ) {
    return {
      surface: 'chat',
      kind: 'critique_or_question',
      executable: false,
      reason: hadQuotedCommand(raw) ? 'quoted_example' : 'negation_or_meta_question',
      messageId,
      goalSummary: '',
      sourceSpec: null,
      directives: {},
      references: { replyTo, activeProject, selectedRun },
    }
  }

  // Zero-dollar deterministic status inquiry ("چی شد؟" / "اون در چه حالیه؟")
  if (unquoted && STATUS_ONLY_RE.test(unquoted) && attachmentRefs.length === 0) {
    return {
      surface: 'chat',
      kind: 'status_query',
      executable: false,
      zeroCostQuery: true,
      messageId,
      goalSummary: '',
      sourceSpec: null,
      directives: {},
      references: { replyTo, activeProject, selectedRun },
    }
  }

  // 2. Surface 2 & 3: `/repo ...` and `/agy ...`
  const slashMatch = unquoted.match(/^\/(repo|agy)(?:\s+([\s\S]*))?$/i)
  if (slashMatch) {
    const cmd = slashMatch[1].toLowerCase()
    const rest = (slashMatch[2] || '').trim()
    if (!rest && attachmentRefs.length === 0) {
      return {
        surface: cmd === 'repo' ? 'slash_repo' : 'slash_agy',
        kind: 'incomplete_command',
        executable: false,
        reason: 'missing_goal_and_source',
        messageId,
        goalSummary: '',
        sourceSpec: null,
        directives: {},
        references: { replyTo, activeProject, selectedRun },
      }
    }

    const firstTokenMatch = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/)
    const token = firstTokenMatch?.[1] || ''
    const afterToken = firstTokenMatch?.[2] || ''
    const ghToken = GITHUB_URL_RE.exec(token)
    const glToken = GITLAB_URL_RE.exec(token)
    const upToken = UPLOAD_REF_RE.exec(token)

    let sourceSpec = null
    let bodyForGoal = rest
    if (ghToken) {
      sourceSpec = {
        kind: 'git_url',
        url: `https://github.com/${ghToken[1]}/${ghToken[2]}`,
        owner: ghToken[1],
        repo: ghToken[2],
        projectHint: `${ghToken[1]}/${ghToken[2]}`,
      }
      bodyForGoal = afterToken
    } else if (glToken) {
      sourceSpec = {
        kind: 'git_url',
        url: `https://gitlab.com/${glToken[1]}`,
        projectHint: glToken[1],
      }
      bodyForGoal = afterToken
    } else if (upToken) {
      sourceSpec = {
        kind: 'upload',
        uploadId: upToken[1],
        projectHint: null,
      }
      bodyForGoal = afterToken
    } else if (attachmentRefs.length > 0) {
      const att = attachmentRefs[0]
      sourceSpec = {
        kind: 'upload',
        uploadId: att.uploadId || att.id,
        projectHint: att.projectName || att.filename?.replace(/\.(?:zip|tar\.gz|tgz)$/i, '') || null,
      }
    }

    const { goalText, directives } = extractInlineDirectives(bodyForGoal)
    if (sourceSpec && directives.ref) sourceSpec.ref = directives.ref

    return {
      surface: cmd === 'repo' ? 'slash_repo' : 'slash_agy',
      kind: 'coding_task',
      executable: true,
      preferredProvider: cmd === 'agy' ? 'antigravity' : null,
      messageId,
      goalSummary: normalizeGoalSummary(goalText) || 'انجام تغییر درخواستی روی مخزن',
      rawGoal: goalText,
      sourceSpec,
      directives,
      references: { replyTo, activeProject, selectedRun },
    }
  }

  // 3. Surface 4: File / Archive Attachment with message
  if (attachmentRefs.length > 0) {
    const att = attachmentRefs[0]
    const { goalText, directives } = extractInlineDirectives(unquoted)
    return {
      surface: 'file_attachment',
      kind: 'coding_task',
      executable: true,
      messageId,
      goalSummary: normalizeGoalSummary(goalText) || 'بررسی و انجام کار روی بستهٔ کد ارسالی',
      rawGoal: goalText,
      sourceSpec: {
        kind: 'upload',
        uploadId: att.uploadId || att.id,
        projectHint: att.projectName || att.filename?.replace(/\.(?:zip|tar\.gz|tgz)$/i, '') || null,
      },
      directives,
      references: { replyTo, activeProject, selectedRun },
    }
  }

  // 4. Surface 1: Natural Language Chat
  const ghInline = GITHUB_URL_RE.exec(unquoted)
  const glInline = GITLAB_URL_RE.exec(unquoted)
  const upInline = UPLOAD_REF_RE.exec(unquoted)
  const hasExplicitRef = Boolean(ghInline || glInline || upInline || activeProject || selectedRun || replyTo)
  const looksLikeCoding = CODING_ACTION_RE.test(unquoted)

  if (!unquoted || (!hasExplicitRef && !looksLikeCoding)) {
    return {
      surface: 'natural_chat',
      kind: 'general_chat',
      executable: false,
      messageId,
      goalSummary: '',
      sourceSpec: null,
      directives: {},
      references: { replyTo, activeProject, selectedRun },
    }
  }

  const { goalText, directives } = extractInlineDirectives(unquoted)
  let sourceSpec = null
  if (ghInline) {
    sourceSpec = {
      kind: 'git_url',
      url: `https://github.com/${ghInline[1]}/${ghInline[2]}`,
      owner: ghInline[1],
      repo: ghInline[2],
      projectHint: `${ghInline[1]}/${ghInline[2]}`,
      ...(directives.ref ? { ref: directives.ref } : {}),
    }
  } else if (glInline) {
    sourceSpec = {
      kind: 'git_url',
      url: `https://gitlab.com/${glInline[1]}`,
      projectHint: glInline[1],
      ...(directives.ref ? { ref: directives.ref } : {}),
    }
  } else if (upInline) {
    sourceSpec = {
      kind: 'upload',
      uploadId: upInline[1],
      projectHint: null,
    }
  }

  return {
    surface: 'natural_chat',
    kind: 'coding_task',
    executable: true,
    messageId,
    goalSummary: normalizeGoalSummary(goalText),
    rawGoal: goalText,
    sourceSpec,
    directives,
    constraints,
    hasExplicitSourceOrCommand: Boolean(sourceSpec || activeProject || selectedRun || replyTo),
    references: { replyTo, activeProject, selectedRun },
  }
}
