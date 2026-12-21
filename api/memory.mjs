import {z} from 'zod'
import {factSchema,isSecret} from './tools.mjs'
import {preferenceChoices} from './preferences.mjs'
import {TYPED_MEMORY_CLASSES} from '../memory/index.mjs'
import {normalize} from '../memory/language.mjs'
import {fail} from './store.mjs'

const create = factSchema.extend({
  expiresAt: z.iso.datetime().transform(value => new Date(value).toISOString()).nullable().optional()
})
const edit = create.omit({replace:true}).partial().extend({id:z.uuid(),updatedAt:z.iso.datetime()})

export function classifyMemoryRecordType(fact) {
  if (!fact) return 'fact'
  if (fact.source === 'preferences' || fact.category === 'preference') return 'preference'
  if (TYPED_MEMORY_CLASSES.includes(fact.category)) return fact.category
  if (fact.category === 'deadline') return 'commitment'
  if (fact.standing || fact.category === 'standing_rule') return 'habit'
  return 'fact'
}

export function memoryView({memory,store,preferences,experience,trust,learnedPatterns}, uid, q) {
  // Fetch the original message only when requested. A deleted conversation
  // leaves no duplicate of its text in the graph or its search index.
  if (q.has('source')) {
    const fact = memory.get(uid, z.uuid().parse(q.get('source')))
    const turn = fact?.sourceTurn || (fact?.source.startsWith('chat/') && fact.source.slice(5))
    const message = turn && store.get(`SELECT t.input,t.created,b.name AS bot FROM turns t
      LEFT JOIN bots b ON b.uid=t.uid AND b.id=t.bot WHERE t.uid=? AND t.id=?`,uid,turn)
    if (!message || isSecret(message.input)) fail(404,'پیام اصلی در دسترس نیست.')
    return {message}
  }
  const query = q.get('q')?.trim() || ''
  const needle = normalize(query)
  const memoryClassFilter = q.get('class')?.trim() || ''
  let facts = q.get('expired')==='1' ? memory.expired(uid,query,200) :
    q.get('standing')==='1' ? memory.standingRules(uid,200).filter(f => !needle || [f.subject,f.predicate,f.object].some(v => normalize(v).includes(needle))) :
    query ? memory.recall(uid,query,200) : memory.list(uid,200)
  for (const fact of facts) {
    fact.memoryClass = classifyMemoryRecordType(fact)
    if (fact.source==='preferences') fact.choices = preferenceChoices(fact.predicate)
  }
  if (memoryClassFilter && TYPED_MEMORY_CLASSES.includes(memoryClassFilter)) {
    facts = facts.filter(f => f.memoryClass === memoryClassFilter)
  }
  return {
    facts,
    preferences:preferences.status(uid),
    experience:experience.status(uid),
    learnedPatterns:learnedPatterns?learnedPatterns.listPatterns(uid):[],
    ...(trust?{trust:trust.status(uid)}:{})
  }
}

export function saveMemory({memory,preferences}, uid, body, editing = false) {
  if (isSecret(JSON.stringify(body))) fail(400,'کلید و رمز رو در حافظه ذخیره نکن.')
  if (!editing) {
    memory.remember(uid,{...create.parse(body),source:'user'})
  } else {
    const {id,...changes} = edit.parse(body)
    const previous = memory.get(uid,id)
    if (!previous) fail(404,'این مورد در حافظه پیدا نشد.')
    if (previous.updatedAt!==changes.updatedAt) fail(409,'این مورد تغییر کرده. دوباره بازش کن.')
    if (previous.source==='preferences') preferences.checkEdit(uid,previous,{...previous,...changes})
    if (!memory.edit(uid,id,changes)) fail(409,'این مورد تغییر کرده یا قبلاً در حافظه ثبت شده.')
  }
  return {ok:true}
}
