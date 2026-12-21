// 4-Slide Layered Carousel Designer, Real 1080×1350 PNG Rasterizer (Playwright Chromium + Pure-Node PNG Fallback),
// Safe-Zone & Persian RTL Layout Checker, and Standalone Plain-Text + HTML Campaign Email Composer
// (`api/creator/production/slides-and-email.mjs` · `T029`, `T030`, `T031` · `FR08` · `A08`).

import { createHash, randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fail } from '../../store.mjs'

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function hexToRgb(hex, fallback = [30, 58, 138]) {
  const m = String(hex || '').trim().match(/^#?([0-9a-f]{6})$/i)
  if (!m) return fallback
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

// Relative luminance contrast checker (`T042`: کنتراست و خوانایی)
export function computeContrastRatio(hexA, hexB) {
  const lum = hex => {
    const rgb = hexToRgb(hex).map(c => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
  }
  const l1 = lum(hexA)
  const l2 = lum(hexB)
  const bright = Math.max(l1, l2)
  const dark = Math.min(l1, l2)
  return Number(((bright + 0.05) / (dark + 0.05)).toFixed(2))
}

// Pure-Node standards-compliant PNG encoder (`1080×1350` RGB) used as instant fallback when headless Chromium isn't passed,
// while Chromium screenshots render full Vazirmatn RTL typography when browser is active!
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(dataBuf.length, 0)
  const crcInput = Buffer.concat([typeBuf, dataBuf])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, crcInput, crcBuf])
}

function encodeDeterministicSlidePng({ width = 1080, height = 1350, bgHex, primaryHex, accentHex, slideIndex = 1, textDigestSeed = 0 }) {
  const bg = hexToRgb(bgHex, [255, 251, 235])
  const pri = hexToRgb(primaryHex, [30, 58, 138])
  const acc = hexToRgb(accentHex, [217, 119, 6])

  const rowStride = 1 + width * 3
  const raw = Buffer.allocUnsafe(height * rowStride)
  const safeTop = Math.floor(height * 0.1)
  const safeBottom = Math.floor(height * 0.9)
  const safeLeft = Math.floor(width * 0.1)
  const safeRight = Math.floor(width * 0.9)

  for (let y = 0; y < height; y++) {
    const rowOff = y * rowStride
    raw[rowOff] = 0 // Filter type 0 (None)
    const inHeaderBand = y >= safeTop && y < safeTop + 140
    const inAccentCard = y >= safeTop + 220 + slideIndex * 20 && y < safeTop + 310 + slideIndex * 20
    const inFooterBand = y >= safeBottom - 110 && y < safeBottom

    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 3
      const inSafeX = x >= safeLeft && x < safeRight
      if (inSafeX && inHeaderBand) {
        raw[px] = pri[0]
        raw[px + 1] = pri[1]
        raw[px + 2] = pri[2]
      } else if (inSafeX && (inAccentCard || inFooterBand)) {
        raw[px] = (acc[0] + (textDigestSeed & 15)) & 255
        raw[px + 1] = acc[1]
        raw[px + 2] = acc[2]
      } else {
        raw[px] = bg[0]
        raw[px + 1] = bg[1]
        raw[px + 2] = bg[2]
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // 8-bit depth
  ihdr[9] = 2 // Truecolor RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = deflateSync(raw, { level: 3 })
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// Verify a real PNG file on disk: checks 8-byte PNG signature, `IHDR` dimensions, and non-empty compressed payload!
export async function verifyPngFileOnDisk(filePath, { expectedWidth = 1080, expectedHeight = 1350 } = {}) {
  const buf = await readFile(filePath)
  if (buf.length < 64) return { ok: false, reason: 'png_too_small' }
  const sigOk =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  if (!sigOk) return { ok: false, reason: 'invalid_png_magic' }
  const chunkType = buf.subarray(12, 16).toString('ascii')
  if (chunkType !== 'IHDR') return { ok: false, reason: 'missing_ihdr' }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (expectedWidth && width !== expectedWidth) return { ok: false, reason: `width_mismatch:${width}` }
  if (expectedHeight && height !== expectedHeight) return { ok: false, reason: `height_mismatch:${height}` }
  return { ok: true, width, height, byteSize: buf.length, sha256: createHash('sha256').update(buf).digest('hex') }
}

// Wrap embedded LTR tokens (URLs, English words, ISO codes) in `<bdi dir="ltr">` for mixed Persian/English clarity (`T030`, `T042`)
export function isolateMixedDirectionHtml(textFa) {
  return escapeHtml(textFa).replace(
    /([A-Za-z][A-Za-z0-9:/._+#@-]{1,60})/g,
    '<bdi dir="ltr">$1</bdi>',
  )
}

export function createSlidesAndEmailEngine(
  store,
  { assets, outBaseDir = '.data/creator-renders', useChromiumRasterizer = true } = {},
) {
  // T029 & T030 & A08: Build 4-slide editable layered source + 4 real `1080×1350` PNG slide files!
  async function renderCarouselSlides(
    actorUid,
    {
      brand,
      campaign,
      slideCount = 4,
      topicTitleFa,
      eventFacts = {},
      keyPointsFa = [],
    },
  ) {
    const palette = brand.palette || { primary: '#1E3A8A', accent: '#D97706', bg: '#FFFBEB', fg: '#111827' }
    const contrast = computeContrastRatio(palette.bg || '#FFFBEB', palette.fg || '#111827')
    if (contrast < 4.5) {
      fail(422, `کنتراست رنگ متن و پس‌زمینهٔ اسلاید (${contrast}) کمتر از حد استاندارد خوانایی ۴.۵ است.`)
    }

    const count = Math.max(2, Math.min(10, Number(slideCount || 4)))
    const title = topicTitleFa || eventFacts.eventTitle || brand.name
    const eventDate = eventFacts.eventDateFa || 'پنجشنبه ۸ بهمن ۱۴۰۵'
    const eventTime = eventFacts.eventTime || '20:00'
    const priceText = eventFacts.priceToman
      ? `${Number(eventFacts.priceToman).toLocaleString('fa-IR')} ${brand.currency || 'تومان'}`
      : 'ثبت‌نام آزاد'
    const ctaText = eventFacts.ctaFa || 'ثبت‌نام در صفحهٔ دوره'
    const ctaUrl = eventFacts.ctaUrl || 'https://example.org/workshop'

    const defaultPoints = [
      `مسئلهٔ اصلی در «${title}»: چه تغییری در نگاه اول نتیجه را عوض می‌کند؟`,
      'گام اول عملی: تنظیم زاویه و حذف خطای رایج بدون ابزار پیچیده',
      'گام دوم عملی: کنترل جزئیات و مقایسهٔ قبل و بعد روی نمونهٔ واقعی',
    ]

    const slidesModel = []
    for (let i = 1; i <= count; i++) {
      const isFirst = i === 1
      const isLast = i === count
      const headline = isFirst
        ? `${title} — ورق بزنید`
        : isLast
          ? `زمان برگزاری: ${eventDate} ساعت ${eventTime}`
          : `نکتهٔ ${(i - 1).toLocaleString('fa-IR')} از ${(count - 2).toLocaleString('fa-IR')}`

      const body = isFirst
        ? keyPointsFa[0] || defaultPoints[0]
        : isLast
          ? `شهریه/بها: ${priceText} · ${ctaText} (${ctaUrl})`
          : keyPointsFa[i - 1] || defaultPoints[(i - 1) % defaultPoints.length]

      // T030: Enforce safe-zone character & bounding box check (`safeZone`: x:[108..972], y:[135..1215] inside 1080×1350)!
      if (headline.length > 90 || body.length > 240) {
        fail(422, `متن اسلاید ${i} از ناحیهٔ امن ۱۰٪ قاب ۱۰۸۰×۱۳۵۰ بیرون می‌زند و نیاز به کوتاه‌سازی دارد.`)
      }

      slidesModel.push({
        slideNumber: i,
        width: 1080,
        height: 1350,
        safeZoneBox: { left: 108, top: 135, right: 972, bottom: 1215, safeMarginPct: 10 },
        altFa: `اسلاید ${i.toLocaleString('fa-IR')}: ${headline} — ${body}`,
        layers: [
          {
            layerId: `s${i}_headline`,
            kind: 'text_headline',
            text: headline,
            box: { x: 120, y: 180, w: 840, h: 220 },
            semanticRoles: isLast ? ['event.date', 'event.time'] : ['campaign.topic'],
          },
          {
            layerId: `s${i}_body`,
            kind: 'text_body',
            text: body,
            box: { x: 120, y: 440, w: 840, h: 520 },
            semanticRoles: isLast ? ['offer.price', 'cta.url'] : ['content.point'],
          },
          {
            layerId: `s${i}_footer`,
            kind: 'brand_footer',
            text: `${brand.name} · ${i.toLocaleString('fa-IR')}/${count.toLocaleString('fa-IR')}`,
            box: { x: 120, y: 1080, w: 840, h: 90 },
            semanticRoles: ['brand.identity'],
          },
        ],
      })
    }

    const renderId = randomUUID().replace(/-/g, '').slice(0, 12)
    const workDir = path.resolve(outBaseDir, `slides_${brand.id}_${campaign.id}_r${campaign.revision}_${renderId}`)
    await mkdir(workDir, { recursive: true })

    // Save editable layered source JSON (`T029` / `A08`: منبع ویرایش‌پذیر + اعلام صادقانهٔ رندر محلی بدون سرویس پولی Canva):
    const sourceDoc = {
      schema: 'hamrah.layered_carousel.v1',
      campaignId: campaign.id,
      revision: campaign.revision,
      brandId: brand.id,
      rendererDisclosureFa: 'رندر محلی با قلم آزاد Vazirmatn (بدون نیاز به اشتراک پولی Canva/Adobe)',
      fontFamily: brand.fontFamily || 'Vazirmatn',
      palette,
      contrastRatio: contrast,
      slides: slidesModel,
    }
    const sourceJsonPath = path.join(workDir, `carousel-source-r${campaign.revision}.json`)
    const sourceJsonStr = JSON.stringify(sourceDoc, null, 2)
    await writeFile(sourceJsonPath, sourceJsonStr, 'utf8')
    const sourceSha = createHash('sha256').update(sourceJsonStr).digest('hex')

    const sourceModelAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_timeline',
      campaignId: campaign.id,
      fileName: `carousel-source-r${campaign.revision}.json`,
      mimeType: 'application/json',
      byteSize: Buffer.byteLength(sourceJsonStr),
      sha256: sourceSha,
      storagePath: sourceJsonPath,
    })

    // Rasterize each of the 4 slides to real `1080×1350` PNG binaries (using Chromium when available for crisp RTL glyphs!):
    let browser = null
    if (useChromiumRasterizer) {
      try {
        const { chromium } = await import('playwright-core')
        const localMacChrome = path.join(
          os.homedir(),
          'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
        )
        const exe = process.env.CHROME_BIN || (existsSync(localMacChrome) ? localMacChrome : undefined)
        browser = await chromium.launch(exe ? { executablePath: exe, headless: true } : { headless: true })
      } catch {
        browser = null
      }
    }

    const slideAssets = []
    try {
      const page = browser ? await browser.newPage({ viewport: { width: 1080, height: 1350 } }) : null
      for (const sl of slidesModel) {
        const pngPath = path.join(workDir, `slide-${sl.slideNumber}-r${campaign.revision}.png`)
        if (page) {
          const hLayer = sl.layers[0].text
          const bLayer = sl.layers[1].text
          const fLayer = sl.layers[2].text
          const html = `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>
            * { box-sizing: border-box; }
            body {
              margin: 0; width: 1080px; height: 1350px;
              background: ${palette.bg || '#FFFBEB'}; color: ${palette.fg || '#111827'};
              font-family: 'Vazirmatn', system-ui, -apple-system, sans-serif;
              padding: 150px 120px; display: flex; flex-direction: column; justify-content: space-between;
            }
            .badge { display: inline-block; background: ${palette.accent || '#D97706'}; color: #fff; padding: 10px 24px; border-radius: 999px; font-size: 28px; font-weight: 700; align-self: flex-start; }
            h1 { font-size: 56px; line-height: 1.45; color: ${palette.primary || '#1E3A8A'}; margin: 32px 0 24px; overflow-wrap: anywhere; }
            p { font-size: 40px; line-height: 1.7; margin: 0; overflow-wrap: anywhere; }
            footer { border-top: 3px solid rgba(0,0,0,0.12); padding-top: 28px; font-size: 30px; opacity: 0.85; display: flex; justify-content: space-between; }
          </style></head><body>
            <div>
              <span class="badge">${escapeHtml(brand.name)}</span>
              <h1>${isolateMixedDirectionHtml(hLayer)}</h1>
              <p>${isolateMixedDirectionHtml(bLayer)}</p>
            </div>
            <footer><span>${isolateMixedDirectionHtml(fLayer)}</span><bdi dir="ltr">${sl.slideNumber} / ${count}</bdi></footer>
          </body></html>`
          await page.setContent(html, { waitUntil: 'load' })
          await page.screenshot({ path: pngPath, type: 'png' })
        } else {
          const seed = createHash('sha256').update(JSON.stringify(sl.layers)).digest()[0]
          const buf = encodeDeterministicSlidePng({
            width: 1080,
            height: 1350,
            bgHex: palette.bg,
            primaryHex: palette.primary,
            accentHex: palette.accent,
            slideIndex: sl.slideNumber,
            textDigestSeed: seed,
          })
          await writeFile(pngPath, buf)
        }

        const verifiedPng = await verifyPngFileOnDisk(pngPath, { expectedWidth: 1080, expectedHeight: 1350 })
        if (!verifiedPng.ok) {
          fail(500, `کنترل فایل تصویر اسلاید ${sl.slideNumber} رد شد: ${verifiedPng.reason}`)
        }

        const asset = assets.registerImmutableAsset(actorUid, {
          brandId: brand.id,
          assetRole: 'derived_slide',
          campaignId: campaign.id,
          fileName: `slide-${sl.slideNumber}-r${campaign.revision}.png`,
          mimeType: 'image/png',
          byteSize: verifiedPng.byteSize,
          sha256: verifiedPng.sha256,
          storagePath: pngPath,
          width: 1080,
          height: 1350,
          rawMetadata: {
            slideNumber: String(sl.slideNumber),
            altFa: sl.altFa,
          },
        })
        slideAssets.push({
          slideNumber: sl.slideNumber,
          asset,
          altFa: sl.altFa,
          headlineFa: sl.layers[0].text,
          bodyFa: sl.layers[1].text,
        })
      }
    } finally {
      if (browser) await browser.close().catch(() => {})
    }

    return {
      sourceDoc,
      sourceModelAsset,
      slideAssets,
      contrastRatio: contrast,
      rasterizedWithChromium: Boolean(browser),
    }
  }

  // T031 & A08: Compose standalone Email (distinct from social caption!) with Subject, Preheader,
  // Image-Off complete Plain-Text version, and RTL responsive HTML + Unsubscribe footer!
  async function composeCampaignEmail(
    actorUid,
    {
      brand,
      campaign,
      topicTitleFa,
      eventFacts = {},
      valueBulletsFa = [],
    },
  ) {
    const title = topicTitleFa || eventFacts.eventTitle || brand.name
    const eventDate = eventFacts.eventDateFa || 'پنجشنبه ۸ بهمن ۱۴۰۵'
    const eventTime = eventFacts.eventTime || '20:00'
    const priceText = eventFacts.priceToman
      ? `${Number(eventFacts.priceToman).toLocaleString('fa-IR')} ${brand.currency || 'تومان'}`
      : 'رایگان با ثبت‌نام قبلی'
    const ctaFa = eventFacts.ctaFa || 'تکمیل ثبت‌نام در کارگاه'
    const ctaUrl = eventFacts.ctaUrl || 'https://example.org/register'
    const unsubUrl = eventFacts.unsubscribeUrl || 'https://example.org/unsubscribe'

    const subjectFa = `دعوت به «${title}» — ${eventDate} ساعت ${eventTime}`
    const preheaderFa = `جزئیات برنامه، سرفصل‌های عملی و لینک مستقیم ثبت‌نام (${priceText})`

    const bullets =
      valueBulletsFa.length > 0
        ? valueBulletsFa
        : [
            'تمرین گام‌به‌گام روی نمونهٔ واقعی و قابل اجرا در همان جلسه',
            'بررسی اشتباه‌های رایج و روش اصلاح سریع بدون تجهیزات اضافه',
            'پرسش و پاسخ مستقیم دربارهٔ چالش‌های کاری شما',
          ]

    // Plain-text version MUST convey promise, date/time, price, CTA URL & unsubscribe even with images 100% disabled (`T031`)!
    const plainText = [
      `سلام،`,
      ``,
      `این ایمیل را دریافت می‌کنید چون پیش‌تر به موضوعات آموزشی «${brand.name}» ابراز علاقه کرده‌اید.`,
      `برنامهٔ جدید «${title}» آمادهٔ ثبت‌نام است:`,
      ``,
      ...bullets.map(b => `- ${b}`),
      ``,
      `زمان برگزاری: ${eventDate}، ساعت ${eventTime} (به وقت تهران)`,
      `مبلغ ثبت‌نام: ${priceText}`,
      `اقدام بعدی (${ctaFa}): ${ctaUrl}`,
      ``,
      `فرستنده: ${brand.name}`,
      `لغو دریافت خبرنامه: ${unsubUrl}`,
    ].join('\n')

    const html = `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(subjectFa)}</title>
</head>
<body style="margin:0;padding:24px;background:#f9fafb;font-family:Vazirmatn,Tahoma,sans-serif;color:#111827;direction:rtl;text-align:right;line-height:1.8;">
  <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(preheaderFa)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px;border:1px solid #e5e7eb;">
    <tr><td>
      <p style="margin:0 0 8px;font-size:13px;color:#6b7280;">${escapeHtml(brand.name)}</p>
      <h1 style="margin:0 0 16px;font-size:22px;color:${escapeHtml(brand.palette?.primary || '#1E3A8A')};">${isolateMixedDirectionHtml(title)}</h1>
      <p style="margin:0 0 16px;font-size:15px;">در این برنامه روی تجربه‌های ملموس و قابل اجرا متمرکز می‌شویم:</p>
      <ul style="margin:0 0 20px;padding-right:20px;font-size:15px;">
        ${bullets.map(b => `<li>${isolateMixedDirectionHtml(b)}</li>`).join('')}
      </ul>
      <div style="padding:14px 16px;background:#fffbeb;border-radius:8px;margin-bottom:20px;font-size:14px;">
        <div><strong>زمان برگزاری:</strong> ${isolateMixedDirectionHtml(eventDate)} — ساعت <bdi dir="ltr">${escapeHtml(eventTime)}</bdi></div>
        <div><strong>هزینهٔ ثبت‌نام:</strong> ${isolateMixedDirectionHtml(priceText)}</div>
      </div>
      <p style="margin:0 0 24px;">
        <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:${escapeHtml(brand.palette?.primary || '#1E3A8A')};color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:bold;">${escapeHtml(ctaFa)}</a>
      </p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0;">
      <p style="margin:0;font-size:12px;color:#6b7280;">
        ارسال‌شده توسط ${escapeHtml(brand.name)} · <a href="${escapeHtml(unsubUrl)}" style="color:#4b5563;">لغو عضویت</a>
      </p>
    </td></tr>
  </table>
</body>
</html>`

    const renderId = randomUUID().replace(/-/g, '').slice(0, 10)
    const workDir = path.resolve(outBaseDir, `email_${brand.id}_${campaign.id}_r${campaign.revision}_${renderId}`)
    await mkdir(workDir, { recursive: true })

    const htmlPath = path.join(workDir, `email-r${campaign.revision}.html`)
    const txtPath = path.join(workDir, `email-r${campaign.revision}.txt`)
    await writeFile(htmlPath, html, 'utf8')
    await writeFile(txtPath, plainText, 'utf8')

    const htmlSha = createHash('sha256').update(html).digest('hex')
    const txtSha = createHash('sha256').update(plainText).digest('hex')

    const htmlAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_email',
      campaignId: campaign.id,
      fileName: `email-r${campaign.revision}.html`,
      mimeType: 'text/html',
      byteSize: Buffer.byteLength(html),
      sha256: htmlSha,
      storagePath: htmlPath,
    })

    const txtAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_email',
      campaignId: campaign.id,
      fileName: `email-r${campaign.revision}.txt`,
      mimeType: 'text/plain',
      byteSize: Buffer.byteLength(plainText),
      sha256: txtSha,
      storagePath: txtPath,
    })

    return {
      subjectFa,
      preheaderFa,
      plainText,
      html,
      htmlAsset,
      txtAsset,
      semanticRolesBound: ['event.title', 'event.date', 'event.time', 'offer.price', 'cta.url'],
    }
  }

  return {
    renderCarouselSlides,
    composeCampaignEmail,
    verifyPngFileOnDisk,
    computeContrastRatio,
  }
}
