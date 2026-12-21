# موجودیت‌ها، کلیدها و ماندگاری

مدل پیشنهادی از ذخیره‌ساز و صف فعلی استفاده می‌کند. برای هر مسیر ابتدا قابلیت موجود را پیدا و با تست مرز آن را ثابت کن. از کپی کامل زیرسامانهٔ مدیران اجتناب شود. ستون مالکِ معتبر از نشست استخراج می‌شود. کلید هر موجودیت خصوصی شامل مستأجر، فضای کاری و برند است. خواندن به نقش و مجوز منبع در زمان درخواست وابسته است.

| موجودیت | حداقل داده و قید |
|---|---|
| BrandProfile / BrandRule | brandId, version, locale, policy, channel, approvedExamples, rejectedExamples, source, effectiveAt, expiresAt. نمونهٔ خصوصی بین مشتریان انتقال نمی‌یابد |
| Brief / Campaign | goalId, brandId, owner, revision, objective, audience, deliverables, exclusions, budgetRef, outcomeDefinition, dates, status. درخواست هم‌زمان یک تغییر نسخه‌دار است |
| Source / Asset | assetId, sha256, objectRef, mediaKind, byteSize, timebase, duration, origin, environment, retention, visibility, rightsRef. اصل تغییرناپذیر، نسخه‌های مشتق قابل ابطال |
| RightsGrant | holder, asset, evidence, allowDerivative, allowPaid, channels, territories, validFrom, expiry, consentStatus, disclosure. حیات مجوز مشتق نمی‌تواند بیشتر از حق لازم آن باشد |
| Segment / Claim | sourceRevision, exactRange, speaker, boundingBox, transcript, kind, value, unit, confidence, authoritativeSource, validUntil. ادعای قابل سنجش بدون شاهد فقط پیشنهاد است |
| Creative / Variant | conceptId, channel, hypothesis, hook, audience, CTA, masterRef, timelineRef, renderSpec, language, parentRevision, digest, reviewState |
| Dependency | fromRevision, toRevision, semanticRole, sourceSpan, targetLayer, transformVersion, validity. مثال event.start و publish.at به‌رغم عدد یکسان جدا هستند |
| Review / Comment | artifactRevision, frameOrPage, reviewer, decision, contentHash, audience, noteScope, timestamp. نظر داخلی به خروجی عمومی راه ندارد |
| AccountCapability | provider, identity, connectionGeneration, environment, operation, visibility, evidence, lastProbe, expiry. فقط مرجع به خزانه نگهداری شود |
| Placement / Grant | destination, remoteAccount, variantRevision, visibility, scheduleZone, scheduledAt, logicalSlot, approvedDigest, rightsRevision, policyRevision, approvedBy, expiry |
| Effect / Receipt | slotId, stage, attempt, leaseFence, effectKey, upstreamId, publicUrl, actualVisibility, status, checkedAt. ID مرحلهٔ پردازش رسید نشر نیست |
| Experiment / MetricSnapshot | variantId, source, window, timezone, attributionModel, denominator, currency, dataThrough, observedAt, amendments, coverage, qualifiedOutcome |
| Learning / Preference | scope, evidenceRefs, sample, status, validity, confidenceBasis, reversalReason, feedback. اصلاح و حذف قابل انتشار به cache و تحلیل بعدی |
| Usage / Spend | campaign, job, provider, meter, measuredOrEstimated, reserved, actual, currency, quotaOwner. رسانه، مدل و تبلیغ تفکیک شوند |

## مثال تغییر

نسخهٔ دوم زمان کلاس ۲۰ را جایگزین ساعت ۱۹ می‌کند. نقش «شروع کلاس» به تیتر پوستر صفحهٔ ۴، نمایش ثانیهٔ ۲۱ تا ۲۴، متن ایمیل و metadata صفحه وصل است. نقش «شروع انتشار» در سه‌شنبه ۱۹ به آن وصل نیست. الگوریتم، مجموعهٔ وابسته‌ها و نسخه‌های فاقد سندِ کافی را برای بررسی علامت می‌زند. بعد از ساخت قسمت‌های تغییرکرده، خروجی نهایی و عناصر قابل مشاهدهٔ روی آن کنترل می‌شوند. اگر نسخهٔ قدیمی در سرویس ثالث از قبل زمان‌بندی شده، ضمن توقف داخلی، بررسی و اعلام وضعیت برنامهٔ ثالث ضروری است.

## وضعیت و مسابقه

- کار از دریافت به نیازمند اطلاعات، آماده، در حال ساخت، نیازمند بررسی، تحویل جزئی یا کامل می‌رود. رد، لغو و پایان اعتبار به‌صراحت در خروجی معلوم‌اند. کار اجازه دارد بخشی آماده و بخشی منتظر باشد.
- دریافت تکه‌ای با شناسهٔ بارگذاری، offset و مالک قفل شود. هر تکهٔ تکراری تنها اگر محتوا یکسان است بی‌اثر است. نهایی‌سازی با اندازه و hash یکسان یک دارایی می‌سازد. محدودیت dedup به دامنهٔ مالک مانع افشای وجود فایل برند دیگر است.
- کلید کش رندر از دامنهٔ مالک، digest ورودی، دستور تدوین، فونت، تنظیمات، نسخهٔ ابزار، حقوق و خروجی مورد انتظار ساخته شود. worker پس از لغو یا تغییر نسل حق تحویل نهایی ندارد. از دست رفتن worker به قابل ادامه بودنِ امن کار داخلی لطمه نزند.
- کلید رزرو انتشار، مستأجر، هویت بیرونی، مقصد و جایگاه منطقی مصوب را شامل می‌شود. ایجاد revision یا تغییر worker نباید جایگاه تازه بسازد. پیش از اعزام امکان جایگزینیِ نسخهٔ اعزام‌نشده با مجوز تازه هست. بعد از شروع اعزام، اول ابهام قبلی حل شود. بازنشر آگاهانه یک جایگاه و مجوز مستقل لازم دارد.
- اثرهای بومی یا محلی مسیر planned، executing، verified، retryable_failed، failed یا unknown_delivery دارند. وضعیت ارائه‌دهنده جداست. مجوز و lease در لحظهٔ اعزام کنترل می‌شوند. وقوع ۵xx یا timeout به‌خودی‌خود غیاب اثر را اثبات نمی‌کند. شرط تکرار، نبود قطعی اثر یا ضمانت هم‌ارزی درخواست در سرویس با کلید معتبر است.
- حذف گفت‌وگو نباید فایل مشتری را ناخواسته منتشر یا برنامه را پنهان کند. پیش از حذف وضعیت فایل و صف را نشان بده، تأییدهای در انتظار را تعلیق کن و امکان توقف را بیرون از چت نگه دار. حذف منبع یا پایان اجازه، پردازش، cache، پخش، مجوز خروجی و مشتق‌های وابسته را طبق سیاست مسدود یا پاک کند. برای اثرهای قبلی فقط رسید حداقلی و اقدام اصلاحی مجاز باقی بماند.
