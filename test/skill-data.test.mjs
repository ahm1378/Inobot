import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseSkillCsv,
  parseSkillJson,
  extractSchemaSummary,
  diagnoseCompatibility,
  projectToOldSchema,
  formatSkillCsv,
} from '../api/skill-data.mjs'

test('parseSkillCsv handles Persian digits, quoted newlines, leading zeros, nulls and rejects bad CSV', () => {
  const csv = '\uFEFFشهر,مبلغ,کد_پیگیری,تخفیف,تایید,توضیح\r\n' +
    'تهران,۱۲۵۰۰,09123456789,۱۰۰٫۵,true,"تحویل در\nنوبت صبح"\r\n' +
    'شیراز,-300,0042,,false,"با ""تخفیف"" ویژه"\r\n'
  const parsed = parseSkillCsv(csv)
  assert.deepEqual(parsed.columns, ['شهر', 'مبلغ', 'کد_پیگیری', 'تخفیف', 'تایید', 'توضیح'])
  assert.deepEqual(parsed.rows, [
    { شهر: 'تهران', مبلغ: 12500, کد_پیگیری: '09123456789', تخفیف: 100.5, تایید: true, توضیح: 'تحویل در\nنوبت صبح' },
    { شهر: 'شیراز', مبلغ: -300, کد_پیگیری: '0042', تخفیف: null, تایید: false, توضیح: 'با "تخفیف" ویژه' },
  ])

  // Mixed alphanumeric ID column keeps every row as string uniformly
  const mixed = parseSkillCsv('sku,qty\n101,5\nA-102,8\n')
  assert.deepEqual(mixed.rows, [{ sku: '101', qty: 5 }, { sku: 'A-102', qty: 8 }])

  for (const invalid of [
    '',
    'شهر,مبلغ\n',
    'شهر,شهر\nتهران,100\n',
    '__proto__,amount\nx,1\n',
    'password,user\n123456,ali\n',
    'رمز عبور,نام\n123456,علی\n',
    'a,b\n1,2,3\n',
    'a,b\n"unclosed,2\n',
    'key,val\napi_key= "sk-xxxxxxxxxxxxxxxxxxxxxx",1\n',
  ]) {
    assert.throws(() => parseSkillCsv(invalid), SyntaxError)
  }
})

test('extractSchemaSummary never leaks private cell strings, numbers or row counts', () => {
  const secretCsv = parseSkillCsv('شهر,مبلغ,کد\nتهران-محرمانه,987654,09129998877\nاصفهان-خصوصی,543210,09120001122\n')
  const summary = extractSchemaSummary(secretCsv)
  const serialized = JSON.stringify(summary)
  assert.doesNotMatch(serialized, /تهران|اصفهان|محرمانه|خصوصی|987654|543210|0912/)
  assert.match(serialized, /شهر/)
  assert.match(serialized, /مبلغ/)

  const jsonSecret = parseSkillJson(JSON.stringify({
    label: 'private-client-name',
    tags: ['top-secret-tag'],
    rows: [{ amount: 77777, active: true }],
  }))
  const jsonSummary = JSON.stringify(extractSchemaSummary(jsonSecret))
  assert.doesNotMatch(jsonSummary, /private-client-name|top-secret-tag|77777|true/)
  assert.match(jsonSummary, /amount/)
})

test('diagnoseCompatibility distinguishes exact, superset and incompatible schemas with Persian reasons', () => {
  const base = parseSkillCsv('شهر,مبلغ\nتهران,100\nشیراز,200\n')
  const sameShape = parseSkillCsv('شهر,مبلغ\nتبریز,500\n')
  assert.deepEqual(diagnoseCompatibility(base, sameShape), { status: 'exact', diffs: [] })

  const superset = parseSkillCsv('شهر,مبلغ,تخفیف\nتبریز,500,20\n')
  const supDiag = diagnoseCompatibility(base, superset)
  assert.equal(supDiag.status, 'superset')
  assert.ok(supDiag.diffs.some(d => d.includes('تخفیف')))
  assert.deepEqual(projectToOldSchema(base, superset), sameShape)

  const withNull = parseSkillCsv('شهر,مبلغ\nتبریز,\n')
  const nullDiag = diagnoseCompatibility(base, withNull)
  assert.equal(nullDiag.status, 'incompatible')
  assert.ok(nullDiag.diffs.some(d => d.includes('مبلغ') && d.includes('null')))

  const renamed = parseSkillCsv('شهر,مبلغ_نهایی\nتبریز,500\n')
  const renDiag = diagnoseCompatibility(base, renamed)
  assert.equal(renDiag.status, 'incompatible')
  assert.ok(renDiag.diffs.some(d => d.includes('مبلغ')))
})

test('formatSkillCsv emits BOM-prefixed CSV with formula-injection protection only for flat tables', () => {
  const csv = formatSkillCsv([
    { شهر: 'تهران', فرمول: '=SUM(A1:A5)', جمع: 450 },
    { شهر: 'شیراز,مرکز', فرمول: '@cmd', جمع: -20 },
  ])
  assert.ok(csv.startsWith('\uFEFFشهر,فرمول,جمع\r\n'))
  assert.match(csv, /"'=SUM\(A1:A5\)"/)
  assert.match(csv, /"'@cmd"/)
  assert.match(csv, /,-20\r\n/)

  assert.equal(formatSkillCsv(42), null)
  assert.equal(formatSkillCsv({ rows: [[18, 100]], short: 155, extra: 5 }), null)
})
