import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {fail} from './store.mjs'
import {computerURL} from './computer-url.mjs'
import {isSecret} from './tools.mjs'

const safe=value=>value.isWellFormed()&&!isSecret(value)&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(value)
const schema=z.strictObject({
  to:z.union([z.literal(''),z.email().max(254)]).default(''),
  subject:z.string().trim().min(1).max(300).refine(s=>safe(s)&&!/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s)),
  body:z.string().trim().min(1).max(8000).refine(safe),
  sourceUrl:z.string().trim().max(2048).refine(safe).optional()
})
const unavailable=()=>fail(409,'این نامه برای ارسال در دسترس نیست. وضعیتش رو در گفت‌وگو بررسی کن.')
const addresses=text=>String(text||'').match(/[\w.+%'\-]+@[\w.\-]+\.[a-z]{2,}/ig)||[]
const publicUrl=raw=>{try{return computerURL(raw)}catch{return ''}}
const pageTools=new Set(['read_page','read_pages','browser_open','browser_follow','browser_read'])

// Only accept contacts in the user's own message or the text of an actual
// fetched page. A generated search URL, an arbitrary link or a résumé is not
// evidence of a professor's address. Nothing here initiates a web request.
function recipient(state,{to,sourceUrl}){
  if(to&&addresses(state.input).includes(to))return {to,recipientSource:'user'}
  const expected=sourceUrl&&publicUrl(sourceUrl)
  if(to&&(!sourceUrl||expected)&&!/^(?:no-?reply|support|privacy|webmaster|info)@/i.test(to)){
    for(const {tool,value} of state.observations||[]){
      if(!pageTools.has(tool)||!value||value.error)continue
      const pages=tool==='read_pages'?value.results:[value]
      for(const row of pages||[]){
        if(!row||row.status&&row.status!=='ok')continue
        const url=publicUrl(row.url)
        if(!url||expected&&url!==expected)continue
        const text=row.text||row.snippets?.map(s=>s.quote).join('\n')
        if(!addresses(text).includes(to)||/do not (?:email|contact)|no applications by e-?mail/i.test(text))continue
        return {to,sourceUrl:url,recipientSource:'page'}
      }
    }
  }
  return {to:'',recipientSource:'missing'}
}

export function createOutreach(store){
  const {db,run,get,all,seal,open}=store
  db.exec(`
    CREATE TABLE IF NOT EXISTS outreach (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      turn TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending','sent','uncertain')),
      content BLOB NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS outreach_owner ON outreach(uid,turn);
    CREATE INDEX IF NOT EXISTS outreach_turn ON outreach(turn);
  `)
  const key=(uid,turn,id)=>'outreach/'+uid+'/'+turn+'/'+id
  const decode=(uid,row)=>open(key(uid,row.turn,row.id),row.content)
  function prepare(uid,state,input){
    const args=schema.parse(input)
    const turn=state.id
    if(uid!==state.uid||!turn||!get("SELECT 1 FROM turns WHERE uid=? AND id=? AND status='running'",uid,turn))
      return {ok:false,error:'No active turn'}
    if(/\b(?:attached|enclosed|attaching|enclosing|please find (?:my|the) (?:cv|resume) (?:here|below))\b|(?:به |در )?پیوست (?:شده|کرد|می|است|تقدیم)|ضمیمه (?:کرد|شده)/iu.test(args.body))
      return {ok:false,error:'No file is attached. Rewrite the letter without attachment claims. Offer to share a CV on request instead.'}
    const draft={subject:args.subject,body:args.body,...recipient(state,args)}
    const rows=all('SELECT * FROM outreach WHERE uid=? AND turn=?',uid,turn)
    const previous=rows.find(row=>{
      const prior=decode(uid,row)
      return draft.to?draft.to===prior.to:!prior.to&&prior.subject===draft.subject&&prior.body===draft.body
    })
    if(!previous&&rows.length>=8)return {ok:false,error:'Maximum eight drafts per turn'}
    const id=previous?.id||randomUUID()
    const content=seal(key(uid,turn,id),draft)
    if(previous)run("UPDATE outreach SET content=? WHERE uid=? AND id=? AND status='draft'",content,uid,id)
    else run('INSERT INTO outreach (id,uid,turn,content) VALUES (?,?,?,?)',id,uid,turn,content)
    return {ok:true,localOnly:true,sent:false,needsRecipient:!draft.to}
  }
  function providerDraftAllowed(state){
    // Retain intentional Gmail draft workflows. Never switch an outreach
    // request to a remote write just because Google happens to be connected.
    if(!/پیش[ ‌-]?نویس|درفت|draft/i.test(state.input)||/اپلای|استاد|ریز.?نمر|رزومه|ت[اأ]یید|بازبینی|پوزیشن|لینکدین|professor|outreach|transcript|linkedin|approv|review|confirm/i.test(state.input))return false
    return !state.id||!get('SELECT 1 FROM outreach WHERE uid=? AND turn=?',state.uid,state.id)
  }
  function attach(uid,turns){
    if(!turns.length)return turns
    const drafts=new Map()
    const rows=all(`SELECT o.* FROM outreach o JOIN turns t ON t.id=o.turn AND t.uid=o.uid
      WHERE o.uid=? AND t.status='done' AND o.turn IN (${turns.map(()=>'?').join(',')}) ORDER BY o.rowid`,uid,...turns.map(t=>t.id))
    for(const row of rows){
      if(!drafts.has(row.turn))drafts.set(row.turn,[])
      drafts.get(row.turn).push({id:row.id,status:row.status,...decode(uid,row)})
    }
    return turns.map(t=>drafts.has(t.id)?{...t,outreach:drafts.get(t.id)}:t)
  }

  // Gmail freezes the exact envelope and MIME, binds it to the account and
  // issues one short-lived ticket. The model never receives this ticket.
  const pending=new Map()
  function review(channels,uid,request,pdf){
    if(request?.draftId===undefined){
      const preview=channels.gmailReview(uid,request,pdf)
      pending.delete(uid)
      return preview
    }
    const {draftId,...fields}=request
    if(!z.uuid().safeParse(draftId).success)unavailable()
    const row=get(`SELECT o.* FROM outreach o JOIN turns t ON t.id=o.turn AND t.uid=o.uid
      WHERE o.uid=? AND o.id=? AND o.status='draft' AND t.status='done'`,uid,draftId)
    if(!row)unavailable()
    const original=decode(uid,row)
    const preview=channels.gmailReview(uid,fields,pdf)
    const revised=original.to===fields.to?{...original,...fields}:{...fields,recipientSource:'edited'}
    if(preview.attachment)revised.attachment=preview.attachment
    pending.set(uid,{id:draftId,ticket:preview.ticket,expires:preview.expires,content:seal(key(uid,row.turn,row.id),revised)})
    return preview
  }
  async function send(channels,uid,{ticket}){
    const draft=pending.get(uid)
    if(!draft)return channels.gmailSend(uid,{ticket})
    if(draft.ticket!==ticket||draft.closed)unavailable()
    // Keep a tombstone until the next successful preview. If a chat was
    // cleared, the Gmail ticket may still be live even though its card is gone.
    pending.set(uid,{ticket,closed:true})
    if(draft.expires<=Date.now())unavailable()
    // Claim before the first network call. An interrupted or uncertain send
    // must not silently make this card eligible for another submission.
    const claimed=run("UPDATE outreach SET status='pending',content=? WHERE uid=? AND id=? AND status='draft'",draft.content,uid,draft.id)
    if(!claimed.changes)unavailable()
    try{
      const response=await channels.gmailSend(uid,{ticket})
      run("UPDATE outreach SET status='sent' WHERE uid=? AND id=?",uid,draft.id)
      return response
    }catch(error){
      const knownUnsent=[400,409].includes(error.status)
      run('UPDATE outreach SET status=? WHERE uid=? AND id=?',knownUnsent?'draft':'uncertain',uid,draft.id)
      throw error
    }
  }
  return {schema,prepare,providerDraftAllowed,attach,review,send}
}
