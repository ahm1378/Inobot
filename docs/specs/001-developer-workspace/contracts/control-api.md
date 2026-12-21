# قرارداد API، فرمان و رویداد

این سند رفتار پیشنهادی را تعیین می‌کند. مسیرهای /api/dev/v1 جدیدند و در ممیزی فعلی موجود فرض نمی‌شوند. REST برای فرمان و snapshot و SSE برای رخدادهای خروجی کافی است. نشست تعاملی terminal یا مرورگر فقط کانال دوطرفهٔ مستقل با توکن یک‌بارمصرف و مالک مشخص دارد.

### قواعد مشترک

- شناسهٔ مالک از session معتبر، origin و مجوز منبع به دست می‌آید. اتصال عامل و وب‌هوک هویت مستقل دارند. ورودی strict، حداکثر اندازه، rate limit و سیاست خروجی اعمال شود. دادهٔ ناشناخته در فرمان اثرگذار رد شود.
- روی POST تغییردهنده، Idempotency-Key و روی تغییر رکورد موجود If-Match برای نسخهٔ مورد انتظار الزامی است. درخواست یکسان تکراری همان نتیجه را بدهد، نه charge یا کار دوم. پاسخ موفق شامل request_id، id، version، state، next_actions و آخرین cursor است.
- زمان‌بندی با timestamp شامل offset و نام IANA انجام شود. برای «فردا صبح» تنظیم شخصی را در کارت به زمان مطلق تبدیل کن. پیشنهاد اولیه ساعت ۸ زمان کاربر است. از کاربر بدون منطقهٔ زمانی در ابهام مؤثر سؤال شود.
- در endpointهای فهرست، فیلتر پروژه، محیط، صاحب مجاز، state و cursor وجود دارد. صفحه‌بندی اولیه ۳۰ و سقف ۱۰۰. دریافت log و artifact از مسیر مجوزدار جدا باشد.

### عملیات پیشنهادی در پیشوند بالا

| مسیر و متد | ورودی اصلی | نتیجه، اثر و پیش‌شرط |
|---|---|---|
| POST /intents | message_id، text، reply_to، active_project، selected_run، attachment_refs | intent، محدودیت‌های صریح، گزینه‌های معتبر، سؤال واحد در تعارض. بدون اثر |
| GET و POST /projects | دسترسی یا ثبت نام و policy | فهرست ACLدار یا Project مستقل |
| POST /projects/{p}/sources | connector، repo_id یا upload_id، ref، include | SourceBinding با نوع و دامنه، اعتبارسنجی اولیه |
| GET /connections و GET /executors | project، نوع قابلیت | فقط نمای مجاز، readiness و علت |
| POST /connections/login و GET /logins/{l} | provider، location، profile، scopes | جلسهٔ خصوصی کوتاه‌عمر، وضعیت و راهنمای رسمی |
| POST /logins/{l}/finish | callback یا ورودی محرمانهٔ همان جلسه | account_id، masked_subject، scopes، expiry. بدنه بدون log |
| POST /connections/{a}/probe یا /revoke | پروژه، قصد، تأیید لازم | health، تأثیر بر کارها یا رسید لغو |
| POST /projects/{p}/defaults | account_ids، executor، version | فقط کارهای تازه |
| POST /uploads و PUT /uploads/{u}/parts/{n} | manifest_digest، حجم و checksum | شناسه، فهرست بخش‌های لازم و تأیید قطعه |
| POST /uploads/{u}/seal | manifest، root_digest | snapshot_id یا فهرست قطعهٔ معیوب. هرگز اجرای کار نیست |
| POST /runs | project، goal، criteria، constraints، source، account_refs، target، limits، deadline، delivery | ۲۰۱ draft و شناسهٔ پایدار. اجرای خودکار فقط طبق grant موجود |
| POST /runs/{r}/preflight | revision و ارجاع به grant اولیه | ۲۰۲، فهرست check و blocker، readiness مستقل |
| GET /runs و GET /runs/{r} | cursor یا شناسه | inbox یا نمای کامل مجاز شامل phase، evidence، spend، blockers و allowed_actions |
| GET /runs/{r}/events | Last-Event-ID | بازپخش از seq بعدی، heartbeat، reset در انقضای cursor |
| POST /approvals/{a}/decide | grant_hash، revision، approve یا reject، expiry | رسید یکبارمصرف یا تعارض نسخه. پذیرش خارج از scope ممنوع |
| POST /runs/{r}/commands | kind، scope، reason، تغییرات و نسخه | status، pause، resume، steer، cancel، handover، retry_failed، extend، fork. اقدام هزینه‌دار نیازمند مجوز |
| POST /runs/{r}/sessions | terminal، viewer، takeover یا sign_in، executor، ttl | کانال نمایشی یا کنترل کاربر، انحصاری، حداقل دسترسی |
| GET /runs/{r}/diff، /checks، /usage، /artifacts | revision و cursor | نتایج مربوط به همان نسخه، unverified جدا |
| POST /runs/{r}/deliveries | kind، target، digest، expected_head، approval_ref | عملیات اثرگذار ۲۰۲ و effect_id |
| GET /effects/{e} | شناسه | pending، unknown، confirmed، rejected یا compensated با مدرک |
| POST /runs/{r}/feedback | outcome، تصحیح، دامنه و اجازهٔ حفظ | نسخهٔ پیشنهادی حافظه، بدون مجوز اجرای آینده |
| POST /triggers و POST /triggers/{t}/pause | منبع، فیلتر، زمان، پروژه، سقف و مجوز | پیش‌نمایش، dry run، فعال‌سازی یا توقف |
| POST /hooks/{provider}/{installation} | بدنهٔ خام و امضای سرویس | قبول پایدار، dedup و ۲۰۲. مجوز از rule، نه بدنهٔ درخواست |
| POST /runner/claim، /heartbeat، /checkpoint، /finish | هویت عامل، epoch و payload قرارداد اجرا | پاسخ حصارگذاری‌شده. نشست وب جایگزین هویت runner نیست |

نمونهٔ **قرارداد درخواست** با دادهٔ ساختگی برای تست کلاینت و سرور

```json
{
  "project":"project_demo",
  "goal":"درخواست تکراری نباید سفارش دوم بسازد",
  "criteria":["fresh_duplicate_test","concurrent_duplicate_test","existing_suite","draft_pr"],
  "constraints":["no_production","no_merge","independent_of_laptop"],
  "source":{"id":"source_demo","ref":"main","snapshot":"snap_demo"},
  "account_refs":{"git":"work_git","coding":"work_cloud"},
  "target":"hamrah_cloud",
  "limits":{"usd_nano":250000000,"model_calls":60,"wall_seconds":86400,"cpu_seconds":7200},
  "deadline":"2027-01-03T08:00:00+03:30",
  "delivery":"draft_pr"
}
```

این درخواست مجوز به همراه ندارد. پاسخ نخست draft است. نمونهٔ رخداد بعد از مستقل شدن کار

```json
{
  "id":"event_demo_17",
  "run_id":"run_demo",
  "seq":17,
  "revision":1,
  "type":"handover.confirmed",
  "occurred_at":"2027-01-02T18:35:10Z",
  "data":{"snapshot":"snap_demo","executor":"cloud_2","readiness":"independent","proof_ref":"proof_9"}
}
```

### رخدادها و خطاها

خانواده‌ها شامل run.created، preflight.updated، approval.requested، handover.confirmed، step.started، checkpoint.committed، usage.updated، run.blocked، instruction.applied، evidence.recorded، delivery.requested، effect.unknown، effect.reconciled، run.finished و notice.delivered هستند. رویداد آغاز یک effect برابر نتیجهٔ موفق آن نیست. ترتیب فقط در هر run تضمین می‌شود. کلاینت با gap یا cursor منقضی snapshot جاری را می‌گیرد و سپس از cursor جدید ادامه می‌دهد. رخداد تکراری دوباره نمایش داده نشود.

| خطا | پاسخ کاربر | مسیر بازیابی |
|---|---|---|
| ۴۰۱ auth_required | ورود لازم است | لینک خصوصی همان حساب |
| ۴۰۳ policy_denied یا ۴۰۴ not_found | دسترسی معتبر نیست یا مورد وجود ندارد | درخواست از صاحب مجاز، بدون افشای مورد غیرمجاز |
| ۴۰۹ stale_revision / account_changed | درخواست یا حساب عوض شده | خواندن نسخه و تأیید تازه |
| ۴۰۹ effect_unknown | نتیجهٔ ارسال هنوز روشن نیست | تطبیق با مقصد، دکمهٔ ارسال مجدد خاموش |
| ۴۱۳ snapshot_too_large | حجم مجاز کافی نیست | محدود کردن ورودی با اعلام پوشش یا مقصد بزرگ‌تر |
| ۴۲۲ missing_dependency / verification_failed | نام پیش‌شرط یا معیار ناموفق | اقدام مشخص، حفظ آخرین نسخه |
| ۴۲۹ budget_exhausted / capacity_busy | اتمام بودجه یا صف پر | تمدید با سقف مشخص یا زمان بررسی بعدی |
| ۵۰۳ provider_unavailable | سرویس موقتاً در دسترس نیست | backoff و بررسی اثر پرداختی پیشین |

پاسخ خطا شامل code، request_id، message، retryable، next_action و در صورت لزوم retry_at است. پیام فنی، credential، stack trace و diff خصوصی در اعلان عمومی نباشد. برای نسخهٔ قدیمی /api/chat و /api/history لینک run در کنار فیلدهای جاری بیاید. تمام endpointهای قبلی اجازهٔ لازم را در همان policy مرکزی بررسی کنند.
