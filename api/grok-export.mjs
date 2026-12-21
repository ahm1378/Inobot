// Shared by the local file preview and the server's selected-item validator.
// No markup rendering, file lookup, URL resolution or execution.
import { normalize } from '../memory/language.mjs'

export const maxFile = 512 * 1024
export const maxSelection = 64
export const maxRequest = 90 * 1024
export const labels = {
  bot: 'دستیار شخصی جدید',
  memory: 'یادداشت کاری',
  fact: 'یادداشت کاربر',
  skill: 'مهارت شخصی',
  routine: 'پیش‌نویس برنامه در مهارت‌ها',
}
const invalid = () => { throw Error('یک فایل JSON با قالب grok-bot-export نسخهٔ ۱ انتخاب کن.') }
const oversized = () => { throw Error('هر فایل حداکثر ۵۱۲ کیلوبایت، ۳۲ دستیار و ۲۰۰ مورد جا داره.') }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const bytes = text => new TextEncoder().encode(text).length
const clean = value => typeof value === 'string' ? value.trim() : ''

// Keep credential-shaped values out of the preview and the request. The
// server independently checks every selected value before starting a write.
const token = /-----BEGIN [^-\r\n]{0,40}PRIVATE KEY-----|\b(?:sk-|xox[baprs]-|github_pat_|gh[pousr]_|AIza|AKIA|ASIA|xai-)[\w-]{10,}|\b\d{7,12}:[\w-]{30,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:bearer|basic)\s+[\w./+-]{6,}|(?:\d[ -]?){13,19}\b|data:[^\s,]{0,120};base64,|https?:\/\/[^\s/?#]+@|hooks\.slack\.com\/services\/|\/api\/webhooks\//iu
const credential = /(?:password|passwd|passcode|secret|token|session(?:id)?|api[ _-]?key|access[ _-]?key|auth(?:orization)?|cookie|otp|jwt|رمز(?: عبور)?|کد ورود|توکن|کلید دسترسی)["'\s]*(?:[:=]|\bis\b)\s*\S/iu
function validText(value, max) {
  if (typeof value !== 'string' || value.length > max || !value.isWellFormed() || value !== value.trim() ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200b\ufeff]/u.test(value)) return false
  let decoded = value
  for (let i=0; i<3 && /%[\da-f]{2}/i.test(decoded); i++) {
    try { decoded = decodeURIComponent(decoded) } catch { return false }
  }
  const normalized = normalize(decoded)
  return /[^\s\p{Cf}]/u.test(normalized) && !token.test(normalized) && !credential.test(normalized) &&
    !/%[\da-f]{2}/iu.test(normalized)
}

export function validItem({ kind, title, text }) {
  if (!Object.hasOwn(labels, kind)) return false
  if (kind === 'memory' || kind === 'fact') return title === undefined && validText(text, 2000)
  return validText(title, kind === 'bot' ? 40 : 80) && !/[\r\n\t\u2028\u2029]/u.test(title) &&
    validText(text, kind === 'bot' ? 2000 : 16000)
}

export function selectionFits(items) {
  return items.length <= maxSelection && bytes(JSON.stringify({confirmed:true, items})) <= maxRequest
}

function checkTree(root) {
  let nodes = 0
  function visit(value, depth) {
    if (++nodes > 10000 || depth > 12) oversized()
    if (value === null || typeof value !== 'object') return
    for (const key of Object.keys(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) invalid()
      visit(value[key], depth + 1)
    }
  }
  visit(root, 0)
}

export function previewGrok(raw) {
  if (typeof raw !== 'string') invalid()
  if (raw.length > maxFile || bytes(raw) > maxFile) oversized()
  let doc
  try { doc = JSON.parse(raw) } catch { invalid() }
  if (!record(doc) || doc.format !== 'grok-bot-export' || doc.version !== 1 || !Array.isArray(doc.bots) || !doc.bots.length) invalid()
  if (doc.bots.length > 32) oversized()
  checkTree(doc)
  const items = []
  let skipped = 0
  function add(item) {
    if (items.length + skipped >= 200) oversized()
    if (validItem(item)) items.push(item)
    else skipped++
  }
  for (const bot of doc.bots) {
    if (!record(bot) || !clean(bot.name)) invalid()
    if (bot.instructions) add({kind:'bot', title:clean(bot.name), text:clean(bot.instructions)})
    for (const [field, kind] of [['memories','memory'], ['user_facts','fact'], ['skills','skill'], ['routines','routine']]) {
      if (!Object.hasOwn(bot,field)) continue
      if (!Array.isArray(bot[field])) invalid()
      for (const value of bot[field]) {
        if (kind === 'memory' || kind === 'fact') add({kind, text:clean(value)})
        else if (!record(value)) add({kind})
        else if (kind === 'skill') add({kind, title:clean(value.name), text:clean(value.instructions)})
        else add({kind, title:clean(value.name) && 'پیش‌نویس · ' + clean(value.name), text:clean(value.instruction)})
      }
    }
  }
  return { items, skipped }
}
