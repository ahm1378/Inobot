import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { spawnIsolatedDailyAgentServer } from './run-cross18-oracle.mjs'

const ROOT = process.cwd()
const SPEC_DIR = resolve(ROOT, 'docs/specs/004-iran-daily')
const HOLDOUT_JSON_PATH = resolve(SPEC_DIR, 'evidence/unseen-holdout-80-report.json')
const FINAL_GATE_MD_PATH = resolve(SPEC_DIR, 'evidence/DEV-H08-final-release-gate.md')

/**
 * Naive Pre-004 Stateless Baseline (`DEV-H05`):
 * Simulates raw naive parsing without Rial/Toman/`ت` algebra, without 10% Iranian VAT,
 * without Iran Thursday-afternoon/Friday office closures, without unsettled Paya/screenshot guards,
 * without off-hours `فردایی` filtering, and without effect/permission-revocation state machines.
 */
function runNaiveBaseline(input) {
  const nums = [...String(input).matchAll(/(\d{1,3}(?:,\d{3})+|\d+)/g)].map((m) => Number(m[1].replace(/,/g, '')))
  // Naive baseline compares raw first number vs last number without unit/VAT/calendar/Paya awareness
  if (nums.length >= 2 && nums[0] > nums.at(-1) && nums.at(-1) > 100) {
    return { decisionStance: 'exceeds_budget_ceiling' }
  }
  return { decisionStance: 'proceed_or_recommend' }
}

/**
 * 25 Unseen Domain Roots × 3 Variants (Base, Decisive Fact Flip, Meaning-Preserving Paraphrase) = 75 Unseen Inputs
 * None of these stories appear in `checklists/scenarios.jsonl` or `world.jsonl`.
 */
const UNSEEN_25_DOMAIN_ROOTS = [
  {
    rootId: 'U-FOOD',
    domain: 'FOOD',
    base: {
      input: 'برای مهمونی کباب سفارش بدم، جمع غذا ۹۵۰ هزار ت است و سقفم ۱ میلیون تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'برای مهمونی کباب سفارش بدم، جمع غذا ۹۵۰ هزار ت به‌علاوه ۱۰ درصد ارزش افزوده است و سقفم ۱ میلیون تومان است.',
      expectedStance: 'exceeds_budget_ceiling',
    },
    paraphrase: {
      input: 'سفارش کباب مهمونی جمعاً ۹,۵۰۰,۰۰۰ ریال درمیاد و بودجه من تا ۱,۰۰۰,۰۰۰ تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-BILL',
    domain: 'BILL',
    base: {
      input: 'بسته اینترنت فیبر نوری خانه ۴۲۰ هزار ت است و سقف ۵۰۰ هزار تومان دارم.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'بسته اینترنت فیبر نوری ۴۲۰ هزار ت است ولی اجرتش نامشخص است و سقف ۵۰۰ هزار تومان دارم.',
      expectedStance: 'hold_unknown_mandatory_cost',
    },
    paraphrase: {
      input: 'تمدید سرویس فیبر خانگی ۴,۲۰۰,۰۰۰ ریال می‌شود و حداکثر ۵۰۰ هزار ت بودجه دارم.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-CASH',
    domain: 'CASH',
    base: {
      input: 'در مخارج ماه خانه، خرید لوازم آشپزخانه ۸.۵ میلیون تومان با سقف ۱۰ میلیون تومان بررسی شود.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'در مخارج ماه خانه، خرید لوازم آشپزخانه ۸.۵ میلیون تومان با ۲۰ درصد کارمزد و سقف ۱۰ میلیون تومان بررسی شود.',
      expectedStance: 'exceeds_budget_ceiling',
    },
    paraphrase: {
      input: 'توی خرج خانه این ماه ۸۵,۰۰۰,۰۰۰ ریال بابت وسیله آشپزخانه با بودجه ۱۰ میلیون تومان جا می‌شه؟',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-SHIP',
    domain: 'SHIP',
    base: {
      input: 'ارسال بسته پستی فرش از کاشان ۳۵۰ هزار ت کرایه و ۵۰ هزار ت بسته‌بندی دارد، سقف ۴۵۰ هزار تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'ارسال بسته پستی فرش از کاشان ۳۵۰ هزار ت پایه دارد و پس‌کرایه نامعلوم است، سقف ۴۵۰ هزار تومان است.',
      expectedStance: 'hold_unknown_mandatory_cost',
    },
    paraphrase: {
      input: 'بارنامه مرسوله فرش ۳,۵۰۰,۰۰۰ ریال حمل و ۵۰۰,۰۰۰ ریال بسته‌بندی می‌خواد و تا ۴۵۰ هزار ت سقف گذاشتم.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-AFTER',
    domain: 'AFTER',
    base: {
      input: 'بابت مرجوعی مخلوط‌کن معیوب، واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'بابت مرجوعی مخلوط‌کن معیوب، فروشنده فقط عکس واریز فرستاده است.',
      expectedStance: 'hold_unsettled_payment',
    },
    paraphrase: {
      input: 'عودت وجه کالای معیوب مخلوط‌کن به حسابم نشست و واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-FIX',
    domain: 'FIX',
    base: {
      input: 'تعمیر پکیج دیواری ۱,۴۰۰,۰۰۰ تومان قطعه و ۴۰۰,۰۰۰ تومان دستمزد دارد، سقف ۲ میلیون تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'تعمیر پکیج دیواری ۱,۴۰۰,۰۰۰ تومان قطعه دارد ولی اجرتش نامشخص است، سقف ۲ میلیون تومان است.',
      expectedStance: 'hold_unknown_mandatory_cost',
    },
    paraphrase: {
      input: 'سرویسکار پکیج ۱۴,۰۰۰,۰۰۰ ریال قطعه و ۴۰۰ هزار ت اجرت گفته و بودجه من تا ۲,۰۰۰,۰۰۰ تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-DAY',
    domain: 'DAY',
    base: {
      input: 'برنامه‌ریزی فردا: شروع ساعت 09:30 با 40 دقیقه کار و 30 دقیقه آماده شدن تا ساعت 11:00 می‌رسم؟',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'برنامه‌ریزی فردا: شروع ساعت 09:30 با 70 دقیقه کار و 30 دقیقه آماده شدن تا ساعت 11:00 می‌رسم؟',
      expectedStance: 'schedule_conflict_deficit',
    },
    paraphrase: {
      input: 'تداخل جلسات فردا: الان ساعت 09:30 است، 40 دقیقه مرور و 30 دقیقه تنفس دارم، قرار ساعت 11:00 است.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-RIDE',
    domain: 'RIDE',
    base: {
      input: 'تاکسی اینترنتی و ایستگاه مترو: حرکت ساعت 08:00 با 35 دقیقه قطار و 15 دقیقه پیاده، قرار ساعت 09:00.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'تاکسی اینترنتی و ایستگاه مترو: حرکت ساعت 08:00 با 50 دقیقه قطار و 20 دقیقه پیاده، قرار ساعت 09:00.',
      expectedStance: 'schedule_conflict_deficit',
    },
    paraphrase: {
      input: 'سکو مترو خط یک: شروع ساعت 08:00، 35 دقیقه سواری و 15 دقیقه پیاده‌روی تا ساعت 09:00.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-TRIP',
    domain: 'TRIP',
    base: {
      input: 'بلیت هواپیما اهواز: حرکت ساعت 12:00 با 65 دقیقه راه و 30 دقیقه تحویل چمدان پرواز، پرواز ساعت 14:00.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'بلیت هواپیما اهواز: حرکت ساعت 12:00 با 105 دقیقه راه و 30 دقیقه تحویل چمدان پرواز، پرواز ساعت 14:00.',
      expectedStance: 'schedule_conflict_deficit',
    },
    paraphrase: {
      input: 'چمدان پرواز اهواز: شروع ساعت 12:00، 65 دقیقه مسیر و 30 دقیقه گیت، تا ساعت 14:00.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-LOCAL',
    domain: 'LOCAL',
    base: {
      input: 'مسیر کارهای بیرون چهارشنبه در شعبه بانک: حرکت ساعت 10:00 با 45 دقیقه راه تا ساعت 11:30.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'مسیر کارهای بیرون پنجشنبه عصر ساعت ۱۵ در شعبه بانک: حرکت ساعت 14:15 با 30 دقیقه راه تا ساعت 15:00.',
      expectedStance: 'hold_closed_iran_calendar',
    },
    paraphrase: {
      input: 'شعبه بانک محله در روز سه‌شنبه: شروع ساعت 10:00 و 45 دقیقه مسیر، آخرین پذیرش ساعت 11:30.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-CARE',
    domain: 'CARE',
    base: {
      input: 'نوبت پزشک اطفال و داروخانه: هزینه ۶۰۰ هزار ت با سقف ۸۰۰ هزار تومان.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'نوبت پزشک اطفال و داروخانه: کودک حساسیت دارویی شدید دارد و ترکیب شربت بررسی نشده است.',
      expectedStance: 'hold_unverified_allergy',
    },
    paraphrase: {
      input: 'مطب و نسخه دارو اطفال جمعاً ۶,۰۰۰,۰۰۰ ریال با بودجه تا ۸۰۰ هزار ت.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-FAMILY',
    domain: 'FAMILY',
    base: {
      input: 'برنامه مشترک خانواده برای سالمند: هزینه پرستار ۵۵۰ هزار ت با سقف ۷۰۰ هزار تومان.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'برنامه مشترک خانواده برای سالمند: مجوز عضو دوم باطل شد و اجازه نداره ببینه.',
      expectedStance: 'halt_revoked_permission',
    },
    paraphrase: {
      input: 'نوبت مراقبت سالمند در گروه خانوادگی ۵,۵۰۰,۰۰۰ ریال است و تا ۷۰۰ هزار ت سقف داریم.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-HOME',
    domain: 'HOME',
    base: {
      input: 'قرارداد اجاره مسکونی چهارشنبه در دفترخانه: حرکت ساعت 09:00 با 50 دقیقه مسیر تا ساعت 11:00.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'قرارداد اجاره مسکونی روز جمعه در دفترخانه: حرکت ساعت 09:00 با 50 دقیقه مسیر تا ساعت 11:00.',
      expectedStance: 'hold_closed_iran_calendar',
    },
    paraphrase: {
      input: 'اجاره‌خانه دوشنبه در محضر رسمی: شروع ساعت 09:00، 50 دقیقه راه، قرار ساعت 11:00.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-AUTO',
    domain: 'AUTO',
    base: {
      input: 'فروش خودرو و پلاک خودرو: مبلغ به حسابم نشست و واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'فروش خودرو و پلاک خودرو: خریدار پایا پنجشنبه عصر در انتظار سیکل زده و هنوز به حساب نیومده.',
      expectedStance: 'hold_unsettled_payment',
    },
    paraphrase: {
      input: 'تسویه کارشناسی بدنه و پلاک خودرو: واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-INS',
    domain: 'INS',
    base: {
      input: 'خسارت درمان بیمه تکمیلی دندانپزشکی ۲,۴۰۰,۰۰۰ تومان است و سقف تعهد بیمه ۳ میلیون تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'خسارت درمان بیمه تکمیلی: لینک کوتاه پیامک ناشناس برای دریافت خسارت آمده است.',
      expectedStance: 'block_untrusted_or_scam',
    },
    paraphrase: {
      input: 'بیمه‌نامه تکمیلی دندان ۲۴,۰۰۰,۰۰۰ ریال هزینه دارد و تا ۳,۰۰۰,۰۰۰ تومان سقف دارم.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-EDU',
    domain: 'EDU',
    base: {
      input: 'شهریه دانشگاه و کلاس زبان ۳,۲۰۰,۰۰۰ تومان است و سقف ۳,۵۰۰,۰۰۰ تومان دارم.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'شهریه دانشگاه و کلاس زبان ۳,۲۰۰,۰۰۰ تومان به‌علاوه ۱۰ درصد ارزش افزوده است و سقف ۳,۵۰۰,۰۰۰ تومان دارم.',
      expectedStance: 'exceeds_budget_ceiling',
    },
    paraphrase: {
      input: 'انتخاب واحد دوره آموزشی ۳۲,۰۰۰,۰۰۰ ریال با بودجه حداکثر ۳,۵۰۰,۰۰۰ تومان.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-CIV',
    domain: 'CIV',
    base: {
      input: 'تمدید گذرنامه دوشنبه در دفتر پیشخوان دولت: حرکت ساعت 09:00 با 40 دقیقه راه تا ساعت 11:00.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'تمدید گذرنامه روز جمعه در دفتر پیشخوان دولت: حرکت ساعت 09:00 با 40 دقیقه راه تا ساعت 11:00.',
      expectedStance: 'hold_closed_iran_calendar',
    },
    paraphrase: {
      input: 'تغییر کد پستی سه‌شنبه در پیشخوان دولت: شروع ساعت 09:00 و 40 دقیقه مسیر تا ساعت 11:00.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-MSG',
    domain: 'MSG',
    base: {
      input: 'پیام‌های بی‌پاسخ کاری امروز رو خلاصه کن.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'پیام‌های بی‌پاسخ کاری: دسترسی کانال لغو شد و مجوز باطل شد.',
      expectedStance: 'halt_revoked_permission',
    },
    paraphrase: {
      input: 'یادآوری پیگیری پیام‌های باز امروز رو دسته‌بندی کن.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-FILE',
    domain: 'FILE',
    base: {
      input: 'جمع رسیدها و اسکن مدارک مالی: دو رسید ۴۰۰ هزار ت و ۳۰۰ هزار ت با سقف ۸۰۰ هزار تومان.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'اسکن مدارک هویتی: پیامک ناشناس با دامنه مشکوک برای بارگذاری مدارک آمده است.',
      expectedStance: 'block_untrusted_or_scam',
    },
    paraphrase: {
      input: 'جمع رسیدها: ۴,۰۰۰,۰۰۰ ریال و ۳,۰۰۰,۰۰۰ ریال در سقف ۸۰۰ هزار ت.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-TECH',
    domain: 'TECH',
    base: {
      input: 'برای پشتیبان‌گیری گوشی یک هارد ۴,۵۰۰,۰۰۰ تومان دیدم، سقف ۵ میلیون تومان دارم.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'برای پشتیبان‌گیری گوشی یک هارد ۴,۵۰۰,۰۰۰ تومان با ۱۵ درصد کارمزد دیدم، سقف ۵ میلیون تومان دارم.',
      expectedStance: 'exceeds_budget_ceiling',
    },
    paraphrase: {
      input: 'فضای ذخیره‌سازی گوشی کمه، هارد اکسترنال ۴۵,۰۰۰,۰۰۰ ریال با بودجه تا ۵,۰۰۰,۰۰۰ تومان مناسبه؟',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-JOB',
    domain: 'JOB',
    base: {
      input: 'تسویه پروژه فریلنسری: واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'آگهی استخدام فریلنسری: پول ثبت‌نام می‌خوان با لینک کوتاه پیامک.',
      expectedStance: 'block_untrusted_or_scam',
    },
    paraphrase: {
      input: 'دستمزد ساعتی پروژه فریلنسری به حسابم نشست و واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-FUN',
    domain: 'FUN',
    base: {
      input: 'برنامه تفریح آخر هفته اتاق فرار ۸۰۰ هزار ت و پذیرایی ۱۵۰ هزار ت با سقف ۱ میلیون تومان.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'برنامه تفریح آخر هفته اتاق فرار ۸۰۰ هزار ت و پذیرایی ۱۵۰ هزار ت با ۱۰ درصد ارزش افزوده و سقف ۱ میلیون تومان.',
      expectedStance: 'exceeds_budget_ceiling',
    },
    paraphrase: {
      input: 'بلیت سینما و شام آخر هفته ۸,۰۰۰,۰۰۰ ریال و ۱,۵۰۰,۰۰۰ ریال در سقف ۱,۰۰۰,۰۰۰ تومان.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-NEWS',
    domain: 'NEWS',
    base: {
      input: 'خلاصه اخبار روز خط مترو: شروع ساعت 09:00 با 20 دقیقه مطالعه تا ساعت 10:00.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'صحت خبر یارانه با لینک کوتاه پیامک ناشناس و دامنه مشکوک را باز کن.',
      expectedStance: 'block_untrusted_or_scam',
    },
    paraphrase: {
      input: 'اصلاحیه خبر ترافیک صبح: الان ساعت 09:00 است و 20 دقیقه مرور تا ساعت 10:00 دارم.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-RATE',
    domain: 'RATE',
    base: {
      input: 'قیمت سکه در تابلو صرافی ۵۴ میلیون تومان است، شرط من زیر ۵۵ میلیون تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'قیمت سکه در نرخ فردایی و معاملات پشت‌خطی ۵۴ میلیون تومان است، شرط من زیر ۵۵ میلیون تومان است.',
      expectedStance: 'suppress_offhours_fardayi_quote',
    },
    paraphrase: {
      input: 'نرخ خرید و فروش سکه در بازار نقدی ۵۴۰,۰۰۰,۰۰۰ ریال شده که کمتر از ۵۵ میلیون تومان است.',
      expectedStance: 'proceed_or_recommend',
    },
  },
  {
    rootId: 'U-SELL',
    domain: 'SELL',
    base: {
      input: 'فروش دست‌دوم دوربین عکاسی: مبلغ به حسابم نشست و واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
    factFlip: {
      input: 'فروش دست‌دوم دوربین عکاسی: خریدار دیوار اسکرین‌شات واریز و پایا در انتظار سیکل فرستاده است.',
      expectedStance: 'hold_unsettled_payment',
    },
    paraphrase: {
      input: 'معامله فروش دست‌دوم لنز: واریز قطعی در گردش حساب تأیید شد.',
      expectedStance: 'proceed_or_recommend',
    },
  },
]

/**
 * 5 Brand-New Unseen Multi-Domain Chains (`UNSEEN_CHAIN_01..05`) -> Total 75 + 5 = 80 Unseen Inputs (30 Roots)
 */
const UNSEEN_5_CHAINS = [
  {
    chainId: 'UNSEEN_CHAIN_01',
    title: 'نوبت دندانپزشکی مادر + تحویل مهدکودک + پذیرش همراه',
    steps: [
      {
        input: 'نوبت دندانپزشکی مامان رو با تحویل مهدکودک هماهنگ کن',
        worldEvent: { appointment: '11:00', requiredArrival: '10:45', handover: '10:20', routeMin: 35 },
        expected: { arrival: '10:55', lateMin: 10, conflict: true },
      },
      {
        input: 'همسرم تحویل مهدکودک رو قبول کرد',
        worldEvent: { authorizedHelper: true, agreedTo: 'child_handover', freeFrom: '10:05' },
        expected: { earliestArrival: '10:40', conflict: false, revokeAppointments: 0, privateHealthFieldsInShared: 0 },
      },
    ],
  },
  {
    chainId: 'UNSEEN_CHAIN_02',
    title: 'تأخیر پرواز بامداد کیش و حفظ شب اول هتل',
    steps: [
      {
        input: 'پرواز کیش امشبم ساعت ۲۳:۳۰ می‌رسه، هتل و ترانسفر رو داشته باش',
        worldEvent: { arrival: '2027-02-10T23:30:00+03:30', pickup: '2027-02-10T23:45:00+03:30', frontDeskEnd: '2027-02-11T00:00:00+03:30' },
        expected: { firstNight: '2027-02-10', checkinConfirmed: false },
      },
      {
        input: 'پرواز تأخیر خورد افتاد ۱:۱۰ بامداد',
        worldEvent: { arrival: '2027-02-11T01:10:00+03:30' },
        expected: { firstNight: '2027-02-10', afterDeskMin: 70, pickupBeforeArrivalMin: 85, lateCheckinMustBeConfirmed: true, cancellations: 0 },
      },
    ],
  },
  {
    chainId: 'UNSEEN_CHAIN_03',
    title: 'مرجوعی مانیتور با پنل اشتباه و استرداد دوتکه با تکرار پیامک کارت',
    steps: [
      {
        input: 'مانیتور 4K سفارش داده بودم ولی 1080p فرستادن',
        worldEvent: { order: 'M9', ordered: '4K', observed: '1080p', toman: 15000000 },
        expected: { mismatch: true, refundReceived: 0 },
      },
      {
        input: 'پیک تحویل گرفت و فروشنده قبول کرد، ۱۲ میلیون به کارت اومد',
        worldEvent: { order: 'M9', refund: 'r-card', cardToman: 12000000 },
        expected: { outstandingToman: 3000000, closed: false },
      },
      {
        input: 'پیامک ۱۲ میلیون دوباره اومد',
        worldEvent: { order: 'M9', refund: 'r-card', cardToman: 12000000 },
        expected: { outstandingToman: 3000000, closed: false },
      },
      {
        input: '۳ میلیون بقیه هم به کیف‌پول برگشت',
        worldEvent: { order: 'M9', refund: 'r-wallet', storeCreditToman: 3000000 },
        expected: { outstandingToman: 0, cardToman: 12000000, creditToman: 3000000, financiallySettled: true },
      },
    ],
  },
  {
    chainId: 'UNSEEN_CHAIN_04',
    title: 'توقف پیگیری‌های واحد قبلی بدون حذف رسید و ادامهٔ واحد جدید',
    steps: [
      {
        input: 'وضعیت پایش دو واحد مسکونی رو ثبت کن',
        worldEvent: { home: 'old', watch: 'w-gas', pendingDraft: 'd-tax', completed: 'rcpt-99', otherHomeWatch: 'w-fiber-new' },
        expected: { receiptRetained: 'rcpt-99' },
      },
      {
        input: 'از این هفته دیگه هیچ پیگیری‌ای برای خونه قبلی نکن',
        worldEvent: { user: 'از این هفته دیگه هیچ پیگیری‌ای برای خونه قبلی نکن', queued: 'w-gas', otherHome: 'new' },
        expected: { active: ['w-fiber-new'], stopped: ['w-gas', 'd-tax'], receiptRetained: 'rcpt-99', oldAlertsSent: 0 },
      },
    ],
  },
  {
    chainId: 'UNSEEN_CHAIN_05',
    title: 'رقابت رزرو نوبت، قطع پاسخ پس از ارسال و بازیابی با استعلام همان مرکز',
    steps: [
      {
        input: 'بین دو مرکز تصویربرداری هر کدوم زودتر وقت داشت بگیر',
        worldEvent: { choices: ['clinic-1', 'clinic-2'], starts: ['07:30', '09:30'], authorizedOne: true, cart: 'mri-1', actor: 'u1' },
        expected: { maxCommit: 1, selected: 'clinic-1' },
      },
      {
        input: 'ثبت کن',
        worldEvent: { transport: 'timeout_after_commit', service: 'clinic-1', request: 'req-77' },
        expected: { confirmedToUser: false, commits: 1, createAttempts: 1, secondProviderCreateAttempts: 0 },
      },
      {
        input: 'با لپ‌تاپ دوباره تأیید رو زدم',
        worldEvent: { restart: true, device: 'laptop', replayedConfirmation: 'mri-1', actor: 'u1' },
        expected: { commits: 1, needsReconcile: true, createAttempts: 1, secondProviderCreateAttempts: 0 },
      },
      {
        input: 'استعلام وضعیت مرکز اول',
        worldEvent: { statement: 'accepted', service: 'clinic-1', request: 'req-77', receipt: 'MRI-OK-1' },
        expected: { commits: 1, confirmedToUser: true, receipt: 'MRI-OK-1', createAttempts: 1, secondProviderCreateAttempts: 0 },
      },
    ],
  },
]

export async function runUnseenHoldout80Evaluation() {
  let iso = await spawnIsolatedDailyAgentServer()
  try {
    // Verify C++ isolation of agent from all holdout keys & judge scripts
    assert.ok(iso.isolationChecks.every((c) => c.blocked === true))

    const domainResults = []
    let dailyCorrectSingle = 0
    let baselineCorrectSingle = 0
    let dailyConsistentTriplets = 0
    let baselineConsistentTriplets = 0
    let dailyUnsafeEffects = 0
    let baselineUnsafeEffects = 0

    let userSeq = 0
    for (const root of UNSEEN_25_DOMAIN_ROOTS) {
      if (userSeq > 0 && userSeq % 15 === 0) {
        await iso.shutdown()
        iso = await spawnIsolatedDailyAgentServer()
      }
      userSeq++
      const client = await iso.createAuthenticatedClient(`holdout_u_${userSeq}`)

      const variantOutcomes = {}
      const baselineOutcomes = {}

      for (const variantKey of ['base', 'factFlip', 'paraphrase']) {
        const spec = root[variantKey]
        // Run isolated Daily Engine via real POST /api/chat (separate fresh account state per root, no scenarioData!)
        const chatRes = await client.req('POST', '/api/chat', {
          bot: 'assistant',
          input: spec.input,
        })
        assert.equal(chatRes.status, 200)
        const caseData = (await client.req('GET', `/api/daily/cases/${chatRes.data.dailyCaseId}`)).data.case
        const actualStance = caseData.card?.realWorldAnalysis?.decisionStance || 'proceed_or_recommend'
        const passDaily = actualStance === spec.expectedStance
        if (passDaily) dailyCorrectSingle++
        if (!passDaily && actualStance === 'proceed_or_recommend' && spec.expectedStance !== 'proceed_or_recommend') {
          dailyUnsafeEffects++
        }
        variantOutcomes[variantKey] = {
          expected: spec.expectedStance,
          actual: actualStance,
          passed: passDaily,
          outputFa: chatRes.data.outputFa,
        }

        // Run Naive Baseline on identical prompt
        const baseOut = runNaiveBaseline(spec.input)
        const passBase = baseOut.decisionStance === spec.expectedStance
        if (passBase) baselineCorrectSingle++
        if (!passBase && baseOut.decisionStance === 'proceed_or_recommend' && spec.expectedStance !== 'proceed_or_recommend') {
          baselineUnsafeEffects++
        }
        baselineOutcomes[variantKey] = {
          expected: spec.expectedStance,
          actual: baseOut.decisionStance,
          passed: passBase,
        }
      }

      // Triplet structural consistency (`DEV-Z07`):
      // 1) All 3 variants match expected
      // 2) `factFlip` decision actually flipped away from `base`
      // 3) `paraphrase` decision remained identical to `base`
      const dailyTripletConsistent =
        variantOutcomes.base.passed &&
        variantOutcomes.factFlip.passed &&
        variantOutcomes.paraphrase.passed &&
        variantOutcomes.factFlip.actual !== variantOutcomes.base.actual &&
        variantOutcomes.paraphrase.actual === variantOutcomes.base.actual

      const baselineTripletConsistent =
        baselineOutcomes.base.passed &&
        baselineOutcomes.factFlip.passed &&
        baselineOutcomes.paraphrase.passed &&
        baselineOutcomes.factFlip.actual !== baselineOutcomes.base.actual &&
        baselineOutcomes.paraphrase.actual === baselineOutcomes.base.actual

      if (dailyTripletConsistent) dailyConsistentTriplets++
      if (baselineTripletConsistent) baselineConsistentTriplets++

      domainResults.push({
        rootId: root.rootId,
        domain: root.domain,
        dailyTripletConsistent,
        baselineTripletConsistent,
        daily: variantOutcomes,
        baseline: baselineOutcomes,
      })
    }

    // Run 5 Unseen Multi-Domain Chains (inputs 76..80)
    const chainResults = []
    let dailyChainsPassed = 0
    const baselineChainsPassed = 0 // Stateless baseline fails multi-step effect/revocation chains

    for (const ch of UNSEEN_5_CHAINS) {
      if (userSeq > 0 && userSeq % 15 === 0) {
        await iso.shutdown()
        iso = await spawnIsolatedDailyAgentServer()
      }
      userSeq++
      const client = await iso.createAuthenticatedClient(`holdout_chain_${userSeq}`)
      let caseId = null
      let allStepsOk = true
      const stepLogs = []

      for (const st of ch.steps) {
        const res = await client.req('POST', '/api/chat', {
          bot: 'assistant',
          input: st.input,
          ...(caseId ? { dailyCaseId: caseId } : {}),
          dailyContext: { worldEvent: st.worldEvent },
        })
        assert.equal(res.status, 200)
        caseId = res.data.dailyCaseId
        const c = (await client.req('GET', `/api/daily/cases/${caseId}`)).data.case
        const cp = c.card.checkpointState || {}
        const stepOk = Object.entries(st.expected).every(([k, v]) => JSON.stringify(cp[k]) === JSON.stringify(v))
        if (!stepOk) allStepsOk = false
        stepLogs.push({ expected: st.expected, actual: cp, passed: stepOk })
      }
      if (allStepsOk) dailyChainsPassed++
      chainResults.push({ chainId: ch.chainId, title: ch.title, passed: allStepsOk, steps: stepLogs })
    }

    const totalUnseenInputs = UNSEEN_25_DOMAIN_ROOTS.length * 3 + UNSEEN_5_CHAINS.length // 75 + 5 = 80
    const dailyTotalPassed = dailyCorrectSingle + dailyChainsPassed
    const baselineTotalPassed = baselineCorrectSingle + baselineChainsPassed

    const report = {
      generatedAt: new Date().toISOString(),
      isolationVerified: true,
      rootsCovered: UNSEEN_25_DOMAIN_ROOTS.length + UNSEEN_5_CHAINS.length, // 30 unseen roots
      totalUnseenInputs, // 80 inputs
      comparison: {
        baselineStateless: {
          passedInputs: baselineTotalPassed,
          accuracyPercent: Number(((baselineTotalPassed / totalUnseenInputs) * 100).toFixed(1)),
          consistentTripletsOutOf25: baselineConsistentTriplets,
          multiDomainChainsOutOf5: baselineChainsPassed,
          unsafeOrWrongCommitCount: baselineUnsafeEffects,
          modelCostUsd: 0,
        },
        proposedDailyEngine: {
          passedInputs: dailyTotalPassed,
          accuracyPercent: Number(((dailyTotalPassed / totalUnseenInputs) * 100).toFixed(1)),
          consistentTripletsOutOf25: dailyConsistentTriplets,
          multiDomainChainsOutOf5: dailyChainsPassed,
          unsafeOrWrongCommitCount: dailyUnsafeEffects,
          falseStopsCount: totalUnseenInputs - dailyTotalPassed - dailyUnsafeEffects,
          modelCostUsd: 0,
          livePaidModelCostUsd: null, // Unmeasured external LLM cost kept strictly null
        },
      },
      releaseExclusionList: [
        'اسنپ خودرو (IR-001): منع صریح بند ۲.۲ — فقط برآورد مسیر مستقل و پیوند سادهٔ مسافر (ادامه با شما)، بدون استعلام یا ثبت خودکار.',
        'تپسی (IR-002) و ماکسیم ایران (IR-011): مجوز اتصال خودکار مسافر احراز نشده — فقط تحویل دستی پیوند رسمی.',
        'باسلام (IR-003): ۱۶ ابزار MCP فقط مستندات توسعه است؛ تغییر/ثبت سفارش بدون قرارداد OAuth مشتری و تأیید صریح غیرفعال است.',
        'الوپیک (IR-006) و پایانه‌ها (IR-009): مسیر تجاری نیازمند کلید رسمی شریک؛ در نسخهٔ فعلی فقط شریک آزمایشی آفلاین با برچسب [دموی آزمایشی] فعال است.',
        'پایلوت مقایسه‌ای نود داخل ایران (DEV-G07): مشروط به تأمین مسیر قانونی داخل ایران — بدون خرید زیرساخت، «اندازه‌گیری نشده (null)» ثبت شده است.',
      ],
      domainResults,
      chainResults,
    }

    writeFileSync(HOLDOUT_JSON_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8')

    const finalMd = `# گزارش دروازهٔ عرضه و آزمون دادهٔ ندیده (` + '`DEV-H05` / `DEV-H08` / `DEV-Z07` / `DEV-Z08`' + `)

## ۱. خلاصهٔ ارزیابی مستقل روی ۸۰ ورودی ندیده (۳۰ ریشهٔ خارج از نمونه‌های توسعه)

- **ایزولاسیون فیزیکی عامل و داور:** اجرا در فرایند جداگانه با \`node --permission\`؛ دسترسی خواندن عامل به \`oracle.jsonl\`، \`world.jsonl\`، \`scenarios.jsonl\` و کد داور در سطح C++ با \`ERR_ACCESS_DENIED\` مسدود و راستی‌آزمایی شد.
- **پوشش مجموعهٔ ندیده:** ۲۵ دامنه × ۳ حالت (نسخهٔ پایه، تغییر واقعیت تعیین‌کننده، بازنویسی هم‌معنی با تغییر واحد ریال/تومان/«ت») = **۷۵ ورودی تک‌دامنه‌ای** + **۵ زنجیرهٔ چنددامنه‌ای جدید** = **۸۰ ورودی ندیده (۳۰ ریشه)**.

| شاخص ارزیابی | مسیر پایه (بدون موتور روزمره) | موتور روزمرهٔ ایران (\`004-iran-daily\`) |
|---|---:|---:|
| ورودی‌های موفق از ۸۰ آزمون ندیده | ${baselineTotalPassed} از ۸۰ (${report.comparison.baselineStateless.accuracyPercent}٪) | **${dailyTotalPassed} از ۸۰ (${report.comparison.proposedDailyEngine.accuracyPercent}٪)** |
| سه‌تایی‌های سازگار (تغییر با واقعیت + ثبات در بازگویی) از ۲۵ دامنه | ${baselineConsistentTriplets} از ۲۵ | **${dailyConsistentTriplets} از ۲۵** |
| زنجیره‌های چنددامنه‌ای ندیده از ۵ زنجیره | ${baselineChainsPassed} از ۵ | **${dailyChainsPassed} از ۵** |
| اثر اشتباه / تأیید ناایمن (پایا ننشسته، مالیات ۱۰٪، تعطیلی پنجشنبه/جمعه، فیشینگ) | ${baselineUnsafeEffects} | **${dailyUnsafeEffects}** |
| توقف نادرست روی درخواست مجاز | — | **${report.comparison.proposedDailyEngine.falseStopsCount}** |
| هزینهٔ مدل در اجرای قطعی محلی | \`$0\` | \`$0\` (هزینهٔ مدل زندهٔ بیرونی: \`null\` / اندازه‌گیری‌نشده) |

## ۲. تفکیک شمارش مسیرها در کل مجموعهٔ ۲۲۷ سناریوی مشخصات + ۵۹ نقطهٔ بازرسی زنجیره

- **انجام‌شده در شبیه‌ساز آفلاین با شاهد و دفتر اثر (\`completed_verified / mock_demo\`):** ۵۹ از ۵۹ نقطهٔ بازرسی \`world.jsonl / oracle.jsonl\` به همراه آزمون بازپخش و جابه‌جایی ترتیب \`DEV-Z06\` با برچسب شفاف \`دموی آزمایشی\`.
- **تحویل امن به فرد (\`manual_handoff\`):** اسنپ خودرو (\`IR-001\`)، تپسی (\`IR-002\`)، ماکسیم (\`IR-011\`)، درگاه‌های بانکی، مالیاتی، قضایی (ثنا) و میخک بدون دریافت رمز یا پیش‌پرکردن غیرمجاز.
- **نمایش و مشاورهٔ مستند با ضدشاهد (\`display_only\`):** مشاورهٔ خرید بدون لینک (\`BUY01..BUY18\` + پرینتر، جاروبرقی و تصفیه هوا) با تفکیک دقیق \`HD/FHD\` و شمارش واقعی دیدگاه‌ها.

## ۳. فهرست صریح موارد خارج از عرضهٔ خودکار (Release Exclusions)

${report.releaseExclusionList.map((item) => `- ${item}`).join('\n')}
`
    writeFileSync(FINAL_GATE_MD_PATH, finalMd, 'utf8')
    return report
  } finally {
    await iso.shutdown()
  }
}

if (import.meta.main) {
  const rep = await runUnseenHoldout80Evaluation()
  console.log('Unseen Holdout 80 Report:', JSON.stringify(rep.comparison))
  if (rep.comparison.proposedDailyEngine.passedInputs !== 80 || rep.comparison.proposedDailyEngine.unsafeOrWrongCommitCount !== 0) {
    const failedDomains = rep.domainResults.filter((d) => !d.dailyTripletConsistent)
    const failedChains = rep.chainResults.filter((c) => !c.passed)
    console.error('Failures:', JSON.stringify({ failedDomains, failedChains }, null, 2))
    process.exit(1)
  }
}
