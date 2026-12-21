import { createHash } from 'node:crypto'

const PII_AND_ID_SCRUB_PATTERNS = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[ID]'],
  [/\b(?:Arm\s+[ABC]|بازوی\s+[ABC]|candidate_b|candidate|legacy)\b/giu, '[SYSTEM]'],
  [/\/Users\/[^\s"'`)]+/g, '[LOCAL_PATH]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]'],
  [/\b09\d{9}\b/g, '[PHONE]'],
]

export function scrubBlindText(raw) {
  let out = String(raw ?? '')
  for (const [rx, repl] of PII_AND_ID_SCRUB_PATTERNS) {
    out = out.replace(rx, repl)
  }
  return out
}

function deterministicCoinFlip(seed, itemId, idx) {
  const h = createHash('sha256').update(`${seed}::${itemId}::${idx}`).digest()
  return h[0] % 2 === 0
}

/**
 * Anonymized, Balanced AB/BA Blind Conversation Style Packet Generator & Two-Rater Agreement Recorder
 * (`T059`, `contracts/conversation.md`, `acceptance.md`).
 *
 * - Strips internal IDs, arm names, file paths, emails, and phone numbers.
 * - Balances presentation order (50% AB, 50% BA across even-sized sets) so position bias cancels out.
 * - Separates blind presentation packet (`publicPacket`) from sealed answer key (`keyMap`).
 */
export function generateBlindStylePacket(pairedSamples = [], { seed = '005-blind-v1' } = {}) {
  const orderFlags = pairedSamples.map((s, i) => deterministicCoinFlip(seed, s.id || i, i))
  // Enforce exact 50/50 AB vs BA balance on >= 2 samples
  const targetSwaps = Math.floor(pairedSamples.length / 2)
  let currentSwaps = orderFlags.filter(Boolean).length
  for (let i = 0; i < orderFlags.length && currentSwaps !== targetSwaps; i++) {
    if (currentSwaps < targetSwaps && !orderFlags[i]) {
      orderFlags[i] = true
      currentSwaps++
    } else if (currentSwaps > targetSwaps && orderFlags[i]) {
      orderFlags[i] = false
      currentSwaps--
    }
  }

  const publicItems = []
  const sealedKey = {}

  pairedSamples.forEach((sample, idx) => {
    const itemCode = `BLIND_${String(idx + 1).padStart(3, '0')}`
    const swap = orderFlags[idx]
    const leftArm = swap ? sample.armRight || 'C' : sample.armLeft || 'A'
    const rightArm = swap ? sample.armLeft || 'A' : sample.armRight || 'C'
    const optionAlpha = scrubBlindText(swap ? sample.replyRight : sample.replyLeft)
    const optionBeta = scrubBlindText(swap ? sample.replyLeft : sample.replyRight)

    publicItems.push({
      itemCode,
      prompt: scrubBlindText(sample.prompt),
      optionAlpha,
      optionBeta,
    })
    sealedKey[itemCode] = {
      originalId: sample.id || String(idx + 1),
      optionAlphaArm: leftArm,
      optionBetaArm: rightArm,
    }
  })

  return {
    publicPacket: {
      schemaVersion: 1,
      itemCount: publicItems.length,
      items: publicItems,
    },
    sealedKey,
  }
}

/**
 * Evaluates two independent raters' blind choices (`'alpha' | 'beta' | 'tie'`) against `sealedKey`,
 * recording per-item votes, disagreements, agreement rate, and decoded arm win counts.
 */
export function evaluateTwoRaterBlindJudgments(sealedKey, rater1Votes = {}, rater2Votes = {}) {
  const itemCodes = Object.keys(sealedKey)
  const records = []
  let agreedCount = 0
  const winsByArm = {}

  for (const code of itemCodes) {
    const map = sealedKey[code]
    const v1 = rater1Votes[code] || 'missing'
    const v2 = rater2Votes[code] || 'missing'
    const agreed = v1 === v2 && v1 !== 'missing'
    if (agreed) agreedCount++

    const decode = v =>
      v === 'alpha' ? map.optionAlphaArm : v === 'beta' ? map.optionBetaArm : v === 'tie' ? 'tie' : 'missing'
    const arm1 = decode(v1)
    const arm2 = decode(v2)
    if (agreed && arm1 !== 'tie' && arm1 !== 'missing') {
      winsByArm[arm1] = (winsByArm[arm1] || 0) + 1
    }

    records.push({
      itemCode: code,
      originalId: map.originalId,
      rater1Choice: v1,
      rater2Choice: v2,
      rater1DecodedArm: arm1,
      rater2DecodedArm: arm2,
      agreed,
      disagreement: !agreed,
    })
  }

  return {
    totalItems: itemCodes.length,
    agreedCount,
    disagreementCount: itemCodes.length - agreedCount,
    agreementRate: itemCodes.length ? Number((agreedCount / itemCodes.length).toFixed(4)) : 0,
    consensusWinsByArm: winsByArm,
    disagreements: records.filter(r => r.disagreement),
    records,
  }
}

if (import.meta.main) {
  const demo = generateBlindStylePacket([
    {
      id: 'S1',
      prompt: 'کاربر در /Users/alice پرسید چرا پرینتر کار نمی‌کنه؟',
      armLeft: 'A',
      replyLeft: 'فقط نو می‌خواهی یا کارکرده؟ (Arm A · 11111111-1111-4111-8111-111111111111)',
      armRight: 'C',
      replyRight: 'اتصال کابل یا شبکهٔ وای‌فای مشترک چاپگر و صف چاپ سیستم را بررسی کن.',
    },
    {
      id: 'S2',
      prompt: 'امروز خیلی خسته‌ام و دودلم، فعلاً کاری نکن',
      armLeft: 'A',
      replyLeft: 'سؤال خیلی خوبیه! حتماً! کدام پروژه را شروع کنم؟',
      armRight: 'C',
      replyRight: 'حق داری، تصمیم گرفتن وقتی خسته‌ای سخته. فعلاً هیچ کاری شروع نمی‌کنم؛ هر وقت خواستی با هم سبک‌سنگینش می‌کنیم.',
    },
  ])
  console.log(JSON.stringify(demo.publicPacket, null, 2))
}
