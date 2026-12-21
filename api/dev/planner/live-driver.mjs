// Production Real-Model Autonomous Driver for Developer Workspace (`api/dev/planner/live-driver.mjs`).
//
// Connects `runVerifiableCodingLoop` (`api/dev/planner/loop.mjs`) to Hamrah's live model providers:
//   - OpenRouter (`complete` from `api/providers.mjs`, enforcing `MAX_PRICE` and recording exact USD nano usage)
//   - Local Ollama (`localChat` from `api/ollama.mjs`, zero external egress & `$0` cloud cost)

import { randomUUID } from 'node:crypto'
import { complete } from '../../providers.mjs'
import { localChat } from '../../ollama.mjs'
import { MAX_PRICE } from '../../budget.mjs'

export function parseStructuredModelJson(rawText) {
  const text = String(rawText || '').trim()
  if (!text) throw new Error('Empty response from model driver')

  // Strip optional markdown code fences (```json ... ```)
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text

  try {
    return JSON.parse(candidate)
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    }
    throw new Error(`Model driver did not return valid JSON: ${text.slice(0, 240)}`)
  }
}

const PLANNER_SYSTEM_PROMPT = `You are Hamrah's Autonomous Verifiable Software Engineer running inside an isolated sandbox.
Respond ONLY with a single valid JSON object (no prose outside JSON).

Output schema:
{
  "thought": "Short 1-sentence engineering reasoning",
  "toolCalls": [
    { "tool": "<tool_name>", "args": { ... } }
  ],
  "readyToVerify": false
}

Available tools:
1. "tree": { "subdir": ".", "maxDepth": 3 }
2. "search": { "query": "needle", "isRegex": false, "subdir": "." }
3. "read_range": { "path": "relative/path", "startLine": 1, "endLine": 200 }
   -> Returns { path, fileSha256, content }. Always read a file before patching it!
4. "create_repro_test": { "path": "test/repro_fix.test.mjs", "content": "...", "testCommand": "node --test test/repro_fix.test.mjs" }
   -> Creates a NEW test file (never overwrite existing baseline tests!) that reproduces the bug and FAILS on the current buggy code.
5. "apply_patch": { "path": "src/file.mjs", "expectedSha256": "<exact fileSha256 from read_range>", "edits": [{ "before": "<exact unique existing snippet>", "after": "<replacement snippet>" }] }
   -> Applies exact hash-guarded edits to production files. NEVER modify existing baseline test files!
6. "write_file": { "path": "src/new_file.mjs", "expectedSha256": null, "content": "..." }
   -> Creates a new file (expectedSha256: null) or overwrites an existing file (expectedSha256 required).

Mandatory Red -> Green Discipline:
- First inspect files with "read_range" (or "search") to see exact code, imports, test runner conventions, and obtain "fileSha256".
- When hasRedWitness is false: create a NEW reproduction test via "create_repro_test" that tests the requested behavior/bug and FAILS on the unpatched code, with "readyToVerify": false.
- When hasRedWitness is true: apply the minimal, clean fix to production source file(s) via "apply_patch" using the exact "fileSha256" from "read_range", and set "readyToVerify": true so the verifier runs the reproduction test and full regression suite.`

const REVIEW_SYSTEM_PROMPT = `You are Hamrah's Independent Code Verification Reviewer.
Inspect the user's goal, the changed files, the RED failing reproduction witness, and the GREEN passing test outputs.
Respond ONLY with a single valid JSON object:
{
  "approved": true,
  "reason": "Concise verification summary explaining why the fix satisfies the goal and tests."
}
Set "approved": false ONLY if the diff fails to address the goal, introduces a bug/security flaw, or hardcodes test cases instead of fixing the real logic.`

export function createLiveDevModelDriver({ env = process.env } = {}) {
  return async function liveDevModelDriver(promptInput) {
    const useLocal = env.HAMRAH_DEV_USE_LOCAL_MODEL === '1'
    const isReview = promptInput?.phase === 'review'
    const systemPrompt = isReview ? REVIEW_SYSTEM_PROMPT : PLANNER_SYSTEM_PROMPT
    const userPayload = JSON.stringify(promptInput, null, 2)

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload },
    ]

    if (useLocal) {
      const localModel = env.LOCAL_MODEL || 'qwen3:4b-instruct'
      const reply = await localChat({
        model: localModel,
        messages,
        project: true,
      })
      const parsed = parseStructuredModelJson(reply?.content)
      return {
        ...parsed,
        usageUsdNano: 0,
        providerReceipt: `ollama_${localModel}_${randomUUID().slice(0, 8)}`,
      }
    }

    const apiKey = env.OPENROUTER_API_KEY
    if (!apiKey) {
      throw Object.assign(new Error('اعتبار مدل سروری (OPENROUTER_API_KEY) تنظیم نشده است.'), {
        status: 503,
        public: true,
        definiteRejection: true,
      })
    }
    const model = env.HAMRAH_DEV_MODEL || env.DEFAULT_MODEL || 'deepseek/deepseek-v4.1-flash'
    let actualUsd = 0
    const reply = await complete({
      provider: 'openrouter',
      key: apiKey,
      model,
      maxPrice: MAX_PRICE,
      project: true,
      deliberate: isReview,
      messages,
      onUsage: cost => {
        if (Number.isFinite(cost) && cost >= 0) actualUsd = cost
      },
    })
    const parsed = parseStructuredModelJson(reply?.content)
    const usageUsdNano = Math.max(0, Math.round(actualUsd * 1_000_000_000))
    return {
      ...parsed,
      usageUsdNano,
      actualUsd,
      modelUsed: model,
      providerReceipt: `or_${model.replace(/[^a-z0-9]+/gi, '_')}_${randomUUID().slice(0, 8)}`,
    }
  }
}
