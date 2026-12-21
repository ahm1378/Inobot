import test from 'node:test'
import assert from 'node:assert/strict'
import {z} from 'zod'
import {calcSchema,verifiedCalculation} from '../api/claim-math.mjs'

const verify=(terms,ops,result,quote,text='Net '+result)=>verifiedCalculation(
  {terms,ops:[...ops],result},text,[{quote}]
)

test('verified numbers match canonical grounded facts across cited passages',()=>{
  const calc={terms:['۱٬۲۳۴٫۵۰','١٬٣٠٠'],ops:['-'],result:'-65.50'}
  assert.equal(verifiedCalculation(calc,'خالص −۶۵٫۵۰ تومان',[{quote:'فروش ۱٬۲۳۴٫۵۰ تومان'},{quote:'هزینه ١٬٣٠٠ تومان'}]),'-65.5')
  assert.equal(verify(['1,500','4'],'*','6000','Rate $1,500 for 4 units.','Total $6,000.00.'),'6000')
  assert.equal(verify(['9007199254740993','9007199254740992'],'-','1','9007199254740993 units vs 9007199254740992 units'),'1')
})

test('exact fractions preserve precedence and do not round',()=>{
  assert.equal(verify(['0.1','0.2'],'+','0.3','0.1 and 0.2'),'0.3')
  assert.equal(verify(['1','3','3'],'/*','1','1 and 3 and 3'),'1')
  assert.equal(verify(['4','3','6','2','1','2'],'-*/++','-2','4 3 6 2 1 2'),'-2')
  assert.equal(verify(['10','4'],'/','2.5','10 in 4 days','$2.50/day'),'2.5')
  assert.throws(()=>verify(['1','3'],'/','0.333333333','1 and 3'))
  assert.throws(()=>verify(['1','0'],'/','0','1 and 0'))
  assert.throws(()=>verify(['0.1','0.2'],'+','0.31','0.1 and 0.2'))
})

test('terms must appear verbatim, as distinct standalone unsigned quantities',()=>{
  for(const falseTerm of ['ID: 100','Order #100','ref 100','A100','100A','100:00','12:100','100%','100 percent','-100','−$100','100.0','1,100','100-01-02','01/100/02','100,00','۱۰۰','1e100','10000']){
    assert.throws(()=>verify(['100','20'],'-','80',falseTerm+' and 20'),falseTerm)
  }
  for(const date of ['2026-03-11','March 11, 2026','in 2026','2026/03/11']){
    assert.throws(()=>verify(['2026','20'],'-','2006',date+' and 20'),date)
  }
  assert.throws(()=>verify(['100','100'],'+','200','100 units'))
  assert.throws(()=>verifiedCalculation({terms:['100','20'],ops:['-'],result:'80'},'80',[{info:{title:'100'},quote:'20'}]))
})

test('a proof cannot authorize an absent, signed differently or embedded result',()=>{
  for(const claim of ['No amount','-80','80%','800','80.4','ref: 80','07:80','ID80']){
    assert.throws(()=>verify(['100','20'],'-','80','100 and 20',claim),claim)
  }
})

test('malformed arithmetic, excess precision, and oversized quantities fail closed',()=>{
  assert.equal(z.toJSONSchema(calcSchema,{target:'draft-7'}).additionalProperties,false)
  for(const term of ['01','-1','1.0000000000','1000000000000000000','0'.repeat(10000),'1e2','1.','+1']){
    assert.throws(()=>verify([term,'0'],'*','0',term+' and 0'))
  }
  const max='999999999999999999'
  assert.throws(()=>verify([max,'2'],'*',String(BigInt(max)*2n),max+' and 2'))
  assert.throws(()=>verify(['1','2'],'','3','1 and 2'))
  assert.throws(()=>verify(['1','2'],'^','1','1 and 2'))
  assert.throws(()=>verify(['1'],'','1','1'))
  assert.throws(()=>verify(Array(7).fill('1'),'++++++','7','1 1 1 1 1 1 1'))
})
