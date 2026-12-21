# مدل داده و ماشین حالت

تمام شناسه‌های خارجی opaque، زمان‌های ذخیره UTC، نمایش طبق منطقهٔ زمانی کاربر، هزینهٔ API عدد صحیح در یک‌میلیاردم دلار و نسخه‌ها صعودی باشند. tenant_id محدودهٔ سازمان یا فضای شخصی و owner_id صاحب داده است. هیچ‌یک از پارامتر ارسالی کاربر به‌تنهایی معتبر نیست. هر ارجاع فرزند باید به همان tenant و پروژهٔ مجاز برگردد. نرم‌افزار فعلی uid را دارد. ابتدا برای هر uid فضای شخصی مستقل بسازید.

## موجودیت‌ها

| موجودیت | فیلدهای کلیدی پیشنهادی | قاعده |
|---|---|---|
| Project و Membership | id، owner، name، aliases، sensitivity، allowed_regions، user، role، rev | نقش سرویس به‌تنهایی عضو مخزن نمی‌شود |
| SourceBinding | project، نوع، canonical_remote، installation، auth_ref، default_ref، permitted_paths | نام نمایشی کلید دسترسی نیست |
| Account | owner، provider، opaque_subject، profile، executor_scope، scopes، expiry، credential_ref، generation، last_verified، health | credential در vault مستقل. یک شناسهٔ مستعار به ازای هر پروفایل |
| Executor | owner، locality، version، capabilities، health، last_heartbeat، trust_level، public_identity، revoked_at | اعتبار دستگاه با اتصال شبکه متفاوت است |
| Workspace | project، executor، platform، image_digest، root_ref، security_policy، quota، lifecycle | یک محیط نوشتنی برای هر تلاش، کش کنترل‌شده مجزا |
| Snapshot و ManifestEntry | parent، repo، base_sha، digest، staged_delta، unstaged_delta، path، mode، kind، blob_ref، size، omitted_reason | کامل بودن قابل سنجش، اجسام immutable، نام فایل‌های حساس در گزارش عمومی نیایند |
| Run و RunRevision | id، project، owner، request_id، source، goal، deliverables، exclusions، revision، state، version، phase، deadline، budget_id، current_checkpoint، parent | یکتایی owner و request_id. حذف پیام، اجرای اصلی را حذف نمی‌کند |
| RunBinding | revision، account_ids و generation، executor، data_classes، policy_hash، snapshot_hash، delivery_target | immutable. تغییر مقید به revision تازه، با invalidation تأییدهای قبلی |
| RunLink | run، conversation، turn اختیاری، parent_run، issue، source_message | رابطهٔ چندبه‌چند. حذف پیام فقط پیوند را برمی‌دارد |
| Dependency | predecessor، successor، required_artifact، condition | بدون چرخه. رد گراف با چرخه قبل از رزرو پول |
| PreflightReceipt | revision، checks، object_refs، readiness، remote_only، verified_at، valid_until، blocked_by | تغییر هویت، policy، ورودی یا مقصد موجب ابطال است |
| Grant و Approval | principal، resource، action، audience، revision، digest، scope، expires، used_at، revoked_at | تأیید اثر خاص یک‌بارمصرف است. grant دوره‌ای سهمیه و انقضا دارد |
| Step و Attempt | run، revision، stage، step_key، attempt، input_digest، lease_owner، epoch، lease_until، heartbeat، next_try، output_ref | حداکثر یک اجارهٔ معتبر برای هر step. نتیجهٔ مجری قدیمی پذیرفته نشود |
| Checkpoint | run، revision، seq، source_digest، patch_tree، env_digest، test_spec، unfinished، event_cursor، verified_at | ابتدا بایت و صحت، سپس اشاره‌گر اتمی. state حافظهٔ مدل کافی نیست |
| Effect و Receipt | type، logical_key، target، expected_head، actor، approval_digest، status، remote_id، remote_url، response_hash | کلید یکتا در محدودهٔ مالک و مقصد. نتیجهٔ مبهم وارد تطبیق شود |
| Budget، Reservation و Usage | scope، kind، limit، hold، actual، currency، call_id، settlement_state | یک ثبت برای هر مصرف، رزرو قبل از تماس واقعی، عدم حذف رزرو نامعلوم |
| Evidence و Artifact | run، attempt، criterion، outcome، exit، tests، diff، log_ref، verified_sha، env_digest، checksum، retention | خواندن با ACL جاری. نتیجهٔ آزمون مربوط به نسخهٔ دیگر معتبر نیست |
| Event و Outbox | run، seq، event_id، kind، actor، time، rev، sanitized_body، delivery_key، attempts، next_try | کلید یکتای run و seq. انتشار پس از commit و مصرف تکرارپذیر |
| Trigger و Inbox | owner، external_id، source، filter_version، policy، timezone، window، event_digest، run | یک تحویل منبع یک بار پذیرفته می‌شود |
| ProjectFact و Recipe | scope، repo، compatibility، evidence، confidence، expires، deleted_at، verified_runs | دادهٔ مأخوذ از مخزن دستور دائمی نیست. حذف از نمایه و کش الزامی است |

ایندکس‌های ضروری روی owner/state/updated، state/next_try/priority، executor/lease_until، revision/dependency، provider/subject، run/seq، effect/status و زمان انقضا قرار گیرند. خواندن یک اجرای نامعتبر و اجرای متعلق به دیگری پاسخ یکسان داشته باشد. متن شخصی و شواهد خام در payload عمومی رویداد ذخیره نشوند.

## وضعیت‌های مجاز

state وضعیت اجرایی است. phase پیشرفت فنی مانند prepare، reproduce، implement، test، review، publish و monitor است. outcome حکم معیارهاست. delivery وضعیت تحویل بیرونی است. این چهار مقدار با هم یکی نیستند.

| وضعیت | گذارهای بعدی مجاز | شرط |
|---|---|---|
| draft | preflight، cancelled | ثبت هدف معتبر |
| preflight | awaiting_approval، queued، blocked، failed، cancelled | مجوز موجود یا پیشنهاد واضح. queued فقط با رسید معتبر |
| awaiting_approval | preflight، queued، cancelled، expired | تأیید دقیق، تغییر مشخصات یا رد |
| queued | running، paused، blocked، cancelled، expired | اجاره با اعتبارسنجی مجدد |
| running | queued، verifying، waiting_external، reconciling، pausing، blocked، cancelling، failed، expired | پس از checkpoint یا درخواست توقف |
| waiting_external | queued، verifying، blocked، reconciling، cancelling، expired | انتظار CI، callback یا زمان، بدون اشغال CPU |
| verifying | queued، ready، blocked، failed، cancelling، expired | شاهد هر معیار یا دستور اصلاح محدود |
| ready | delivering، completed، awaiting_approval، cancelled، expired | آمادهٔ تحویل، بدون ادعای تحویل بیرونی |
| delivering | waiting_external، reconciling، completed، blocked، cancelling، failed | اثر خارجی فقط با مجوز و رسید |
| reconciling | waiting_external، queued، completed، blocked، cancelled، failed، expired | هرگز ارسال مجدد بدون معلوم شدن وضعیت قبلی |
| pausing | paused، reconciling، cancelling | پایان گام امن یا خاتمهٔ مهار‌شده |
| paused، blocked | preflight، queued، cancelled، expired | رفع علت و مجوز معتبر. plan جدید بازبینی شود |
| cancelling | cancelled، reconciling | ابطال lease، توقف مجری و تعیین نتیجهٔ اثر آغازشده |
| completed، cancelled، expired، failed | بدون گذار | ادامه با اجرای فرزند و ارجاع به آخرین نسخه، بودجه و مجوز تازه |

در وضعیت‌های فعال، لغو بر درخواست جدید اولویت دارد. در پایان مهلت هیچ اثر تازه آغاز نشود. اثر در پرواز باید به reconciling برود و پایان مهلت به عنوان علت ثبت شود. پس از deadline فقط تطبیق خواندنی تا پایان مهلت تطبیق مجاز است. اگر عملیات قبل از مهلت کامل شده و رسید دیر رسیده، زمان هر دو جدا ثبت شود. در ابهام پایدار اثر unknown باقی می‌ماند و Run به expired می‌رود. رسید دیررس جدا به اثر اضافه می‌شود و اجازهٔ گام تازه یا تغییر وضعیت نهایی نمی‌دهد. از waiting_external برای وضعیت‌هایی مانند ساخت PR و انتظار CI استفاده شود. برای کارهای چندمرحله‌ای، completed فقط در صورت تحقق قرارداد صریح همان اجرا مجاز است. «گزارش تشخیص» می‌تواند تکمیل شود در حالی که «رفع خرابی» معیار آن نبوده است.

## ثبت و بازیابی

۱. هر فرمان یک request_id و expected_version دارد. تکرار با payload یکسان همان پاسخ را می‌دهد. استفادهٔ مجدد با دادهٔ متفاوت تعارض است. تغییر حالت، افزایش نسخه، رخداد و outbox در یک تراکنش کوتاه ثبت شوند.

۲. scheduler با مقایسهٔ نسخه، اجاره و epoch صعودی می‌گیرد. مقادیر آغازین پیشنهادی برای مجری سرور heartbeat هر ۱۰ ثانیه و lease چهل‌وپنج ثانیه است. فقط زمان هماهنگ‌کننده معتبر است. پس از انقضا ابتدا وقوع اثر و وضعیت حساب بررسی، بعد کار بی‌اثر به صف بازگردد. دو مجری قدیمی و جدید در آزمون رقابتی فقط یک رسید معتبر ایجاد کنند.

۳. قطع فرایند میان رزرو و پاسخ مدل به مصرف نامعلوم منجر می‌شود. در صورت وجود شناسهٔ ارائه‌دهنده، تطبیق بگیر. اگر تطبیق ممکن نیست، رزرو را نگه دار، وضعیت نامعلوم را نشان بده و از تکرار ضمنی تماس هزینه‌دار خودداری کن. امکان تأیید یک تلاش تازه با توضیح هزینهٔ احتمالی فراهم باشد.

۴. «مکث» تغییرات را در checkpoint نگه می‌دارد. «لغو» شروع کار تازه را می‌بندد. چیزی که پیش‌تر منتشر شده خودبه‌خود حذف نمی‌شود. «آرشیو» تنها نمایش را تغییر می‌دهد. حذف نهایی پروژه با فهرست اثر، مجوز مالک، خاتمهٔ کارهای فعال و برنامهٔ حذف انجام شود.

۵. پس از راه‌اندازی مجدد، migration، کنترل سازگاری و sweep اجاره‌ها انجام شود. برای دستورات فقط‌خواندنی retry محدود و برای اعمال خارجی بازخوانی مرجع انجام شود. reaper تنها محیطی را جمع کند که lease معتبر، ارجاع فعال یا نیاز بازیابی ندارد.
