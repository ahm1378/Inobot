# مدل داده و حدود اعتماد

نام‌ها پیشنهادی‌اند. ابتدا جدول‌ها و توابع موجود را بررسی کن و فقط دادهٔ گمشده را به‌صورت افزایشی و سازگار اضافه کن.

| رکورد | فیلدهای الزامی | قاعده |
|---|---|---|
| TurnScope | tenant, uid, bot, thread, turnId, parentId, ingress, requestId, revision | سرور می‌سازد. مالک، نشست و نقش از متن و مدل گرفته نمی‌شوند |
| IntentFrame | schemaVersion, speechActs, goals, constraints, references, openQuestions, evidenceIds, replyMode | هر هدف نوع نتیجه، موضوع، مجری، محل، موعد و شرط پایان دارد. چند هدف در یک نوبت ممکن است |
| Constraint | goalId, operation, polarity, targetRef, scope, expiresAt, originSpan, supersedes | «ارسال نکن» ممنوعیت ارسال است. حذف محدودیت فقط با اصلاح معتبر و بدون اعطای خودکار مجوز |
| EntityRef | scope, type, canonicalId, revision, alias, validFrom, validUntil, evidenceRef | ضمیر یا نام شباهت دارد. هویت از شناسهٔ معتبرِ متعلق به همین حساب تأیید می‌شود |
| Capability | ownerScope, operation, accountRef, deviceRef, availability, checkedAt, expiresAt, risk, policyVersion, schemaVersion | نصب، ورود، آمادهٔ اجرا و مجاز بودن چهار مقدار مستقل، شامل unknown |
| TaskNode | taskId, goalId, dependencyIds, revision, owner, executor, state, nextCheck, deadline, attempts, stopCause | قید جدید طرح وابسته را باطل می‌کند. گراف بدون چرخه و تناظر با وظیفهٔ موجود |
| Observation | id, scope, origin, observedAt, validUntil, sourceRef, version, status, excerptRef, privacy | نوع منبع شامل live، user_file، cached، synthetic و derived است. مشاهده با مقصد هم‌هویت باشد |
| Claim | subjectId, predicate, sign, value, unit, interval, confidenceClass, observationIds, calculationRef | ادعای مجهول، نبود داده و مقدار صفر متفاوت‌اند. مشاهدهٔ مشتق فقط روی زنجیرهٔ معتبر |
| Decision | frameId, selectedAction, reasonCode, proofNeeded, toolIds, estimatedCost, remainingLimit, parentVersion | بدون متن فکر یا رمز. تأیید معتبر به payload نهایی وابسته است |
| Attempt | goalId, stage, attemptId, traceId, modelRequested, modelUsed, tokenUsage, providerCost, auxiliaryCost, currency, rateVersion, latency, effectRef, status | هر تلاش یک حساب هزینه، بدون دو بار شمردن reservation و settlement |
| Correction | affectedRef, scope, expiresAt, previousVersion, patch, source, revocation | تغییر محلی، ترجیح پایدار و تجربهٔ موفق داده‌های جدا هستند. حذف به نمایه و صف برسد |

### گذار وضعیت

- پیام جدید → تفسیر → نیاز به سؤال، خواندن، تولید خروجی یا برنامهٔ عمل.
- پیش از اقدام → اختیار معتبر یا انتظار تأیید → در حال اجرا → شاهد کافی، شکست روشن یا اثر نامعلوم.
- اثر نامعلوم → فقط استعلام همان مرجع → تکمیل، شکست قطعی یا توقف قابل پیگیری. تا رفع ابهام مسیر دیگر متعهد نمی‌شود.
- هدف و نوبت چت وضعیت مستقل دارند. یک متن آماده ممکن است هدف نگارش را کامل کند ولی ارسال هنوز ممنوع یا منتظر بماند. یک پایش فعال برای هدف «پایش بساز» می‌تواند با رسید زمان‌بند کافی باشد اما وقوع شرط را اثبات نمی‌کند.
- اصلاح یا لغو با مقایسهٔ revision ذخیره شود. عملیات غیرقابل برگشتِ قبلی پاک نمی‌شود. به محض تغییر اختیار، خروجی دیررس نسخهٔ قبل فقط برای تطبیق ثبت می‌شود و اجازهٔ ارسال ندارد.

### نگهداری و مهاجرت

شناسهٔ کاربر آزمایش و شناسهٔ واقعی جدا. دامنهٔ پایگاه عملیاتی از دادهٔ ارزیابی مجزا. کلید کش شامل مالک، سازمان، نشست مجاز، نوع داده، نسخهٔ منبع و سیاست است. نمایشگر و حساب دوم نباید حتی عنوان خصوصی را ببینند. بازخوانی دادهٔ قدیمی بدون شناسهٔ معتبر با وضعیت unknown صورت گیرد. حذف و لغو در صف، کش، خلاصه، بازیابی، جست‌وجو و نتیجهٔ دیررس آزمون مستقل داشته باشند.
