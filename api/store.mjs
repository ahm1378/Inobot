import {DatabaseSync} from 'node:sqlite'
import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv, scrypt, timingSafeEqual} from 'node:crypto'

export function fail(status, message) {
  throw Object.assign(new Error(message), {status, public:true})
}

export const token = () => randomBytes(32).toString('base64url')
const digest = value => createHash('sha256').update(value).digest('hex')
const derive = promisify(scrypt)
const passwordHash = (value,salt) => derive(value,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024})

export function openStore(dir=process.env.DATA_DIR || '.data', env=process.env) {
  mkdirSync(dir, {recursive:true, mode:0o700})
  const keyFile=join(dir,'master.key')
  const file=join(dir,'hamrah.sqlite')
  if(!env.MASTER_SECRET && !existsSync(keyFile)) {
    if(existsSync(file)) throw Error('Restore master.key before opening existing storage.')
    writeFileSync(keyFile,token(),{mode:0o600,flag:'wx'})
  }
  const secret=env.MASTER_SECRET || readFileSync(keyFile,'utf8').trim()
  if(secret.length < 32) throw Error('Use a random MASTER_SECRET with at least 32 characters.')
  const key=createHash('sha256').update('hamrah/v1/'+secret).digest()
  const capacity=Number(env.MAX_USERS||3)
  if(!Number.isInteger(capacity) || capacity<1) throw Error('Invalid MAX_USERS')
  const db=new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, name TEXT UNIQUE, salt TEXT, hash BLOB);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, uid TEXT REFERENCES accounts(id), expires INTEGER);
    CREATE TABLE IF NOT EXISTS reserved_seats (
      role TEXT PRIMARY KEY CHECK(role IN ('owner','admin','member')), code TEXT UNIQUE, expires INTEGER NOT NULL,
      uid TEXT UNIQUE REFERENCES accounts(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, expires INTEGER);
    CREATE TABLE IF NOT EXISTS vault (uid TEXT, kind TEXT, data BLOB, PRIMARY KEY(uid,kind));
    CREATE TABLE IF NOT EXISTS bots (uid TEXT, id TEXT, name TEXT, role TEXT, instructions TEXT, PRIMARY KEY(uid,id));
    CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, uid TEXT, bot TEXT, input TEXT, output TEXT DEFAULT '',
       created INTEGER, status TEXT, stage TEXT DEFAULT '', events TEXT DEFAULT '[]', state BLOB, approval TEXT, until INTEGER);
    CREATE INDEX IF NOT EXISTS turns_by_user ON turns(uid, bot, created);
    CREATE UNIQUE INDEX IF NOT EXISTS one_live ON turns(uid,bot) WHERE status IN ('running','waiting','remote');
    CREATE TABLE IF NOT EXISTS quota (uid TEXT, day TEXT, calls INTEGER, PRIMARY KEY(uid,day));
  `)
  const run=(sql,...args)=>db.prepare(sql).run(...args)
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const all=(sql,...args)=>db.prepare(sql).all(...args)
  if(!all('PRAGMA table_info(turns)').some(col=>col.name==='brief'))
    db.exec('ALTER TABLE turns ADD COLUMN brief INTEGER NOT NULL DEFAULT 0')
  if(!all('PRAGMA table_info(turns)').some(col=>col.name==='screen'))
    db.exec("ALTER TABLE turns ADD COLUMN screen TEXT CHECK(screen='computer')")
  if(!all('PRAGMA table_info(turns)').some(col=>col.name==='thread'))
    db.exec("ALTER TABLE turns ADD COLUMN thread TEXT NOT NULL DEFAULT ''")
  if(!all('PRAGMA table_info(turns)').some(col=>col.name==='steering'))
    db.exec('ALTER TABLE turns ADD COLUMN steering BLOB')
  db.exec('CREATE INDEX IF NOT EXISTS turns_per_chat ON turns(uid,bot,thread,created)')
  function seal(tag,value){
    const nonce=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',key,nonce)
    cipher.setAAD(Buffer.from(tag))
    const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()])
    return Buffer.concat([nonce,cipher.getAuthTag(),data])
  }
  function open(tag,blob){
    const cipher=createDecipheriv('aes-256-gcm',key,blob.slice(0,12))
    cipher.setAAD(Buffer.from(tag))
    cipher.setAuthTag(blob.slice(12,28))
    return JSON.parse(Buffer.concat([cipher.update(blob.slice(28)),cipher.final()]).toString())
  }
  function put(uid,kind,value) {
    if(value == null) return run('DELETE FROM vault WHERE uid=? AND kind=?',uid,kind)
    run('INSERT OR REPLACE INTO vault VALUES (?,?,?)',uid,kind,seal(uid+'/'+kind,value))
  }
  function read(uid,kind){
    const row=get('SELECT data FROM vault WHERE uid=? AND kind=?',uid,kind)
    return row && open(uid+'/'+kind,row.data)
  }
  if(read('_','check') == null) put('_','check',true)
  const first=()=>!get('SELECT 1 FROM accounts LIMIT 1')
  const reserved=()=>!!get('SELECT 1 FROM reserved_seats LIMIT 1')
  const seats=()=>all('SELECT role,expires,uid IS NOT NULL AS active FROM reserved_seats ORDER BY rowid')
  const manages=uid=>!!read(uid,'owner')||!!read(uid,'admin')
  function issueSeat(role,ttl=30*60000){
    const code=token(),expires=Date.now()+ttl
    if(!run('UPDATE reserved_seats SET code=?,expires=? WHERE role=? AND uid IS NULL',digest(code),expires,role).changes)
      fail(409,'این جایگاه قبلاً فعال شده یا در دسترس نیست.')
    return {role,code,expires}
  }
  // Operator-only provisioning. The internet-facing API can never
  // initialize the owner or replace an already claimed seat.
  function reserveSeats(){
    db.exec('BEGIN IMMEDIATE')
    try{
      if(capacity!==3||!first()||reserved())fail(409,'این فضا برای راه‌اندازی سه‌نفره آماده نیست.')
      const result=['owner','admin','member'].map(role=>{
        run('INSERT INTO reserved_seats(role,expires) VALUES(?,0)',role)
        return issueSeat(role,7*86400000)
      })
      db.exec('COMMIT')
      return result
    }catch(e){db.exec('ROLLBACK');throw e}
  }
  function ownerInvite(ttl=86400000){
    if(reserved())return seats().some(s=>s.role==='owner'&&!s.active)?issueSeat('owner',ttl).code:null
    return first()?invite(ttl):null
  }
  function renewSeat(uid,role){
    if(!manages(uid)||!(role==='member'||role==='admin'&&read(uid,'owner')))fail(403,'اجازهٔ ساخت این دعوت رو نداری.')
    return issueSeat(role)
  }
  function invite(ttl=30*60000){
    if(reserved())fail(409,'دعوت رو برای جایگاه مشخص بساز.')
    const code=token()
    run('DELETE FROM invites WHERE expires<?',Date.now())
    run('INSERT INTO invites VALUES (?,?)',digest(code),Date.now()+ttl)
    return code
  }
  async function register(name,password,code,local=false) {
    const salt=token(), uid=randomUUID(), hash=await passwordHash(password,salt)
    db.exec('BEGIN IMMEDIATE')
    try {
      const scoped=reserved()
      const seat=scoped&&get('SELECT role FROM reserved_seats WHERE code=? AND expires>? AND uid IS NULL',digest(code||''),Date.now())
      if(scoped&&!seat)fail(403,'دعوت مخصوص حسابت رو باز کن. این لینک معتبر نیست یا زمانش گذشته.')
      if(!scoped&&!(local && first() && !code) && !run('DELETE FROM invites WHERE code=? AND expires>?',digest(code||''),Date.now()).changes)
        fail(403,'لینک دعوت معتبر نیست یا زمانش گذشته.')
      if(get('SELECT count(*) AS n FROM accounts').n >= capacity) fail(403,'فعلاً ظرفیت دعوت پر شده.')
      if(scoped){
        if(seat.role!=='member')put(uid,seat.role,true)
      }else if(first()){
        put(uid,'owner',true)
        run('DELETE FROM invites')
      }
      if(get('SELECT 1 FROM accounts WHERE name=?',name)) fail(409,'این نام قبلاً انتخاب شده.')
      run('INSERT INTO accounts VALUES (?,?,?,?)',uid,name,salt,hash)
      if(scoped&&!run('UPDATE reserved_seats SET uid=?,code=NULL,expires=0 WHERE role=? AND code=? AND uid IS NULL',uid,seat.role,digest(code)).changes)
        fail(409,'این دعوت قبلاً استفاده شده.')
      for (const [role,title] of [['assistant','همراه'],['researcher','کاوشگر'],['developer','برنامه‌نویس'],['writer','نویسنده']])
        run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,role,title,role,'')
      db.exec('COMMIT')
      return uid
    } catch (e) {db.exec('ROLLBACK');throw e}
  }
  async function login(name,password){
    const user=get('SELECT * FROM accounts WHERE name=?',name)
    const hash=await passwordHash(password,user?.salt||token())
    if(!user || !timingSafeEqual(hash,user.hash)) fail(401,'نام یا رمز عبور درست نیست.')
    return user.id
  }
  function session(uid) {
    const id=token()
    run('DELETE FROM sessions WHERE expires<?',Date.now())
    run('INSERT INTO sessions VALUES (?,?,?)',digest(id),uid,Date.now()+14*86400000)
    return id
  }
  const identify=id=>get('SELECT a.id,a.name FROM sessions s JOIN accounts a ON a.id=s.uid WHERE s.id=? AND s.expires>?',digest(id||''),Date.now())
  const logout=id=>run('DELETE FROM sessions WHERE id=?',digest(id||''))
  return {db,run,get,all,seal,open,put,read,manages,seats,reserved,reserveSeats,ownerInvite,renewSeat,invite,register,login,session,identify,logout,first,secret}
}
