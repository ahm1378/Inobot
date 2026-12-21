import {test} from 'node:test'
import assert from 'node:assert/strict'
import {csvRequest,csvReport} from '../api/csv-report.mjs'

const spec={name:'فروش.csv',column:'مبلغ'}
const grouped={...spec,group:'شهر'}
const report=(text,request=spec)=>csvReport(Buffer.from(text),request)
const badRequest={status:400,public:true}
const invalid={status:422,public:true}

test('recognizes explicit CSV totals and preserves quoted file and column names',()=>{
  assert.deepEqual(csvRequest('جمع ستون «مبلغ» از فایل «فروش.csv» به تفکیک «شهر»'),grouped)
  assert.deepEqual(csvRequest('جمع ستون مبلغ از فایل فروش.csv'),spec)
  assert.deepEqual(csvRequest('لطفاً مجموع ستون «مبلغ نهایی» در فایل «فروش  آبان.csv» بر اساس ستون «نام شهر» را حساب کن.'),
    {name:'فروش  آبان.csv',column:'مبلغ نهایی',group:'نام شهر'})
  assert.deepEqual(csvRequest('در فایل فروش.csv، جمع ستون مبلغ رو به تفکیک شهر محاسبه کن.'),grouped)
  assert.deepEqual(csvRequest('Please sum the "Unit Price" column from file “June sales.CSV” grouped by City.'),
    {name:'June sales.CSV',column:'Unit Price',group:'City'})
  assert.deepEqual(csvRequest('Sum column amount from sales.csv'),{name:'sales.csv',column:'amount'})
})

test('normal chat and unrelated file creation stay outside the private file skill',()=>{
  for(const text of ['سلام','فایل فروش.csv رو بساز','جمع ستون در اکسل چطوریه؟',
    'چطور از فایل فروش.csv جمع ستون مبلغ رو حساب کنم؟','سه کالای ارزان را با قیمت و جمع کل در فایل prices.csv ذخیره کن.',
    'How do I sum a column in data.csv?',null])assert.equal(csvRequest(text),undefined)
})

test('rejects unsafe names, missing arguments and unsupported filters without narrowing the task',()=>{
  for(const name of ['../foo.csv','foo/abc.csv','.hidden.csv','a\\b.csv','https://example.test/a.csv',
    'bad%2Fname.csv','a..b.csv','a.csv.exe','foo\u202ex.csv','آ'.repeat(130)+'.csv']){
    assert.throws(()=>csvRequest('جمع ستون مبلغ از فایل «'+name+'»'),badRequest)
    assert.throws(()=>report('مبلغ\n1',{name,column:'مبلغ'}),badRequest)
  }
  for(const input of ['جمع ستون مبلغ از فایل فروش آبان.csv','جمع ستون «مبلغ از فایل فروش.csv',
    'جمع ستون مبلغ از فایل فروش.csv به تفکیک','جمع ستون از فایل فروش.csv',
    'جمع ستون مبلغ از فایل فروش.csv فقط برای تهران','جمع ستون مبلغ از فایل فروش.csv و ارسال به مدیر',
    'جمع ستون مبلغ از فایل فروش.csv به تفکیک مبلغ','Sum column x in file.csv by password'])
    assert.throws(()=>csvRequest(input),badRequest,input)
})

test('BOM, escaped quotes, CRLF and embedded line breaks produce only stable group aggregates',()=>{
  const text='\ufeff"شهر",مبلغ,یادداشت\r\n"تهران, شرق",۱۲٫۲۵,"الف\r\nب"\r\n'+
    '"شهر ""جدید""",۱٬۲۳۴٫۵۰,محرمانه\r\n"تهران, شرق",-٢.٢٥,"آزمایش"'
  assert.deepEqual(report(text,grouped),{
    rows:3,groups:2,total:'1244.5',
    text:'"نوع","شهر","تعداد ردیف","جمع مبلغ"\r\n"گروه","تهران, شرق",2,10\r\n'+
      '"گروه","شهر ""جدید""",1,1234.5\r\n"جمع کل","",3,1244.5\r\n'
  })
  assert.equal(report('قيمت واحد,یادداشت\r1.2,الف\r2.3,ب\r',{...spec,column:'قیمت واحد'}).total,'3.5')
})

test('sums remain exact across sign changes, long integers and heterogeneous decimal scales',()=>{
  const data='مبلغ,مخفی\n9007199254740993.01,الف\n0.1,ب\n+۰٫۲,پ\n−0.000000000000001,ت\n'
  assert.deepEqual(report(data),{rows:4,total:'9007199254740993.309999999999999',groups:0,
    text:'"نوع","تعداد ردیف","جمع مبلغ"\r\n"جمع کل",4,9007199254740993.309999999999999\r\n'})
  assert.equal(report('مبلغ\n-۰٫۳\n0.1\n0.2\n').total,'0')
  assert.equal(report('مبلغ\n   -0.990 \n0.1').total,'-0.89')
})

test('rejects broken CSV, duplicate or absent headings, missing groups and invalid UTF-8',()=>{
  for(const input of ['', 'مبلغ\n','مبلغ,\n1,x','مبلغ, مبلغ\n1,2','مبلغ,A,a\n1,x,y','مبلغ,كي,کی\n3,4,5',
    'شهر\nقم','مبلغ;شهر\n1;قم','مبلغ\n1\n\n2','مبلغ,شهر\n1','مبلغ\n1,2',
    'مبلغ,شهر\n1,"قم','مبلغ,شهر\n1,قم"','مبلغ,شهر\n1,"قم"الف','مبلغ\n1\0']){
    assert.throws(()=>report(input),invalid,input)
  }
  assert.throws(()=>report('مبلغ\n1',grouped),invalid)
  assert.throws(()=>report('مبلغ,شهر\n1, ',grouped),invalid)
  assert.throws(()=>csvReport(Buffer.from([0xc3,0x28]),spec),invalid)
})

test('malformed or ambiguous numbers abort the entire file without repeating raw cells',()=>{
  for(const amount of ['',' ','NaN','Infinity','1e3','"1,234"','"0,25"','۱۲٬۳۴','1.2.3','1٫2.3','10%','1 تومان',
    '=1+2','42-','x'.repeat(150),'خصوصی']){
    assert.throws(()=>report('مبلغ,یادداشت\n3,مثال\n'+amount+',خصوصی\n1,مثال'),error=>
      error.public&&error.status===422&&error.message.includes('ردیف ۳')&&!error.message.includes('خصوصی'),amount)
  }
})

test('group labels and headings are quoted, formula guarded and never copied into other fields',()=>{
  const input='مبلغ,=شهر,اطلاعات\n1,=1+1,خصوصی\n2,"  +2",خصوصی\n3,-2,خصوصی\n4,@x,خصوصی\n5,＝9,خصوصی\n6,\t=2,خصوصی'
  const result=report(input,{...spec,group:'=شهر'})
  for(const text of ['=شهر','=1+1','  +2','-2','@x','＝9','\t=2'])assert.ok(result.text.includes(`"'${text}"`))
  assert.doesNotMatch(result.text,/خصوصی/)
  assert.equal(result.groups,6)
  assert.equal(result.total,'21')
  assert.throws(()=>report('مبلغ,شهر\n1,token=private',grouped),invalid)
})

test('checks the byte boundary and refuses oversized group output instead of truncating',()=>{
  const raw=Buffer.from('مبلغ,یادداشت\n1,')
  const exact=Buffer.concat([raw,Buffer.alloc(2*1024*1024-raw.length,97)])
  assert.equal(csvReport(exact,spec).total,'1')
  assert.throws(()=>csvReport(Buffer.concat([exact,Buffer.from('a')]),spec),{status:413})
  const many='مبلغ,شهر\n'+Array.from({length:1400},(_,i)=>'1,شهر'+i).join('\n')
  assert.throws(()=>report(many,grouped),invalid)
  assert.equal(report(many).rows,1400)
  assert.throws(()=>report('مبلغ,شهر\n1,'+'ش'.repeat(15999),grouped),invalid)
})
