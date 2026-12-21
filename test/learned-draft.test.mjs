import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSchemaSummary, parseSkillCsv } from '../api/skill-data.mjs'
import { prepareExampleDraft, parseExampleDraft } from '../api/learned-draft.mjs'

test('prepareExampleDraft accepts only sanitized schema trees and parseExampleDraft enforces schema match', () => {
  const csv = parseSkillCsv('شهر,مبلغ\nتهران,500\nشیراز,300\n')
  const schema = extractSchemaSummary(csv)
  const req = prepareExampleDraft({
    bot: 'assistant',
    goal: 'جمع مبلغ هر شهر را به صورت آرایه‌ای از اشیاء {شهر, مجموع} برگردان',
    schema,
    inputFormat: 'csv',
  })
  assert.equal(req.messages.length, 2)
  assert.doesNotMatch(JSON.stringify(req.messages), /تهران|شیراز|500|300/)

  // Reject tampered schema containing unexpected properties
  assert.throws(
    () => prepareExampleDraft({
      bot: 'assistant',
      goal: 'جمع مبلغ را حساب کن',
      schema: { ...schema, leakedRows: csv.rows },
    }),
    { status: 400 }
  )

  // Valid LLM reply matching exact CSV schema passes; mismatched schema item is filtered out
  const llmReply = {
    content: JSON.stringify({
      examples: [
        {
          note: 'دو ردیف از یک شهر',
          input: { columns: ['شهر', 'مبلغ'], rows: [{ شهر: 'الف', مبلغ: 10 }, { شهر: 'الف', مبلغ: 20 }] },
          expected: [{ شهر: 'الف', مجموع: 30 }],
        },
        {
          note: 'ساختار اشتباه با نام انگلیسی',
          input: { city: 'Tehran', amount: 10 },
          expected: [{ city: 'Tehran', total: 10 }],
        },
        {
          note: 'دو شهر متفاوت',
          input: { columns: ['شهر', 'مبلغ'], rows: [{ شهر: 'الف', مبلغ: 15 }, { شهر: 'ب', مبلغ: 25 }] },
          expected: [{ شهر: 'الف', مجموع: 15 }, { شهر: 'ب', مجموع: 25 }],
        },
      ],
    }),
  }
  const parsed = parseExampleDraft(llmReply, schema)
  assert.equal(parsed.examples.length, 2)
  assert.equal(parsed.pairs.length, 2)
  assert.equal(parsed.examples[0].note, 'دو ردیف از یک شهر')

  // Fails closed with 422 if fewer than 2 schema-matching examples survive
  assert.throws(
    () => parseExampleDraft({
      content: JSON.stringify({
        examples: [
          { note: 'غلط ۱', input: { wrong: 1 }, expected: 1 },
          { note: 'غلط ۲', input: { wrong: 2 }, expected: 2 },
        ],
      }),
    }, schema),
    { status: 422 }
  )
})
