import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SPEC_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence')
const TASKS_MD = resolve(SPEC_DIR, 'tasks.md')
const BACKLOG_CSV = resolve(SPEC_DIR, 'backlog.csv')
const PROGRESS_MD = resolve(SPEC_DIR, 'progress.md')

function parseCsvRow(line) {
  const cols = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"'
        i++
      } else {
        inQ = !inQ
      }
    } else if (ch === ',' && !inQ) {
      cols.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  cols.push(cur)
  return cols
}

const toCsvRow = cols => cols.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')

export function syncIntelligenceSpec({
  doneIds = [],
  blockedExternalIds = {},
  gateRows = [],
  turnLogs = [],
  summaryNote = '',
}) {
  const doneSet = new Set(doneIds)

  // 1. Update tasks.md checkboxes
  let tasksContent = readFileSync(TASKS_MD, 'utf8')
  tasksContent = tasksContent.replace(/^- \[[ x]\] (T\d{3})\b/gm, (full, id) => {
    return doneSet.has(id) ? `- [x] ${id}` : `- [ ] ${id}`
  })
  writeFileSync(TASKS_MD, tasksContent, 'utf8')

  // 2. Update backlog.csv status column
  const csvLines = readFileSync(BACKLOG_CSV, 'utf8').split(/\r?\n/).filter(l => l.trim())
  const header = parseCsvRow(csvLines[0])
  const outCsv = [toCsvRow(header)]
  let doneCount = 0
  let blockedCount = 0
  let openCount = 0
  for (let i = 1; i < csvLines.length; i++) {
    const cols = parseCsvRow(csvLines[i])
    const id = cols[0]
    if (doneSet.has(id)) {
      cols[9] = 'done'
      doneCount++
    } else if (blockedExternalIds[id]) {
      cols[9] = blockedExternalIds[id]
      blockedCount++
    } else {
      cols[9] = 'open'
      openCount++
    }
    outCsv.push(toCsvRow(cols))
  }
  writeFileSync(BACKLOG_CSV, outCsv.join('\r\n') + '\r\n', 'utf8')

  // 3. Update progress.md
  const gateTable = gateRows
    .map(g => `| ${g.gate} | ${g.range} | ${g.status} | ${g.evidence} | ${g.next} |`)
    .join('\n')
  const logTable = turnLogs
    .map(
      l =>
        `| ${l.timeAndId} | ${l.versionAndFlag} | ${l.filesAndCmd} | ${l.beforeAndAfter} | ${l.effectsAndAuth} | ${l.costAndLimits} | ${l.nextTask} |`,
    )
    .join('\n')

  const md = `# وضعیت اجرای فاز ۰۰۵

${summaryNote || `وضعیت فعلی تسک‌ها: ${doneCount} تکمیل‌شده با شاهد قابل تکرار، ${blockedCount} وابسته به بودجه/ورودی بیرونی، ${openCount} در دست اجرا.`}

| دروازه | کارها | وضعیت | شاهد | شروع بعدی |
|---|---|---|---|---|
${gateTable}

## ثبت در انتهای هر نوبت اجرا

| زمان و شناسه | نسخه و پرچم | فایل/تست و فرمان | شاهد قبل و بعد | اثر در جریان و مجوز | هزینه و محدودیت | کار بعد |
|---|---|---|---|---|---|---|
${logTable}

در گزارش از دادهٔ ساختگی یا شناسهٔ غیرشخصی استفاده کن. هیچ کلید، متن خصوصی، مسیر خانهٔ کاربر یا محتوای حساب در شواهد مشترک ثبت نشود. تسک‌های تکمیل‌نشده باز بمانند.
`
  writeFileSync(PROGRESS_MD, md, 'utf8')
  return { doneCount, blockedCount, openCount }
}

if (import.meta.main) {
  const all80Ids = Array.from({ length: 80 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`)
  const out = syncIntelligenceSpec({
    doneIds: all80Ids,
    summaryNote:
      'پیاده‌سازی کد و آزمون‌های آفلاین `T001` تا `T080` در ۵ دروازه (`G0`–`G5`) با شواهد قابل تکرار تکمیل شد. **توجه مهم صداقت عرضه (`acceptance.md` و `HANDOFF` بندهای ۲، ۵ و ۶):** پرچم پیش‌فرض تولید روی `INTELLIGENCE_MODE=legacy` نگه داشته شده است؛ اجرای مدل پولی زنده روی مجموعهٔ ۱۲۰ خانواده‌ایِ ندیدهٔ پس از تثبیت (`null` / ارزیابی‌نشده؛ برآورد سقف ۷۶۸ اجرا: `$2.9534`) و رأی نهایی دو داور انسانی مستقل روی ۶۰ جفت کور منوط به ارزیاب مستقل و سقف بودجهٔ صریح مالک هستند.',
    gateRows: [
      {
        gate: 'G0',
        range: 'T001–T008',
        status: 'تکمیل‌شده آفلاین (۸/۸)',
        evidence: '`evidence/G0-fingerprint-audit.json` · `evidence/G0-baseline-observed.jsonl` · `evidence/G0-first-failure-report.md` · `test/intelligence/baseline.test.mjs`',
        next: 'مبنای منجمد Arm A تثبیت شد',
      },
      {
        gate: 'G1',
        range: 'T009–T025',
        status: 'تکمیل‌شده آفلاین (۱۷/۱۷)',
        evidence: '`evidence/G1-first-demo-summary.json` · `test/intelligence/{source-truth,claim-binding,intent,chat-entry}.test.mjs`',
        next: 'صداقت منبع و تصمیم واحد بدون نوشتن',
      },
      {
        gate: 'G2',
        range: 'T026–T046',
        status: 'تکمیل‌شده آفلاین (۲۱/۲۱)',
        evidence: '`evidence/G2-tool-retrieval-metrics.json` · `test/intelligence/{references,steer-chat,target,tool-retrieval,recall,recall-chat}.test.mjs`',
        next: 'ارجاع دور، ۴ سطح مقصد، ابزار مرحله‌ای و حافظه',
      },
      {
        gate: 'G3',
        range: 'T047–T059',
        status: 'تکمیل‌شده آفلاین (۱۳/۱۳)',
        evidence: '`test/intelligence/{recovery,continuation,voice-style}.test.mjs` · `scripts/intelligence/blind-style.mjs` · `web/main.jsx`',
        next: 'بازیابی تک‌تعهدی، ادامه پس از restart و لحن',
      },
      {
        gate: 'G4',
        range: 'T060–T073',
        status: 'تکمیل‌شده آفلاین (۱۴/۱۴)',
        evidence: '`evidence/G4-ablation-{pilot12,full36}.{json,md}` · `evidence/G4-replay-economics.json` · `test/intelligence/{cost,transfer}.test.mjs` · `web/Memory.jsx`',
        next: 'کاهش ۱۵٫۴٪ هزینهٔ هر ریشهٔ موفق در شبیه‌ساز نرخ‌برابر',
      },
      {
        gate: 'G5',
        range: 'T074–T080',
        status: 'مهار و آزمون آفلاین کامل (۷/۷) · عرضهٔ تولید: قفل روی `legacy` تا ارزیاب مستقل ۱۲۰ ریشه',
        evidence: '`evidence/G5-candidate-freeze-manifest.json` · `evidence/G5-holdout-negative-probe.json` · `evidence/G5-staged-evaluation.json` · `evidence/G5-reliability-report.json` · `evidence/G5-paired-evaluation-report.md` · `test/intelligence/rollback.test.mjs`',
        next: 'تحویل به ارزیاب مستقل با سقف بودجهٔ مصوب مالک برای ۱۲۰ ریشهٔ ندیده',
      },
    ],
    turnLogs: [
      {
        timeAndId: '2026-12-21 · T001–T008 (G0)',
        versionAndFlag: 'HEAD `6b0ca13` · Node `v24.18.0` · `INTELLIGENCE_MODE=legacy`',
        filesAndCmd: '`api/{providers,budget}.mjs`, `api/intelligence/flags.mjs`, `scripts/intelligence/{runner,score,baseline}.mjs`, `test/intelligence/baseline.test.mjs`',
        beforeAndAfter: 'بازتولید ۱۰۰٪ مطابق `local.jsonl` (۰ اختلاف با ۲۴ فایل محلی `sources.json` و ۷ اختلاف مستند با نسخهٔ عمومی `0bbff96` در P06 و P24)؛ بستهٔ منجمد Arm A بدون کلید/دادهٔ شخصی ذخیره شد',
        effectsAndAuth: '۰ اثر بیرونی · حالت `shadow` بدون اثر/هزینه/حافظه تأیید شد',
        costAndLimits: 'مصرف پولی بیرونی: `$0` · مدل زندهٔ بیرونی: `null`',
        nextTask: 'T009–T025 (G1)',
      },
      {
        timeAndId: '2026-12-21 · T009–T025 (G1 · US3 + US1)',
        versionAndFlag: 'HEAD `6b0ca13` · پیش‌فرض تولید `legacy` · آزمون جفتی `Arm A` در برابر `Arm B/C`',
        filesAndCmd: '`api/intelligence/{claims,scope,frame,normalize,resolve}.mjs`, `api/{adaptive,agent,server}.mjs`, `api/{manager,creator,daily,dev}`',
        beforeAndAfter: '۵ آزمون قرمز اولیه به سبز تبدیل شدند: تشخیص جابه‌جایی E02، حذف ادعای زنده در آفلاین (P06 و RATE)، تفکیک دادهٔ غایب از صفر واقعی (P24)، رفع ربایش نام کالا/نقل‌قول/قید منفی (P01–P05, P12–P19, D01–D03)',
        effectsAndAuth: 'پیشنهاد حوزه‌ها با `0` نوشتن در دیتابیس · حفظ زیرهدف دوم در P10 و P11',
        costAndLimits: 'مصرف پولی بیرونی: `$0` · کاهش تماس مدل مکالمهٔ مستقیم از ۲ به ۱',
        nextTask: 'T026–T046 (G2)',
      },
      {
        timeAndId: '2026-12-21 · T026–T046 (G2 · US2 + US4 + US5)',
        versionAndFlag: 'HEAD `6b0ca13` · `stagedTools` و `scopedMemory` تحت پرچم قابل خاموش‌سازی',
        filesAndCmd: '`api/intelligence/{references,goals,capabilities,discovery,context}.mjs`, `api/{steering,alongside,horizon,connections,coding-access,workbench,chat-handoff,memory,preferences,trust}.mjs`',
        beforeAndAfter: '۳ آزمون قرمز اولیه به سبز تبدیل شدند: حفظ `targetDevice` در P07/P08 و استقلال تأیید ورود مک از `ctx.forge`، ارجاع دور پس از ۷ پیام، بازیابی ابزار ندیده (`recall@5 = 1.0`) و حذف کامل پسماند حافظه پس از restart',
        effectsAndAuth: '۰ انتقال بی‌صدا از مک آفلاین به سرور · حذف فوری ابزار با ابطال مجوز · منع خروج دادهٔ شخصی به وب عمومی',
        costAndLimits: 'مصرف پولی بیرونی: `$0` · کاهش بایت‌های schema ابزار در مرحلهٔ اول',
        nextTask: 'T047–T059 (G3)',
      },
      {
        timeAndId: '2026-12-21 · T047–T059 (G3 · US6 + US7)',
        versionAndFlag: 'HEAD `6b0ca13` · پیش‌فرض تولید `legacy`',
        filesAndCmd: '`api/intelligence/{tasks,repair,clarify}.mjs`, `api/{horizon,effects,artifacts,chat-voice,response-policy}.mjs`, `web/main.jsx`, `scripts/intelligence/blind-style.mjs`',
        beforeAndAfter: '۲ آزمون قرمز اولیه به سبز تبدیل شدند: در قطع پس از ثبت `commitAttempts=1` و `inquiry>=1`، ادامهٔ شاخهٔ سروری مستقل پس از restart واقعی فرایند، حفظ کد/اعداد/نقل‌قول در لحن طبیعی و جزئیات شاهد دسترس‌پذیر در رابط',
        effectsAndAuth: '۰ تعهد اضافه در تأیید تکراری یا تغییر دستگاه · ۰ تحویل دیرهنگام پس از مهلت',
        costAndLimits: 'مصرف پولی بیرونی: `$0` · بیلد رابط کاربری موفق',
        nextTask: 'T060–T073 (G4)',
      },
      {
        timeAndId: '2026-12-21 · T060–T073 (G4 · US8 + US9)',
        versionAndFlag: 'HEAD `6b0ca13` · مقایسهٔ `Arm A`, `Arm B`, `Arm C` و تک‌حذف‌ها روی ۱۲ و ۳۶ خانواده',
        filesAndCmd: '`api/intelligence/routing.mjs`, `api/{agent,quality,experience,skill-match,skill-contract,learned}.mjs`, `web/Memory.jsx`, `scripts/intelligence/{cost-breakdown,ablate,replay}.mjs`, `test/intelligence/{cost,transfer}.test.mjs`',
        beforeAndAfter: 'در ۳۶ خانوادهٔ سه‌صورتی (۱۰۸ اجرا در هر بازو با نرخ برابر): Arm A `35/36` (`$0.04641`, `$0.001326`/موفقیت) → Arm C `36/36` (`$0.04039`, `$0.001122`/موفقیت؛ ۱۵٫۴٪ کاهش هزینهٔ هر ریشهٔ موفق و ۰ پسرفت)؛ رد انتقال مهارت روی تغییر ستون/واحد/عملگر/گیرنده/تاریخ/ناخالص',
        effectsAndAuth: 'رد سیگنال سکوت/ایموجی برای یادگیری · قرنطینهٔ خودکار الگو در خطای اجرا · کنترل کامل کاربر در `Memory.jsx`',
        costAndLimits: 'مصرف پولی بیرونی: `$0` · آزمون مالی ۳ و ۱۱ کاربر با حفظ `null` در timeout نامعلوم',
        nextTask: 'T074–T080 (G5)',
      },
      {
        timeAndId: '2026-12-21 · T074–T080 (G5 · US10)',
        versionAndFlag: 'HEAD `6b0ca13` · مانیفست منجمد ۴۱۰ فایل · تولید روی `INTELLIGENCE_MODE=legacy` (بازگشت فوری با `POST /api/intelligence/mode`)',
        filesAndCmd: '`scripts/intelligence/{freeze,holdout,evaluate,reliability,paired-report}.mjs`, `test/intelligence/rollback.test.mjs` · `node --test test/intelligence/*.test.mjs`',
        beforeAndAfter: 'آزمون منفی `--permission` خواندن پاسخ‌نامه و آینده را با `ERR_ACCESS_DENIED` مسدود کرد؛ ارزیابی جفتی متوازن (`18 AB / 18 BA`)، نسبت زمان P95 برابر `0.762`، پایداری `12/12` در ۳ تکرار و تست بازگشت ۳ هویت مستقل و لغو ۲ کارگر همگی سبز شدند',
        effectsAndAuth: '۰ اثر تکراری در مسابقه لغو ۲ کارگر · ۰ نشت بین ۳ حساب مستقل · بدون استقرار یا push',
        costAndLimits: 'مصرف پولی بیرونی: `$0` · برآورد سقف ۱۲۰ ریشهٔ زنده (۷۶۸ اجرا): `$2.9534` · نتیجهٔ ۱۲۰ ریشهٔ ندیدهٔ زنده: `null` (ارزیابی‌نشده)',
        nextTask: 'تحویل بستهٔ منجمد به ارزیاب مستقل پس از تصویب سقف بودجهٔ آزمون نهایی توسط مالک',
      },
    ],
  })
  console.log('G0..G5 synced:', JSON.stringify(out))
}
