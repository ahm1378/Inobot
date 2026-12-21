import { randomUUID } from 'node:crypto'
import { createEffectsLedger } from './effects.mjs'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'
import { sensitiveText } from './skill-data.mjs'
import { assignment } from './pilot.mjs'

const DAY = 86_400_000
const tehran = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Tehran', calendar: 'gregory', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
})

// Perform calendar arithmetic on local calendar fields, independently of
// the server's own timezone. Convert the chosen local minute back to UTC.
function wall(ms) {
  const p = Object.fromEntries(tehran.formatToParts(ms).map(({ type, value }) => [type, Number(value)]))
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
}

const SIX_HOURS = 6 * 3_600_000
const RETRY_BACKOFF_MS = [15_000, 60_000, 300_000, 900_000]

function isTransientRoutineError(error) {
  if (!error) return false
  if ([429, 502, 503, 504].includes(error.status)) return true
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true
  return ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code) ||
    /fetch failed|network|timeout|منتظر روشن شدن/iu.test(String(error.message || ''))
}

function next(after, time, frequency, anchor = after) {
  if (frequency === '6h') {
    const [hours, minutes] = time.split(':').map(Number)
    const anchorDay = Math.floor(wall(anchor) / DAY)
    let local = anchorDay * DAY + (hours * 60 + minutes) * 60_000
    while (local > wall(after) + DAY) local -= SIX_HOURS
    for (;;) {
      for (const sample of [local - DAY, local + DAY]) {
        const candidate = local - (wall(sample) - sample)
        if (wall(candidate) !== local) continue
        if (candidate > after) return candidate
        break
      }
      local += SIX_HOURS
    }
  }
  const [hours, minutes] = time.split(':').map(Number)
  const today = Math.floor(wall(after) / DAY)
  const weekly = frequency === 'weekly'
  const days = weekly ? (Math.floor(wall(anchor) / DAY) - today) % 7 : 0
  let local = (today + (days + 7) % 7) * DAY + (hours * 60 + minutes) * 60_000
  for (;;) {
    // On an offset change, pick the first repeated minute or skip a nonexistent one.
    for (const sample of [local - DAY, local + DAY]) {
      const candidate = local - (wall(sample) - sample)
      if (wall(candidate) !== local) continue
      if (candidate > after) return candidate
      break
    }
    local += (weekly ? 7 : 1) * DAY
  }
}

export function createRoutines(store, agent, { now = Date.now, channels, effects: passedEffects } = {}) {
  const { db, all, get, run } = store
  const effects = passedEffects || createEffectsLedger(store, { now })
  db.exec(`
    CREATE TABLE IF NOT EXISTS routines (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, bot TEXT NOT NULL,
      input TEXT NOT NULL, time TEXT NOT NULL, frequency TEXT NOT NULL,
      nextAt INTEGER NOT NULL, lastAt INTEGER, status TEXT NOT NULL DEFAULT 'scheduled', turnId TEXT,
      FOREIGN KEY (uid, bot) REFERENCES bots(uid, id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS routine_owner ON routines(uid, bot);
    CREATE INDEX IF NOT EXISTS routine_due ON routines(nextAt);
  `)

  if(!all('PRAGMA table_info(routines)').some(col=>col.name==='route'))
    db.exec("ALTER TABLE routines ADD COLUMN route TEXT CHECK(route IN ('computer','computer-local'))")

  const inflight = new Set()

  function list(uid, bot) {
    return all(`SELECT r.id,r.input,r.time,r.frequency,r.nextAt,r.lastAt,r.route,r.status rStatus,COALESCE(t.status,r.status) status
      FROM routines r LEFT JOIN turns t ON t.id=r.turnId AND t.uid=r.uid AND t.bot=r.bot
      WHERE r.uid=? AND r.bot=? ORDER BY r.nextAt,r.rowid`, uid, bot).map(({route,rStatus,...row}) => {
        if (route) return { ...row, screen: 'computer', onServer: route === 'computer-local' }
        const skillMeta = store.read(uid, 'skill-routine/' + row.id)
        if (skillMeta) {
          return {
            ...row,
            status: rStatus,
            zeroDollarSkill: true,
            skillTurn: skillMeta.skillTurn,
            skillKind: skillMeta.kind,
            notifyOnChange: skillMeta.notifyOnChange !== false,
            telegram: skillMeta.telegram !== false,
            unchangedCount: skillMeta.unchangedCount || 0,
            runs: skillMeta.runs || 0,
            retryStreak: skillMeta.retryStreak || 0,
            lastSourceHash: skillMeta.lastSourceHash ?? skillMeta.lastResultHash ?? null,
            lastSourceCheckedAt: skillMeta.lastSourceCheckedAt ?? skillMeta.lastCheckedAt ?? null,
            channelStatus: skillMeta.channelStatus || null,
          }
        }
        return store.read(uid, 'digest/' + row.id) ? { ...row, brief: true } : { ...row }
      })
  }

  function add(uid, { bot, input, time, frequency, brief=false, screen, onServer=false, skillTurn, urls, query, notifyOnChange=true, telegram=true }) {
    if (typeof bot !== 'string' || !get('SELECT 1 FROM bots WHERE uid=? AND id=?', uid, bot)) {
      fail(404, 'این دستیار پیدا نشد.')
    }
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
        !['6h', 'daily', 'weekly'].includes(frequency)) fail(400, 'زمان یا دورهٔ تکرار معتبر نیست.')
    if(typeof brief!=='boolean')fail(400,'نوع برنامه معتبر نیست.')
    if(typeof onServer!=='boolean'||(screen!==undefined&&(screen!=='computer'||brief))||(!screen&&onServer))
      fail(400,'نوع برنامه معتبر نیست.')
    if (skillTurn !== undefined && (brief || screen || onServer || typeof skillTurn !== 'string')) {
      fail(400, 'نوع برنامه معتبر نیست.')
    }

    let skillSpec = null
    if (skillTurn !== undefined) {
      if (typeof agent.prepareSkillRoutine !== 'function') fail(503, 'اجرای زمان‌بندی‌شدهٔ مهارت فعال نیست.')
      skillSpec = agent.prepareSkillRoutine(uid, bot, {
        skillTurn,
        urls,
        query,
        notifyOnChange: notifyOnChange !== false,
        telegram: telegram !== false,
      })
    }

    const effectiveInput = skillSpec && (!input || !String(input).trim()) ? skillSpec.title : input
    if (typeof effectiveInput !== 'string' || !effectiveInput.trim() || effectiveInput.length > 2000 || !effectiveInput.isWellFormed() ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u.test(effectiveInput)) {
      fail(400, 'متن کار را در حداکثر ۲۰۰۰ نویسه وارد کن.')
    }
    if (isSecret(effectiveInput) || /\bBearer\s+\S{12,}|(?:password|api[_ -]?key|رمز عبور)\s*[:=]\s*\S+/iu.test(effectiveInput)) {
      fail(400, 'رمز و کلید دسترسی را در متن کار ننویس.')
    }

    const id = randomUUID()
    if(screen){
      const task=assignment(effectiveInput)
      if(!task.url)fail(400,'برای اجرای تکراری، آدرس کامل سایت رو در متن کار بنویس.')
      if(task.filename?.split('.')[0].length>66)fail(400,'نام فایل رو کوتاه‌تر کن تا تاریخ هم در اون جا بشه.')
    }
    if(brief){
      const gmail=channels?.status(uid).gmail
      if(!gmail?.connected||!gmail.read||!gmail.email)fail(400,'اول جیمیل رو با اجازهٔ خواندن وصل کن.')
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run(`INSERT INTO routines(id,uid,bot,input,time,frequency,nextAt,route)
        SELECT ?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM routines WHERE uid=?) < 8`,
        id, uid, bot, effectiveInput.trim(), time, frequency, next(now(), time, frequency),
        screen ? (onServer?'computer-local':'computer') : null, uid)
      if (!result.changes) fail(409, 'برای هر حساب تا ۸ کار دوره‌ای می‌توانی بسازی.')
      if(brief)store.put(uid,'digest/'+id,{email:channels.status(uid).gmail.email})
      if(skillSpec){
        store.put(uid,'skill-routine/'+id,{
          ...skillSpec,
          runs:0,
          unchangedCount:0,
          retryStreak:0,
          occurrenceSeq:0,
          activeOccurrence:null,
          channelStatus:null,
          scheduledNextAt:null,
          lastSourceHash:null,
          lastSourceCheckedAt:null,
          lastResultHash:null,
          lastNotifiedAt:null,
          lastCheckedAt:null,
        })
      }
      db.exec('COMMIT')
      return { id }
    } catch (error) { db.exec('ROLLBACK');throw error }
  }

  function remove(uid, id) {
    const removed=typeof id === 'string' && run('DELETE FROM routines WHERE uid=? AND id=?', uid, id).changes === 1
    if(removed){
      store.put(uid,'digest/'+id,null)
      store.put(uid,'skill-routine/'+id,null)
    }
    return removed
  }

  async function deliverOccurrence(row, latestMeta, active, regularNextAt, timestamp) {
    const { id, uid, bot, input } = row
    const sourceLabel = latestMeta.kind === 'mail' ? 'جیمیل' : 'صفحهٔ وب'
    const bodyPreview = active.empty
      ? 'دیگر ایمیلی مطابق این جست‌وجو یافت نشد.'
      : '```json\n' + String(active.resultText || '').trim().slice(0, 6000) + '\n```'
    const chatReport = [
      `🔔 **پایش خودکار مهارت صفر‌دلاری (${sourceLabel})**`,
      `با دادهٔ جدید در محیط ایزولهٔ Forge اجرا کردم. درخواستی به مدل نفرستادم (هزینه: ۰ دلار).`,
      bodyPreview,
    ].join('\n\n')

    const wantTelegram = latestMeta.telegram !== false && typeof channels?.telegramNotify === 'function'
    let tgOutcome = null
    if (wantTelegram) {
      const rawExcerpt = active.empty
        ? 'نتیجه به حالت خالی تغییر کرد.'
        : String(active.resultText || '').trim().slice(0, 2800)
      const safeExcerpt = isSecret(rawExcerpt) || sensitiveText(rawExcerpt)
        ? '[مقدار حساس برای امنیت در تلگرام نمایش داده نشد؛ گزارش را در برنامه ببین.]'
        : rawExcerpt
      const tgText = [
        `🔔 تغییر جدید در پایش خودکار (${sourceLabel} · ۰ دلار)`,
        `مهارت: ${latestMeta.title}`,
        '',
        safeExcerpt,
      ].join('\n')

      tgOutcome = await effects.execute(
        {
          uid,
          ownerKind: 'routine',
          ownerId: id,
          occurrenceSeq: active.seq,
          stepKey: 'alert',
          channel: 'telegram',
          target: uid,
          payload: { seq: active.seq, resultHash: active.resultHash },
        },
        {
          perform: async ({ effectId }) => {
            const res = await channels.telegramNotify(uid, tgText, { idempotencyKey: effectId })
            return { sent: !!res?.sent }
          },
        },
      )
    }

    const telegramSent = tgOutcome?.status === 'verified' && !!tgOutcome.receipt?.sent
    const telegramUnknown = tgOutcome?.status === 'unknown_delivery'

    // Record internal chat alert turn AND finalize its effect receipt in ONE atomic SQLite transaction!
    const chatOutcome = await effects.execute(
      {
        uid,
        ownerKind: 'routine',
        ownerId: id,
        occurrenceSeq: active.seq,
        stepKey: 'alert',
        channel: 'chat_turn',
        target: bot,
        payload: { seq: active.seq, resultHash: active.resultHash },
      },
      {
        atomicVerify: () => {
          const events = [
            'اجرای زمان‌بندی‌شدهٔ مهارت ذخیره‌شده بدون هزینهٔ مدل (۰ دلار)',
            ...(telegramSent ? ['ارسال اعلان تغییر به تلگرام'] : []),
            ...(telegramUnknown ? ['وضعیت تحویل اعلان تلگرام پس از قطع ارتباط نامشخص است'] : []),
          ]
          const createdTurnId = agent.recordSkillRoutineAlert(uid, bot, {
            input: `پایش خودکار (${sourceLabel}): ${input}`,
            output: chatReport,
            events,
            created: timestamp,
          })
          return { turnId: createdTurnId }
        },
      },
    )
    const turnId = chatOutcome.receipt?.turnId || null
    const channelStatus = {
      chat: chatOutcome.status,
      telegram: wantTelegram ? tgOutcome.status : 'disabled',
    }

    // Case 1: Telegram was explicitly rejected with a transient error (e.g. 429/503) -> keep `activeOccurrence` open
    // and schedule channel-only retry so an unchanged source on the next tick NEVER drops the alert!
    if (tgOutcome?.status === 'retryable_failed') {
      const retryNextAt = regularNextAt ? Math.min(regularNextAt, tgOutcome.nextRetryAt) : tgOutcome.nextRetryAt
      store.put(uid, 'skill-routine/' + id, {
        ...latestMeta,
        activeOccurrence: active,
        channelStatus,
        scheduledNextAt: regularNextAt,
        lastCheckedAt: timestamp,
      })
      run('UPDATE routines SET nextAt=?,turnId=?,status=?,lastAt=? WHERE uid=? AND id=?',
        retryNextAt, turnId, 'retrying', timestamp, uid, id)
      return { status: 'retrying', changed: true, telegramSent: false, turnId, costUSD: 0, channelStatus }
    }

    // Case 2: Ambiguous crash/disconnect after Telegram dispatch started -> halt at `unknown_delivery`, NEVER re-send!
    if (telegramUnknown) {
      store.put(uid, 'skill-routine/' + id, {
        ...latestMeta,
        activeOccurrence: null,
        channelStatus,
        retryStreak: 0,
        scheduledNextAt: null,
        lastResultHash: active.resultHash,
        runs: (latestMeta.runs || 0) + 1,
        lastCheckedAt: timestamp,
      })
      run('UPDATE routines SET nextAt=?,turnId=?,status=?,lastAt=? WHERE uid=? AND id=?',
        regularNextAt, turnId, 'unknown_delivery', timestamp, uid, id)
      return { status: 'unknown_delivery', changed: true, telegramSent: false, turnId, costUSD: 0, channelStatus }
    }

    // Case 3: Permanent channel failure after retries exhausted -> do not claim clean `done` without delivery witness!
    const finalStatus = tgOutcome?.status === 'failed' ? 'delivery_failed' : 'done'
    store.put(uid, 'skill-routine/' + id, {
      ...latestMeta,
      activeOccurrence: null,
      channelStatus,
      retryStreak: 0,
      scheduledNextAt: null,
      lastResultHash: active.resultHash,
      runs: (latestMeta.runs || 0) + 1,
      lastNotifiedAt: timestamp,
      lastCheckedAt: timestamp,
    })
    run('UPDATE routines SET nextAt=?,turnId=?,status=?,lastAt=? WHERE uid=? AND id=?',
      regularNextAt, turnId, finalStatus, timestamp, uid, id)
    return { status: finalStatus, changed: true, telegramSent, turnId, costUSD: 0, channelStatus }
  }

  async function executeSkillJob(row, skillMeta, expectedNextAt, timestamp, { recoveryOnly = false } = {}) {
    const { id, uid, time, frequency } = row
    if (inflight.has(id)) fail(409, 'این پایش هم‌اکنون در حال بررسی است.')
    inflight.add(id)
    try {
      let latestMeta = store.read(uid, 'skill-routine/' + id)
      if (!latestMeta) return { status: 'deleted', changed: false, telegramSent: false, turnId: null, costUSD: 0 }

      const regularNextAt = latestMeta.scheduledNextAt && latestMeta.scheduledNextAt > timestamp
        ? latestMeta.scheduledNextAt
        : expectedNextAt > timestamp
          ? expectedNextAt
          : next(timestamp, time, frequency, expectedNextAt || timestamp)

      // On crash recovery when an occurrence was already registered in SQLite, reconcile/finish its channel effects first
      // without re-running Forge or risking duplicate external deliveries!
      if (recoveryOnly && latestMeta.activeOccurrence) {
        return await deliverOccurrence(row, latestMeta, latestMeta.activeOccurrence, regularNextAt, timestamp)
      }

      const outcome = await agent.runSkillRoutine(uid, row.bot, skillMeta)
      latestMeta = store.read(uid, 'skill-routine/' + id)
      if (!latestMeta) return { status: 'deleted', changed: false, telegramSent: false, turnId: null, costUSD: 0 }

      const priorSourceHash = latestMeta.lastSourceHash ?? latestMeta.lastResultHash ?? null
      const isBaselineEmpty = outcome.empty && priorSourceHash === null
      const sourceChanged = !isBaselineEmpty && priorSourceHash !== outcome.resultHash
      const shouldCreateOccurrence = sourceChanged || (latestMeta.notifyOnChange === false && !outcome.empty)

      if (!shouldCreateOccurrence) {
        // Source data is unchanged, BUT if a prior occurrence still has pending/retryable channel effects (e.g. Telegram 503),
        // retry ONLY that pending channel delivery instead of dropping it!
        if (latestMeta.activeOccurrence) {
          latestMeta = {
            ...latestMeta,
            lastSourceCheckedAt: timestamp,
          }
          store.put(uid, 'skill-routine/' + id, latestMeta)
          return await deliverOccurrence(row, latestMeta, latestMeta.activeOccurrence, regularNextAt, timestamp)
        }

        db.exec('BEGIN IMMEDIATE')
        try {
          store.put(uid, 'skill-routine/' + id, {
            ...latestMeta,
            retryStreak: 0,
            scheduledNextAt: null,
            lastSourceHash: outcome.resultHash,
            lastSourceCheckedAt: timestamp,
            lastResultHash: outcome.resultHash,
            runs: (latestMeta.runs || 0) + 1,
            unchangedCount: (latestMeta.unchangedCount || 0) + 1,
            lastCheckedAt: timestamp,
          })
          run('UPDATE routines SET nextAt=?,turnId=NULL,status=?,lastAt=? WHERE uid=? AND id=?',
            regularNextAt, 'unchanged', timestamp, uid, id)
          db.exec('COMMIT')
        } catch (txErr) {
          db.exec('ROLLBACK')
          throw txErr
        }
        return { status: 'unchanged', changed: false, telegramSent: false, turnId: null, costUSD: 0 }
      }

      // Register the new distinct event occurrence, its `planned` channel effects, and the schedule advance
      // in ONE atomic SQLite transaction BEFORE any external delivery begins!
      const seq = (latestMeta.occurrenceSeq || 0) + 1
      const active = {
        seq,
        resultHash: outcome.resultHash,
        empty: !!outcome.empty,
        resultText: outcome.resultText || '',
      }
      const wantTelegram = latestMeta.telegram !== false && typeof channels?.telegramNotify === 'function'
      db.exec('BEGIN IMMEDIATE')
      try {
        effects.plan({
          uid,
          ownerKind: 'routine',
          ownerId: id,
          occurrenceSeq: seq,
          stepKey: 'alert',
          channel: 'chat_turn',
          target: row.bot,
          payload: { seq, resultHash: outcome.resultHash },
        })
        if (wantTelegram) {
          effects.plan({
            uid,
            ownerKind: 'routine',
            ownerId: id,
            occurrenceSeq: seq,
            stepKey: 'alert',
            channel: 'telegram',
            target: uid,
            payload: { seq, resultHash: outcome.resultHash },
          })
        }
        latestMeta = {
          ...latestMeta,
          retryStreak: 0,
          occurrenceSeq: seq,
          activeOccurrence: active,
          scheduledNextAt: regularNextAt,
          lastSourceHash: outcome.resultHash,
          lastSourceCheckedAt: timestamp,
          lastCheckedAt: timestamp,
        }
        store.put(uid, 'skill-routine/' + id, latestMeta)
        run('UPDATE routines SET nextAt=?,lastAt=? WHERE uid=? AND id=?',
          regularNextAt, timestamp, uid, id)
        db.exec('COMMIT')
      } catch (txErr) {
        db.exec('ROLLBACK')
        throw txErr
      }

      return await deliverOccurrence(row, latestMeta, active, regularNextAt, timestamp)
    } catch (error) {
      const latestMeta = store.read(uid, 'skill-routine/' + id)
      const streak = latestMeta?.retryStreak || 0
      const regularNextAt = latestMeta?.scheduledNextAt || expectedNextAt
      if (latestMeta && isTransientRoutineError(error) && streak < RETRY_BACKOFF_MS.length) {
        const retryAt = timestamp + RETRY_BACKOFF_MS[streak]
        if (!regularNextAt || retryAt < regularNextAt) {
          store.put(uid, 'skill-routine/' + id, {
            ...latestMeta,
            retryStreak: streak + 1,
            scheduledNextAt: regularNextAt,
            lastCheckedAt: timestamp,
          })
          run('UPDATE routines SET nextAt=?,turnId=NULL,status=?,lastAt=? WHERE uid=? AND id=?',
            retryAt, 'retrying', timestamp, uid, id)
          throw error
        }
      }
      if (latestMeta && (latestMeta.retryStreak || latestMeta.scheduledNextAt)) {
        store.put(uid, 'skill-routine/' + id, { ...latestMeta, retryStreak: 0, scheduledNextAt: null })
      }
      const nextStatus = error?.status === 409 ? 'skipped' : 'failed'
      run('UPDATE routines SET nextAt=COALESCE(?,nextAt),turnId=NULL,status=?,lastAt=? WHERE uid=? AND id=?',
        regularNextAt || null, nextStatus, timestamp, uid, id)
      throw error
    } finally {
      inflight.delete(id)
    }
  }

  async function runNow(uid, id) {
    const row = typeof id === 'string' && get('SELECT * FROM routines WHERE uid=? AND id=?', uid, id)
    if (!row) fail(404, 'این برنامهٔ دوره‌ای پیدا نشد.')
    const skillMeta = store.read(uid, 'skill-routine/' + id)
    if (!skillMeta) fail(400, 'اجرای فوری بدون مدل فقط برای مهارت‌های صفر‌دلاری فعال است.')
    return executeSkillJob(row, skillMeta, row.nextAt, now())
  }

  function tick() {
    const current = now()
    const due = all('SELECT * FROM routines WHERE nextAt<=? ORDER BY nextAt,rowid', current)
    for (const row of due) {
      const { id, uid, bot, input, time, frequency, nextAt } = row
      // Commit the claim before submitting. Other processes and restarts see
      // the next future occurrence, even if this process stops mid-dispatch.
      const upcoming = next(current, time, frequency, nextAt)
      const claim = run(`UPDATE routines SET nextAt=?,lastAt=?,turnId=NULL,status='skipped'
        WHERE uid=? AND id=? AND nextAt=?`, upcoming, current, uid, id, nextAt)
      if (!claim.changes) continue
      const skillMeta = store.read(uid, 'skill-routine/' + id)
      if (skillMeta) {
        const targetNext = skillMeta.scheduledNextAt && skillMeta.scheduledNextAt > current
          ? skillMeta.scheduledNextAt
          : upcoming
        store.put(uid, 'skill-routine/' + id, { ...skillMeta, scheduledNextAt: targetNext })
        run('UPDATE routines SET status=? WHERE uid=? AND id=? AND nextAt=?', 'running', uid, id, upcoming)
        pendingJobs.add(executeSkillJob(row, { ...skillMeta, scheduledNextAt: targetNext }, targetNext, current).catch(() => {}))
        continue
      }
      let turnId = null, status
      try {
        const brief=store.read(uid,'digest/'+id)
        if(brief){
          const gmail=channels?.status(uid).gmail
          if(!gmail?.connected||!gmail.read||gmail.email!==brief.email)fail(403,'اتصال جیمیل تغییر کرده.')
        }
        if(row.route){
          const task=assignment(input)
          if(!task.url||brief)fail(400,'آدرس برای این کار لازم است.')
          const day=new Date(wall(current)).toISOString().slice(0,10)
          // Leave identical text in the URL untouched. Only suffix the named output.
          const dated=task.filename?input.replace(/https?:\/\/[^\s<>«»"']+|[\p{L}\d][\p{L}\d_-]{0,76}\.(?:csv|txt|md)/giu,
            part=>part===task.filename?part.replace('.', '-'+day+'.'):part):input
          turnId=agent.start(uid,bot,dated,false,row.route==='computer-local',null,'computer').id
        }else turnId = agent.start(uid, bot, input, false, false,...(brief?[brief]:[])).id
        status = 'submitted'
      } catch (error) {
        status = error.status === 409 ? 'skipped' : 'failed'
      }
      run('UPDATE routines SET turnId=?,status=? WHERE uid=? AND id=? AND nextAt=?',
        turnId, status, uid, id, upcoming)
    }
  }

  const pendingJobs = new Set()
  async function drain() {
    const jobs = [...pendingJobs]
    pendingJobs.clear()
    await Promise.all(jobs)
  }

  function recover() {
    const current = now()
    const candidates = all("SELECT * FROM routines ORDER BY rowid")
    for (const row of candidates) {
      if (inflight.has(row.id)) continue
      const skillMeta = store.read(row.uid, 'skill-routine/' + row.id)
      if (!skillMeta) continue
      const hasPendingOccurrence = !!skillMeta.activeOccurrence
      if (row.status !== 'running' && !hasPendingOccurrence) continue
      // If an occurrence was only waiting for a future backoff retry (`status === 'retrying'` and `nextAt > current`), wait for `tick()`.
      if (row.status === 'retrying' && row.nextAt > current) continue
      const expectedNext = skillMeta.scheduledNextAt || row.nextAt
      pendingJobs.add(
        executeSkillJob(row, skillMeta, expectedNext, current, { recoveryOnly: hasPendingOccurrence }).catch(() => {}),
      )
    }
  }

  let timer
  function start() {
    if (!timer) {
      recover()
      tick()
      timer = setInterval(() => {
        try { tick() } catch (error) { console.error('Routine scheduling error', error.code || '') }
      }, 15_000).unref()
    }
    return () => { clearInterval(timer); timer = null }
  }

  return { list, add, remove, runNow, drain, tick, recover, start, effects }
}
