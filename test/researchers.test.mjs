import test from 'node:test'
import assert from 'node:assert/strict'
import {searchResearchers,researcherQuery} from '../api/researchers.mjs'

const year=new Date().getUTCFullYear()-1
const author=(id,position='first',corresponding=false)=>({
  author:{id:'https://openalex.org/A'+id,display_name:'Author '+id},
  author_position:position,is_corresponding:corresponding,
  institutions:[{display_name:'Institute '+id}],raw_affiliation_string:'hidden@example.org'
})
const work=(changes={})=>({
  title:'Robotics for surgery',publication_year:year,publication_date:year+'-03-01',
  doi:'https://doi.org/10.1234/abc.1',type:'article',is_retracted:false,
  authorships:[author(1,'first',true),author(2,'last')],...changes
})
const response=results=>Response.json({results})

test('public subject only, bounded OpenAlex query, corresponding author preference and explicit last-author fallback',async()=>{
  const result=await searchResearchers('  surgical robotics ',async(url,opts)=>{
    const u=new URL(url)
    assert.equal(u.origin+u.pathname,'https://api.openalex.org/works')
    assert.equal(u.searchParams.get('search'),'surgical robotics')
    assert.match(u.searchParams.get('filter'),/type:article,is_retracted:false,has_doi:true,from_publication_date:\d{4}-\d\d-\d\d,to_publication_date:/)
    assert.ok(opts.signal instanceof AbortSignal)
    assert.equal(opts.redirect,'error')
    assert.equal(opts.credentials,'omit')
    return response([work(),work(),work({doi:'10.1234/xyz',authorships:[author(3),author(4,'last')]}),work({authorships:[author(5)]})])
  })
  assert.equal(result.source,'OpenAlex')
  assert.equal(result.results.length,2)
  assert.deepEqual(result.results[0],{name:'Author 1',authorUrl:'https://openalex.org/A1',institution:'Institute 1',
    authorship:'corresponding',paper:{title:'Robotics for surgery',year,doi:'10.1234/abc.1',url:'https://doi.org/10.1234/abc.1'}})
  assert.equal(result.results[1].authorship,'last')
  assert.equal(result.results[1].name,'Author 4')
  assert.doesNotMatch(JSON.stringify(result),/@|email|professor/i)
})

test('invalid input never reaches a provider',async()=>{
  let requests=0
  for(const query of [null,{},' ','a'.repeat(151),'email@example.org','https://example.org','private\nrecord','+1 123 456 7890','user\u202eabc']){
    await assert.rejects(searchResearchers(query,async()=>requests++),{status:400})
  }
  assert.equal(requests,0)
  assert.ok(researcherQuery.safeParse({query:'یادگیری ماشین'}).success)
  assert.ok(!researcherQuery.safeParse({query:'robotics',resume:'private'}).success)
})

test('ignore malformed, stale, future, retracted and unlinked records and limit results',async()=>{
  const rows=[null,work({publication_date:'2024-02-31'}),work({is_retracted:true}),work({type:'book'}),
    work({publication_date:null,publication_year:year-8}),work({publication_date:null,publication_year:year+2}),
    work({doi:'https://doi.org/10.1234/../x'}),work({doi:'https://example.org/10.1234/x'}),work({title:'<script>bad</script>'}),
    work({authorships:[author('1?query')] }),work({authorships:[{...author(1,'last'),author:{id:'https://openalex.org/A1',display_name:'mail@example.org'}}]}),
    work({authorships:'invalid'})]
  assert.deepEqual((await searchResearchers('robotics',async()=>response(rows))).results,[])
  const good=Array.from({length:10},(_,i)=>work({doi:'10.1234/'+i,authorships:[author(i+1,'last')]}))
  assert.equal((await searchResearchers('robotics',async()=>response(good))).results.length,6)
})

test('network failures, invalid responses and oversized bodies are unavailable, never empty search results',async()=>{
  for(const fetcher of [
    async()=>{throw new DOMException('timeout','TimeoutError')},
    async()=>new Response('busy',{status:429}),async()=>new Response('{}'),
    async()=>Response.json({results:{}}),async()=>new Response('{',{headers:{'content-type':'application/json'}}),
    async()=>Response.json({results:[]},{headers:{'content-length':'9000000'}}),
    async()=>Response.json({results:[],junk:'x'.repeat(900000)})
  ])await assert.rejects(searchResearchers('robotics',fetcher),{status:503})
})
