import test from 'node:test'
import assert from 'node:assert/strict'
import {codeSpec} from '../api/world-code.mjs'
import {calibrationCases, publicCall} from '../api/world-verify.mjs'
import {cases} from './learned-bank.mjs'

// Independently worked examples for both runs and the targeted boundary probes.
// The inputs and these answers stay out of the model's public test file.
const answers = {
  'cod-reconciliation': [
    {rows:[[18,100],[2,40],[7,15],[77,-5]],short:155,extra:5},
    {rows:[[11,-130],[23,130]],short:130,extra:130},
    {rows:[],short:0,extra:0},
    {rows:[[3,2]],short:2,extra:0},
    {rows:[[7,30],[16,30]],short:60,extra:0},
    {rows:[[3,-90],[6,90]],short:90,extra:90},
    {rows:[],short:0,extra:0}
  ],
  'cold-chain': [
    {picks:[[],[[9,4],[20,2]],[[4,2],[31,5]],[[31,2],[32,2]],[]],left:[[20,1],[32,1]],waste:5},
    {picks:[[[7,3],[15,1]],[[14,7],[24,1]],[],[[3,6],[15,1]],[],[[24,1]]],left:[[15,2],[24,1]],waste:1},
    {picks:[],left:[],waste:0},
    {picks:[[]],left:[],waste:0},
    {picks:[],left:[[9,1],[25,3]],waste:7},
    {picks:[[]],left:[],waste:12},
    {picks:[[],[[1,1],[2,1],[9,1]]],left:[],waste:0}
  ],
  'clinic-slots': [
    [[480,[12]],[525,[7]],[540,[3,7]],[555,[3]],[570,[12]]],
    [[780,[2]],[820,[4]],[840,[21]],[860,[21]],[880,[4,13,21]]],
    [],
    [],
    [[1410,[6]]],
    [],
    [[8,[3]]]
  ]
}

test('learned bank reproduces all three datasets from fixed seeds', async () => {
  const {cases:again} = await import('./learned-bank.mjs?repeat')
  assert.deepEqual(cases.map(item => item.id), Object.keys(answers))
  assert.equal(JSON.stringify(again), JSON.stringify(cases))
})

for (const {id,goal,first,second,expected,hidden} of cases) {
  test(id + ' changes only input.json and passes literal and holdout checks', () => {
    const starter = 'export function report(input) { return null }\n'
    assert.deepEqual(second, {...first,files:{...first.files,'input.json':second.files['input.json']}})
    const inputs = [first,second].map(workflow => {
      assert.equal(workflow.kind, 'code')
      assert.deepEqual(Object.keys(workflow).sort(), ['files','kind'])
      const spec = codeSpec({files:workflow.files})
      assert.deepEqual(Object.keys(spec.files), ['input.json','report.mjs','report.test.mjs'])
      assert.equal(spec.files['report.mjs'], starter)
      return JSON.parse(spec.files['input.json'])
    })
    const spec = codeSpec({files:first.files})
    const examples = calibrationCases(spec, publicCall(spec, goal))
    assert.equal(examples.length, 3)
    for (const example of examples) assert.deepEqual(expected(...example.args), example.expected)
    assert.equal(hidden.length, 80)
    const all = [...inputs,...hidden,...examples.map(row => row.args[0])]
    const before = structuredClone(all)
    assert.equal(new Set(all.map(x => JSON.stringify(x))).size, all.length)
    const results = all.map(expected)
    assert.deepEqual(results.slice(0,answers[id].length), answers[id])
    assert.notDeepEqual(results[0], results[1])
    assert.deepEqual(all, before)
    assert.deepEqual(results, JSON.parse(JSON.stringify(results)))
    assert.deepEqual(results, structuredClone(before).map(expected))
    for (const [i,input] of all.entries()) {
      assert.deepEqual(Object.keys(input).sort(), Object.keys(inputs[0]).sort())
      assert.ok(JSON.stringify(input).length < 3000 && JSON.stringify(results[i]).length < 3000)
    }
  })
}
