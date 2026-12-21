// For JSON files request a native object. Encoding an entire second JSON tree
// in a string made the CLI return broken quoting in longer Persian projects.
const str={type:'string'},num={type:'number'},bool={type:'boolean'}
const array=items=>({type:'array',items})
const shape=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false})
const named={key:str,label:str}
const field=shape({...named,type:{type:'string',enum:['text','number','date','checkbox','select']},required:bool,
  options:array(str),min:num,max:num,ref:str},['key','label','type','required'])
const app=shape({title:str,description:str,actions:array(shape({...named,fields:array(field)})),tables:array(shape({...named,columns:array(shape(named))}))})
const data={type:'object',additionalProperties:{type:['string','number','boolean','null']}}
const assertion=shape({table:str,where:data,count:{type:'integer'}})
const step=shape({action:str,data,error:bool,expect:array(assertion)},['action','data'])
const checks=shape({scenarios:array(shape({name:str,steps:array(step)}))})
const read=array(shape({path:str,line:{type:'integer'},search:str}))
const repoSchemas={
  plan:shape({plan:str,setup:str,baseline:str,testFile:str,testSource:str,testCommand:str,read}),
  work:shape({note:str,setup:str,read,edits:array(shape({path:str,mode:{type:'string',enum:['create','replace','append','remove']},before:str,after:str})),command:str,ready:bool}),
  audit:shape({pass:bool,reason:str,read})
}
export function studioFormat(prompt){
  const i=prompt.indexOf('\n\n')
  if(!prompt.startsWith('Hamrah Studio v1. ')||i<0)return
  const head=prompt.slice(0,i)
  const task=head.match(/^Hamrah Studio v1\. Repository (plan|work|audit)\./)
  if(task){
    const data=JSON.parse(prompt.slice(i))
    const stuck=task[1]==='work'&&(data.readOnlySteps>=2||(data.notes?.length>=2&&!data.edits?.length))
    const action=stuck?' Exploration budget reached ('+(data.readOnlySteps||2)+' consecutive read-only turns). Do NOT repeat another read-only turn or try to hold every file in memory at once. You MUST produce at least one concrete production code edit in this response using the files already visible in source (wire 1-3 files incrementally per turn and request any remaining file sections in read for the next turn). Pre-existing test files and the locked regression file are read-only, whereas creating a NEW test file (e.g. tests/test_<feature>.py) for repository suite discovery IS allowed and encouraged. Provide docs and types as requested.':''
    const corrective=task[1]==='work'&&data.priorReview?
      ' Address the prior review now. If the reviewer requested integration or unit tests, create ONE NEW appropriately named test file alongside the existing test files for discovery by the repository suite. Use the same language, framework and conventions. Never modify a pre-existing test file. Do not duplicate the whole locked suite; cover meaningful additional edge cases. Keep tests focused and concise. Make any required production fixes. If existing code meets requirements leave it intact. Signal ready=true with command empty to re-run all tests once these edits are made.':''
    const finish=!corrective&&task[1]==='work'&&data.edits?.length&&(data.notes?.length>=5||data.remainingCalls<=3)?
      ' Prioritize finishing all pending required changes now. The harness will run the acceptance test and existing tests for you when ready=true. Do not spend another turn checking optional tools, formatting, or conventions. Never modify pre-existing test files (creating a new test module is allowed). Set ready=true and command="" as soon as implementation, new unit test module, and requested docs/types are complete, even if you have no further edits. Do NOT supply any more diagnostics; run the real checks by signaling ready. Reserve a call for audit.':''
    const schema=structuredClone(repoSchemas[task[1]])
    if(stuck)schema.properties.edits.minItems=1
    return {schema,prompt:head+' Be concise. Plan and note <=600 characters. Keep tests focused and avoid redundant cases.'+action+finish+corrective+prompt.slice(i),native:true}
  }
  const name=head.includes('Return only file app.json')?'app.json':head.includes('Return only file checks.json')?'checks.json':null
  if(!name)return
  return {name,schema:name==='app.json'?app:checks,prompt:head.replace(/Respond as JSON .*? Treat all/,'Respond with the native JSON object only, without wrapping it in edits or a string. Treat all')+prompt.slice(i)}
}
export function normalizeStudio(text,format){
  if(!format||format.native)return text
  return JSON.stringify({edits:[{name:format.name,text}]})
}
