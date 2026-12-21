# مدل داده و ناورداها

نام‌ها مفهومی‌اند. پیش از اضافه کردن جدول، هم‌ارزی با store، routines، trust و effects را بررسی کن. تاریخچهٔ گفت‌وگو نمای کار است. قطع یا حذف چت نباید به اجرای ناشناختهٔ بعدی یا از دست رفتن رسید منجر شود. هنگام حذف چت، وضعیت برنامه‌های ماندگار را نمایش بده و امکان توقف بده. ارسال‌های وابسته به تأیید همان چت با حذف آن معلق می‌شوند.

| موجودیت | فیلدهای پایه و قیدها |
|---|---|
| Workspace / Principal | tenantId, uid, workspaceId, role, timezone, locale, policyVersion. هر دسترسی از نشست احراز شود. نقش مدیر همراه به‌تنهایی دسترسی کانال یا صندوق دیگران نیست |
| ManagerGoal | goalId, owner, sourceTurnId, objective, exclusions, requestedEnvironment, parentGoal, version, status, nextStep, dueAt, budget. تغییر دستور با شرط نسخه |
| Recipe | vendor, installationClass, version, officialDocs, reviewedAt, reviewDue, authModes, supportedOperations, sideEffects, tests, assurance, allowedHosts. روش خصوصی به tenant محدود است |
| Connection | owner, workspace, recipeVersion, instanceBase, environmentId, remoteAccountId, actorKind, profileRef, credentialRef, generation, lastVerified, state. در یک دامنه دو حساب با پروفایل متفاوت مجازند |
| LoginAttempt | attemptId, owner, connectionGeneration, goalVersion, allowedOrigins, frameBinding, expires, consumed. فقط اشاره‌گر امن به state، فاقد رمز و OTP |
| CapabilityProof | connectionGeneration, operation, resourceId, evidenceRef, observedAt, validUntil, coverage, outcome. دسترسی مشاهده و اجازهٔ ارسال جدا |
| SourceCursor / Event | connection, resource, cursor, watermark, window, gap, providerEventId, objectId, version, observedAt, tombstone. درج تکراری بی‌اثر، حذف شناخته‌شده بر نسخهٔ کهنه غالب است |
| Evidence | source, remoteId, revision, safeLink, effectiveTime, capturedAt, scope, classification, audience, freshness, retention, relation. ترجیح با اشاره‌گر و گزیدهٔ حداقلی |
| PersonMap / WorkItem | شناسهٔ فرد در هر سازمان و سرویس، پیوند تأییدشده و قابل لغو. مورد پیگیری با owner, beneficiary, due, sourceOfTruth, evidenceIds, dependsOn, waitingOn, status, conflict, lastChange |
| Decision / Metric / Advice | مفهوم، نسخهٔ تعریف، مرجع، محاسبه، بازه، confidenceBasis, counterEvidence, recommendedAction, reviewAt, supersedes, feedback. اصلاح به‌جای پاک کردن منشأ |
| Routine / Occurrence | ruleId, revision, owner, schedule, timezone, nextAt, grace, leaseUntil, runKey, triggerId, freshnessLimits, currentState. unique روی قانون و نوبت منطقی، نسخهٔ جدید نوبت قبلی را دوباره صادر نمی‌کند |
| Draft / Grant | senderId, targetIds, thread, contentDigest یا templateVersion با allowlist فیلدها، sourceRevisions, audiencePolicy, grantType, limits, expires, revokedAt. نسخه و generation اجباری |
| Effect / Receipt | effectId, runKey, actionIndex, destination, idempotencyKey, dispatchState, providerObjectId, verifiedAt, reconciliationStatus. کنترل یکتایی روی اثر منطقی مستقل از retry |
| Audit / Cost | correlationId, owner, eventKind, resultCode, timing, budgetDelta, modelRoute, version, redactedReason. بدون متن خصوصی یا نام قابل شناسایی در telemetry کلی |

## وضعیت‌ها

- هدف از دریافت به ارزیابی، نیاز به انتخاب یا ورود، آماده، در حال اجرا، منتظر تأیید و نتیجهٔ کامل، جزئی، مسدود یا لغوشده می‌رسد. callback فقط نسخهٔ هنوز معتبر را ادامه می‌دهد. حذف یا لغو در تمام مسیرها بررسی می‌شود.
- اتصال از نامزد به مقصد تأییدشده، احراز هویت، آزمون قابلیت و فعال‌ یا محدود می‌رود. اختلال شبکه، پایان نشست و ممنوعیت دسترسی تشخیص جدا دارند. تعویض حساب یا ابطال generation را افزایش می‌دهد و همهٔ اثبات‌های قبلی، cache و مجوزهای وابسته را بی‌اعتبار می‌کند.
- نوبت با تراکنش در صف ثبت می‌شود. worker با lease و fencing token مالک موقت است. worker قدیمی پس از پایان lease حق اعزام ندارد. بعد از شروع I/O هر شک باید با بازرسی مقصد رفع شود، صرف پایان lease مجوز تکرار نیست.
- دفتر موجود از planned به executing و سپس verified، failed، retryable_failed یا unknown_delivery می‌رود. retry فقط با دلیل قطعی عدم اعمال و در حد زمان و تعداد مجاز. موفقیت مبهم HTTP یا قطع بعد از ثبت، ابتدا با شناسهٔ قابل تطبیق بررسی شود. نبود نتیجه در جست‌وجوی ناتمام، دلیل عدم ثبت نیست.
- محدودیت روی خود پایگاه، بررسی دامنه در هر خواندن و آزمون جداسازی در همهٔ لایه‌ها لازم است. FK منطقی از یک فضای کاری به منبع دیگر با شناسهٔ حدس‌زده ممنوع. پاک‌سازی دادهٔ مشتق، بردار، cache، صف و پشتیبان با سیاست حذف هم‌راستا باشد.

### یکتایی پاسخ در چند مسیر

برای پاسخ به یک درخواست علاوه بر کلید نوبت، یک رکورد مشترک با قید یکتا بر سازمان، هویت بیرونی فرستنده، نصب، مقصد و ریشه، شناسهٔ پایدار درخواست و هدف پاسخ لازم است. مسیر دستی داخل همراه، دو قانون هم‌پوشان، رویداد و زمان‌بند باید همان رکورد را در همان تراکنش رزرو کنند. شمارهٔ retry، نام قانون، هش متن یا تغییر حساب محلی ملاک ایجاد پاسخ تازه نیستند. پاسخ بعدی فقط برای درخواست جدید یا اقدام مستقلِ صریح پس از نمایش رسید قبلی. گزارش روزانه کلید نوبت خود را دارد. اگر همکار در برنامهٔ اصلی جواب داد، رشته را قبل از اعزام بازخوانی کن. در فاصلهٔ بازخوانی تا ثبت، نبود تراکنش یا idempotency در مقصد خطر رقابت بیرونی را باقی می‌گذارد. برای مواردی که این خطر پذیرفتنی نیست خروجی را به پیش‌نویس محدود کن.
