import {
  normalizePersianText,
  normalizeMoneyValue,
  formatTomanFa,
} from '../intents/persian-nlu-and-math.mjs'
import { extractStructuredOffer, analyzeProductReviews } from '../domains/price-and-shopping.mjs'

export function isLiveNetworkEnabled(env = process.env, opts = {}) {
  if (opts.dailyLiveNetwork === false) return false
  if (env.DAILY_LIVE_NETWORK === '0' || env.DAILY_LIVE_NETWORK === 'false') return false
  if (opts.dailyLiveNetwork === true) return true
  if (env.DAILY_LIVE_NETWORK === '1' || env.DAILY_LIVE_NETWORK === 'true') return true
  if (opts.dailyLiveFetch) return true
  // During `node --test`, stay offline by default unless explicitly enabled so simulator tests emit 0 unintended network traffic.
  if (process.env.NODE_TEST_CONTEXT) return false
  return true
}

function parseWeightGramsFromTitle(title, fallbackWeight = null) {
  const norm = normalizePersianText(title)
  const kgMatch = norm.match(/(\d+(?:\.\d+)?)\s*(?:کیلو(?:گرم|یی)?|kg)/iu)
  if (kgMatch) return Math.round(Number(kgMatch[1]) * 1000)
  const gMatch = norm.match(/(\d+)\s*(?:گرم(?:ی)?|gr|g(?=\s|$))/iu)
  if (gMatch) return Number(gMatch[1])
  if (fallbackWeight && Number(fallbackWeight) > 0) return Number(fallbackWeight)
  return null
}

function detectPanelFromText(text) {
  const norm = normalizePersianText(text)
  if (/\b(?:4k|uhd|3840)\b/iu.test(norm)) return '4K UHD'
  if (/\b(?:qhd|2k|2560|wqxga)\b/iu.test(norm)) return 'QHD / 2K'
  if (/\b(?:full\s*hd|fhd|1920\s*[*x×]\s*1080|1080p|wuxga)\b/iu.test(norm)) return 'Full HD (1920x1080)'
  if (/\b(?:hd|1366\s*[*x×]\s*768|720p)\b/iu.test(norm)) return 'HD (1366x768)'
  return 'نامشخص'
}

function parseTorobPostageToman(activeSeller) {
  if (!activeSeller) return null
  if (activeSeller.shipping_badge?.lead?.free === true) return 0
  const feeText = normalizePersianText(
    activeSeller.postage_fee || activeSeller.shipping_badge?.postage_fee || activeSeller.more_info?.free_shipping || '',
  )
  if (!feeText) return null
  if (/رایگان/u.test(feeText)) return 0
  const m = feeText.match(/(\d{1,3}(?:[.,]\d{3})+|\d+)\s*(?:هزار\s*)?(?:تومان|تومن)/u)
  if (!m) return null
  const num = Number(m[1].replace(/[.,]/g, ''))
  if (!Number.isFinite(num)) return null
  return /هزار/u.test(feeText) && num < 1000 ? num * 1000 : num
}

function detectSuspectedClone(title, priceToman) {
  const norm = normalizePersianText(title)
  if (/(?:طرح\s+اصلی|های[\s‌]?کپی|سوپر\s*کپی|\bکپی\b|high\s*copy|clone|درجه\s*۲)/iu.test(norm)) return true
  if (/(?:ایرپاد\s*پرو|airpods?\s*pro)/iu.test(norm) && priceToman && priceToman < 6_000_000) return true
  return false
}

function selectBestVerifiedTorobSeller(sellers = []) {
  const reliable = sellers.filter(
    (s) => s && s.availability !== false && !s.is_price_unreliable && !s.show_purchase_warning && Number(s.price) > 0,
  )
  if (!reliable.length) return sellers[0] || null
  // Prefer non-ad lowest verified cash price (`DEV-P03`: never rank paid ad above cheaper verified organic seller!)
  const organic = reliable.filter((s) => !s.is_adv).sort((a, b) => Number(a.price) - Number(b.price))
  if (organic.length) return organic[0]
  return reliable.sort((a, b) => Number(a.price) - Number(b.price))[0]
}

function detectConditionFromItem(title, badges = []) {
  const norm = normalizePersianText(title)
  const badgeTexts = (badges || []).map((b) => normalizePersianText(b?.text || '')).join(' ')
  if (/(?:کارکرده|استوک|دست\s*دوم|اوپن\s*باکس|تعمیرشده|refurbished|used)/iu.test(`${norm} ${badgeTexts}`)) {
    return 'used'
  }
  return 'new'
}

/**
 * Fetches LIVE verified buyer comments from Digikala's public read-only comments API (`200 OK`).
 */
export async function fetchLiveDigikalaReviews(dkpId, { fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  const cleanId = String(dkpId || '').replace(/\D/g, '')
  if (!cleanId) return null
  const url = `https://api.digikala.com/v1/product/${cleanId}/comments/?page=1`
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'HamrahAssistant/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) return null
  const json = await res.json()
  const comments = json?.data?.comments || []
  const pager = json?.data?.pager || {}
  const ratingsCount = Number(json?.data?.ratings?.count || pager.total_items || comments.length)
  const totalCommentCount = Number(pager.total_items || comments.length)

  const entries = comments.map((c) => {
    const pros = Array.isArray(c.advantages) && c.advantages.length ? ` قوت: ${c.advantages.join('، ')}.` : ''
    const cons = Array.isArray(c.disadvantages) && c.disadvantages.length ? ` ضعف: ${c.disadvantages.join('، ')}.` : ''
    return {
      id: `dk-c-${c.id}`,
      text: `${c.title ? c.title + ' — ' : ''}${c.body || ''}${pros}${cons}`.trim(),
      buyerBadge: c.is_buyer === true || c.user_purchased === true || c.recommendation_status !== null,
      kind: 'review',
    }
  })

  return {
    dkpId: cleanId,
    sourceUrl: `https://www.digikala.com/product/dkp-${cleanId}/`,
    ratingCount: ratingsCount,
    totalCommentCount,
    entries,
    analyzed: analyzeProductReviews({ ratingCount: ratingsCount, totalCommentCount, entries }),
  }
}

/**
 * Searches LIVE Torob v4 + LIVE Basalam Search + enriches top offers with LIVE Torob Seller Details & Digikala Buyer Reviews!
 */
export async function searchLiveIranMarket({
  query,
  maxItems = 6,
  includeDetails = true,
  fetchImpl = globalThis.fetch,
  timeoutMs = 7500,
} = {}) {
  const cleanQuery = normalizePersianText(query).slice(0, 100)
  if (!cleanQuery) return { ok: false, offers: [], reviewsBySku: {}, sourcesQueried: [] }

  const sourcesQueried = []
  const offers = []
  const reviewsBySku = {}

  const torobUrl = `https://api.torob.com/v4/base-product/search/?page=0&sort=popularity&size=${Math.min(8, maxItems + 2)}&q=${encodeURIComponent(cleanQuery)}`
  const basalamUrl = `https://search.basalam.com/ai-engine/api/v2.0/product/search?from=0&size=${Math.min(6, maxItems)}&q=${encodeURIComponent(cleanQuery)}`

  const [torobSettled, basalamSettled] = await Promise.allSettled([
    fetchImpl(torobUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 Hamrah/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    }).then(async (r) => {
      sourcesQueried.push({ source: 'torob', ok: r.ok, status: r.status })
      return r.ok ? r.json() : null
    }).catch((err) => {
      sourcesQueried.push({ source: 'torob', ok: false, status: null, error: err?.code || 'network_error' })
      return null
    }),
    fetchImpl(basalamUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 Hamrah/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    }).then(async (r) => {
      sourcesQueried.push({ source: 'basalam', ok: r.ok, status: r.status })
      return r.ok ? r.json() : null
    }).catch((err) => {
      sourcesQueried.push({ source: 'basalam', ok: false, status: null, error: err?.code || 'network_error' })
      return null
    }),
  ])

  const torobData = torobSettled.status === 'fulfilled' ? torobSettled.value : null
  const basalamData = basalamSettled.status === 'fulfilled' ? basalamSettled.value : null

  const torobItems = Array.isArray(torobData?.results) ? torobData.results.slice(0, maxItems) : []

  // Enrich top 3 Torob products with live seller details & specs (`api.torob.com/v4/base-product/details/?prk=...`)
  const detailPromises = includeDetails
    ? torobItems.slice(0, 3).map(async (item) => {
        if (!item?.random_key) return { item, detail: null }
        try {
          const r = await fetchImpl(
            `https://api.torob.com/v4/base-product/details/?prk=${encodeURIComponent(item.random_key)}`,
            {
              headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 Hamrah/1.0' },
              signal: AbortSignal.timeout(6000),
            },
          )
          const detail = r.ok ? await r.json() : null
          return { item, detail }
        } catch {
          return { item, detail: null }
        }
      })
    : []

  const detailedMap = new Map()
  for (const d of await Promise.all(detailPromises)) {
    if (d.item?.random_key && d.detail) detailedMap.set(d.item.random_key, d.detail)
  }

  for (const item of torobItems) {
    const det = detailedMap.get(item.random_key)
    const sellers = Array.isArray(det?.products_info?.result) ? det.products_info.result : []
    const activeSeller = selectBestVerifiedTorobSeller(sellers)
    const specsFlat = {}
    for (const h of det?.structural_specs?.headers || []) {
      Object.assign(specsFlat, h?.specs || {})
    }
    const specSummary = Object.entries(specsFlat)
      .slice(0, 6)
      .map(([k, v]) => `${k}: ${v}`)
      .join(' | ')

    const fullTitle = activeSeller?.name1 || det?.name1 || item.name1 || cleanQuery
    const condition = detectConditionFromItem(fullTitle, item.badges || det?.badges)
    const panel =
      detectPanelFromText(`${fullTitle} ${specsFlat['دقت صفحه نمایش'] || ''} ${specsFlat['کیفیت تصویر'] || ''}`) !== 'نامشخص'
        ? detectPanelFromText(`${fullTitle} ${specsFlat['دقت صفحه نمایش'] || ''}`)
        : specsFlat['کاربری'] || (condition === 'used' ? 'کارکرده' : 'نسخه استاندارد')

    // Note: Torob `price` in v4 API is in Tomans!
    const rawPriceToman = Number(activeSeller?.price ?? det?.price ?? item.price ?? 0) || null
    const productUrl = item.web_client_absolute_url
      ? item.web_client_absolute_url.startsWith('http')
        ? item.web_client_absolute_url
        : `https://torob.com${item.web_client_absolute_url}`
      : `https://torob.com/p/${item.random_key}/`

    const partKey = `TOROB-${item.random_key}`
    // Check if any seller points to Digikala `dkp-XXXX` so we can pull real Digikala buyer reviews!
    const dkpSeller = sellers.find((s) => /digikala\.com\/product\/dkp-(\d+)/i.test(s.page_url || ''))
    if (dkpSeller && Object.keys(reviewsBySku).length < 2) {
      const dkpId = dkpSeller.page_url.match(/dkp-(\d+)/i)?.[1]
      if (dkpId) {
        try {
          const dkRev = await fetchLiveDigikalaReviews(dkpId, { fetchImpl, timeoutMs: 4500 })
          if (dkRev) {
            reviewsBySku[partKey] = {
              ratingCount: dkRev.ratingCount,
              totalCommentCount: dkRev.totalCommentCount,
              entries: dkRev.entries,
            }
          }
        } catch {}
      }
    }

    offers.push(
      extractStructuredOffer({
        offerId: `torob-${item.random_key}`,
        title: item.name1 || fullTitle,
        modelFamily: det?.name2 || item.name2 || item.name1,
        partNumber: partKey,
        panelOrVariant: panel,
        cpuOrCore: specsFlat['مدل پردازنده'] || specsFlat['سری پردازنده'] || specSummary.slice(0, 60),
        ramOrCapacity: specsFlat['ظرفیت حافظه رم'] || specsFlat['ظرفیت حافظه داخلی'] || '',
        condition,
        sellerId: activeSeller?.shop_id ? `torob-shop-${activeSeller.shop_id}` : 'torob-agg',
        sellerName: activeSeller?.shop_name
          ? `${activeSeller.shop_name}${activeSeller.shop_name2 ? ' (' + activeSeller.shop_name2 + ')' : ''}${
              activeSeller.score_info?.score_text ? ' · ' + activeSeller.score_info.score_text : ''
            }`
          : item.shop_text || 'فروشندگان ترب',
        sourcePlatform: 'torob',
        city: activeSeller?.shop_name2 || item.delivery_city_name || 'ایران',
        warranty: activeSeller?.name2 || 'طبق مشخصات فروشنده',
        stockStatus: item.stock_status === 'out_of_stock' || (activeSeller && activeSeller.availability === false) ? 'out_of_stock' : 'in_stock',
        cashPriceToman: rawPriceToman,
        shippingCostToman: parseTorobPostageToman(activeSeller),
        destinationVerified: Boolean(activeSeller),
        isSponsoredAd: Boolean(item.is_adv || activeSeller?.is_adv),
        observedAtIso: new Date().toISOString(),
      }),
    )
    offers.at(-1).url = productUrl
    offers.at(-1).packGrams = parseWeightGramsFromTitle(fullTitle)
    offers.at(-1).isSuspectedClone = detectSuspectedClone(fullTitle, rawPriceToman)
  }

  // Parse LIVE Basalam products (Note: Basalam `price` is in RIALS -> convert to Tomans via `normalizeMoneyValue(..., 'rial')`!)
  const basalamItems = Array.isArray(basalamData?.products) ? basalamData.products.slice(0, 4) : []
  for (const b of basalamItems) {
    const normPrice = normalizeMoneyValue(b.price, 'rial')
    const vendorSlug = b.vendor?.identifier || 'vendor'
    const prodUrl = `https://basalam.com/${vendorSlug}/product/${b.id}`
    const partKey = `BASALAM-${b.id}`
    const hasInstallments = Array.isArray(b.salampay_installments) && b.salampay_installments.length > 0
    const installmentToman =
      hasInstallments && normPrice.amountToman
        ? Math.round(normPrice.amountToman / b.salampay_installments[0])
        : null

    const off = extractStructuredOffer({
      offerId: `basalam-${b.id}`,
      title: b.name,
      modelFamily: b.categoryTitle || b.name,
      partNumber: partKey,
      panelOrVariant: b.mainAttribute || (b.weight ? `${b.weight} گرم` : 'غرفه باسلام'),
      condition: detectConditionFromItem(b.name),
      sellerId: `basalam-${vendorSlug}`,
      sellerName: `غرفه ${b.vendor?.name || vendorSlug}${b.vendor?.city?.title ? ' (' + b.vendor.city.title + ')' : ''}`,
      sourcePlatform: 'basalam',
      city: b.vendor?.city?.title || 'ایران',
      stockStatus: b.IsAvailable === false || b.stock === 0 ? 'out_of_stock' : 'in_stock',
      cashPriceToman: normPrice.amountToman,
      installmentPriceToman: installmentToman,
      shippingCostToman: b.isFreeShipping ? 0 : null,
      destinationVerified: true,
      isSponsoredAd: Boolean(b.ads),
      observedAtIso: new Date().toISOString(),
    })
    off.url = prodUrl
    off.originalPriceRial = normPrice.amountRial
    off.packGrams = parseWeightGramsFromTitle(b.name, b.weight)
    off.ratingAverage = b.rating?.average ?? null
    off.ratingCount = b.rating?.count ?? 0
    off.isSuspectedClone = detectSuspectedClone(b.name, normPrice.amountToman)
    offers.push(off)
  }

  const successfulSourcesCount = sourcesQueried.filter((s) => s.ok === true).length
  const sourceHealth =
    successfulSourcesCount === 0
      ? 'source_read_error'
      : offers.length > 0
        ? 'ok_with_results'
        : 'ok_empty'

  return {
    ok: offers.length > 0,
    sourceHealth,
    successfulSourcesCount,
    query: cleanQuery,
    sourcesQueried,
    offers,
    reviewsBySku,
  }
}

/**
 * Resolves a LIVE product offer from an explicit HTTPS URL pasted by the user (`PRICE_WATCH` & `PURCHASE_ADVICE`).
 */
export async function fetchLiveOfferFromUrl(rawUrl, { fetchImpl = globalThis.fetch, readPublicUrlSafe = null } = {}) {
  let u
  try {
    u = new URL(String(rawUrl || '').trim())
  } catch {
    return null
  }
  if (u.protocol !== 'https:') return null

  // 1. Torob product link: https://torob.com/p/<uuid>/...
  const torobPrk = u.pathname.match(/\/p\/([0-9a-f-]{32,36})/i)?.[1]
  if (u.hostname.endsWith('torob.com') && torobPrk) {
    const r = await fetchImpl(`https://api.torob.com/v4/base-product/details/?prk=${torobPrk}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 Hamrah/1.0' },
      signal: AbortSignal.timeout(7000),
    })
    if (r.ok) {
      const det = await r.json()
      const sellers = det?.products_info?.result || []
      const active = selectBestVerifiedTorobSeller(sellers)
      const off = extractStructuredOffer({
        offerId: `torob-${torobPrk}`,
        title: det.name1 || 'کالای ترب',
        partNumber: `TOROB-${torobPrk}`,
        panelOrVariant: detectPanelFromText(det.name1 || ''),
        condition: detectConditionFromItem(det.name1 || '', det.badges),
        sellerId: active?.shop_id ? `torob-shop-${active.shop_id}` : 'torob',
        sellerName: active?.shop_name || det.shop_text || 'ترب',
        sourcePlatform: 'torob',
        warranty: active?.name2 || 'نامشخص',
        stockStatus: det.stock_status === 'out_of_stock' ? 'out_of_stock' : 'in_stock',
        cashPriceToman: Number(active?.price ?? det.price ?? 0) || null,
        shippingCostToman: parseTorobPostageToman(active),
        destinationVerified: Boolean(active),
        observedAtIso: new Date().toISOString(),
      })
      off.url = u.toString()
      return off
    }
  }

  // 2. Basalam product link: https://basalam.com/<vendor>/product/<id>
  const basalamId = u.pathname.match(/\/product\/(\d+)/i)?.[1]
  if (u.hostname.endsWith('basalam.com') && basalamId) {
    const r = await fetchImpl(
      `https://search.basalam.com/ai-engine/api/v2.0/product/search?from=0&size=3&q=${encodeURIComponent(basalamId)}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(7000) },
    )
    if (r.ok) {
      const data = await r.json()
      const hit = (data?.products || []).find((p) => String(p.id) === basalamId) || data?.products?.[0]
      if (hit) {
        const normPrice = normalizeMoneyValue(hit.price, 'rial')
        const off = extractStructuredOffer({
          offerId: `basalam-${hit.id}`,
          title: hit.name,
          partNumber: `BASALAM-${hit.id}`,
          sellerId: `basalam-${hit.vendor?.identifier || 'v'}`,
          sellerName: hit.vendor?.name || 'غرفه باسلام',
          sourcePlatform: 'basalam',
          stockStatus: hit.IsAvailable === false ? 'out_of_stock' : 'in_stock',
          cashPriceToman: normPrice.amountToman,
          shippingCostToman: hit.isFreeShipping ? 0 : null,
          destinationVerified: true,
          observedAtIso: new Date().toISOString(),
        })
        off.url = u.toString()
        return off
      }
    }
  }

  // 3. Generic validated HTTPS product page via 4-hop TLS/IP safe reader + JSON-LD / meta / cash-vs-installment parser
  if (typeof readPublicUrlSafe === 'function') {
    const page = await readPublicUrlSafe(u.toString(), { fetchImpl })
    if (page?.ok && page.body) {
      let ldTitle = ''
      let ldCashToman = null
      let ldStock = 'in_stock'
      for (const m of page.body.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        try {
          const parsed = JSON.parse(m[1].trim())
          const nodes = Array.isArray(parsed) ? parsed : [parsed]
          const prod = nodes.find((n) => /Product/i.test(String(n?.['@type'] || '')))
          if (prod) {
            ldTitle = prod.name || ldTitle
            const offerNode = Array.isArray(prod.offers) ? prod.offers[0] : prod.offers
            if (offerNode?.price) {
              const cur = String(offerNode.priceCurrency || 'IRR').toUpperCase()
              const norm = normalizeMoneyValue(
                Number(String(offerNode.price).replace(/,/g, '')),
                cur === 'IRT' || cur === 'TOMAN' ? 'toman' : 'rial',
              )
              ldCashToman = norm.amountToman
            }
            if (/OutOfStock/i.test(String(offerNode?.availability || ''))) ldStock = 'out_of_stock'
          }
        } catch {}
      }
      const titleMatch = page.body.match(/<title[^>]*>([^<]+)<\/title>/i)
      const strippedText = page.body
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, '\n')
      const off = extractStructuredOffer({
        offerId: `web-${u.hostname}`,
        title: (ldTitle || titleMatch?.[1] || u.hostname).trim().slice(0, 120),
        sellerId: u.hostname,
        sellerName: u.hostname,
        sourcePlatform: u.hostname,
        stockStatus: ldStock,
        cashPriceToman: ldCashToman,
        rawText: strippedText,
        destinationVerified: true,
        observedAtIso: new Date().toISOString(),
      })
      off.url = page.finalUrl || u.toString()
      return off
    }
  }
  return null
}

/**
 * Fetches LIVE Iranian Gold, Coin, and Foreign Exchange quotes from TGJU (`call1.tgju.org/ajax.json`, `200 OK`).
 * Converts Rial -> Toman accurately (`1 Toman = 10 Rials`), preserves original Rials and exact observation timestamp.
 */
const TGJU_INSTRUMENTS = [
  { key: 'geram18', slug: 'gold_18k_gram', titleFa: 'هر گرم طلای ۱۸ عیار', unitBasisFa: '۱ گرم (عیار ۷۵۰)' },
  { key: 'geram24', slug: 'gold_24k_gram', titleFa: 'هر گرم طلای ۲۴ عیار', unitBasisFa: '۱ گرم (عیار ۹۹۹)' },
  { key: 'mesghal', slug: 'gold_mesghal', titleFa: 'مثقال طلای آب‌شده', unitBasisFa: '۱ مثقال صیرفی (۴٫۶۰۸۳ گرم عیار ۱۷)' },
  { key: 'sekee', slug: 'coin_emami', titleFa: 'سکه امامی (طرح جدید)', unitBasisFa: '۱ قطعه تمام‌سکه' },
  { key: 'sekeb', slug: 'coin_bahar', titleFa: 'سکه بهار آزادی (طرح قدیم)', unitBasisFa: '۱ قطعه تمام‌سکه' },
  { key: 'nim', slug: 'coin_half', titleFa: 'نیم‌سکه بهار آزادی', unitBasisFa: '۱ قطعه نیم‌سکه' },
  { key: 'rob', slug: 'coin_quarter', titleFa: 'ربع‌سکه بهار آزادی', unitBasisFa: '۱ قطعه ربع‌سکه' },
  { key: 'price_dollar_rl', slug: 'fx_usd', titleFa: 'دلار آزاد', unitBasisFa: '۱ دلار آمریکا' },
  { key: 'price_eur', slug: 'fx_eur', titleFa: 'یورو', unitBasisFa: '۱ یورو' },
  { key: 'price_aed', slug: 'fx_aed', titleFa: 'درهم امارات', unitBasisFa: '۱ درهم' },
]

export async function fetchLiveIranRates({ fetchImpl = globalThis.fetch, timeoutMs = 6500 } = {}) {
  const res = await fetchImpl('https://call1.tgju.org/ajax.json', {
    headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 Hamrah/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) return { ok: false, quotes: [] }
  const data = await res.json()
  const cur = data?.current || {}
  const quotes = []

  for (const inst of TGJU_INSTRUMENTS) {
    const raw = cur[inst.key]
    if (!raw?.p) continue
    const priceRial = Number(String(raw.p).replace(/,/g, ''))
    if (!Number.isFinite(priceRial) || priceRial <= 0) continue
    const norm = normalizeMoneyValue(priceRial, 'rial')
    quotes.push({
      key: inst.key,
      slug: inst.slug,
      titleFa: inst.titleFa,
      unitBasisFa: inst.unitBasisFa,
      priceRial: norm.amountRial,
      priceToman: norm.amountToman,
      highToman: Number(String(raw.h || '0').replace(/,/g, '')) / 10 || null,
      lowToman: Number(String(raw.l || '0').replace(/,/g, '')) / 10 || null,
      changePercent: Number(raw.dp || 0),
      changeDirection: raw.dt || 'flat',
      observedTimeFa: raw.t || '',
      observedTimestamp: raw.ts || '',
    })
  }

  // Compute theoretical 18k gram equivalent from Mesghal (`mesghal / 4.3318`) for unit-basis audit (`RATE02`)!
  const g18 = quotes.find((q) => q.key === 'geram18')
  const mesghal = quotes.find((q) => q.key === 'mesghal')
  const mesghalImpliedGram18Toman = mesghal ? Math.round(mesghal.priceToman / 4.3318) : null

  return {
    ok: quotes.length > 0,
    source: 'tgju.org (شبکه اطلاع‌رسانی طلا، سکه و ارز)',
    fetchedAtIso: new Date().toISOString(),
    quotes,
    basisAudit:
      g18 && mesghal
        ? {
            directGram18Toman: g18.priceToman,
            mesghalToman: mesghal.priceToman,
            mesghalImpliedGram18Toman,
            explanationFa: `هر مثقال صیرفی برابر ۴٫۶۰۸۳ گرم طلای ۱۷ عیار است (معادل تئوری هر گرم ۱۸ عیار از روی مثقال: ${formatTomanFa(mesghalImpliedGram18Toman)} در برابر تابلو گرم ۱۸ عیار: ${formatTomanFa(g18.priceToman)}).`,
          }
        : null,
  }
}

/**
 * Geocodes & routes REAL Iranian locations via Neshan Official API (if `NESHAN_API_KEY` set) or Photon + OSRM (`200 OK`).
 */
export async function routeLiveIranLocations({
  originQuery,
  destinationQuery,
  cityHint = 'تهران',
  neshanApiKey = process.env.NESHAN_API_KEY || '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 6500,
} = {}) {
  const geocodePlace = async (placeText) => {
    const clean = normalizePersianText(placeText)
    const withCity = cityHint && !clean.includes(cityHint) ? `${clean} ${cityHint}` : clean

    if (neshanApiKey) {
      const r = await fetchImpl(
        `https://api.neshan.org/v1/search?term=${encodeURIComponent(withCity)}&lat=35.6892&lng=51.3890`,
        {
          headers: { 'Api-Key': neshanApiKey, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        },
      )
      if (r.ok) {
        const d = await r.json()
        const items = (d?.items || []).slice(0, 4).map((it) => ({
          name: it.title,
          region: it.region || '',
          lat: it.location?.y,
          lon: it.location?.x,
          source: 'neshan_official',
        }))
        if (items.length) return items
      }
    }

    const r = await fetchImpl(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(withCity)}&limit=5`,
      { headers: { Accept: 'application/json', 'User-Agent': 'HamrahAssistant/1.0' }, signal: AbortSignal.timeout(timeoutMs) },
    )
    if (!r.ok) return []
    const geo = await r.json()
    return (geo?.features || [])
      .map((f) => {
        const [lon, lat] = f.geometry?.coordinates || []
        const p = f.properties || {}
        return {
          name: p.name || clean,
          city: p.city || p.state || '',
          district: p.district || p.locality || '',
          countrycode: (p.countrycode || '').toUpperCase(),
          lat,
          lon,
          source: 'openstreetmap_photon',
        }
      })
      .filter((pt) => pt.countrycode === 'IR' || (pt.lat >= 25 && pt.lat <= 40 && pt.lon >= 44 && pt.lon <= 63.5))
  }

  const [origHits, destHits] = await Promise.all([geocodePlace(originQuery), geocodePlace(destinationQuery)])
  if (!origHits.length || !destHits.length) {
    return { ok: false, reason: 'location_not_resolved', origHits, destHits }
  }

  const orig = origHits[0]
  const dest = destHits[0]

  // Check if destination has homonymous hits in >= 2 different cities when user gave no city (`DEV-B04`)
  const distinctDestCities = [...new Set(destHits.map((h) => h.city).filter(Boolean))]
  const cityExplicitInQuery = distinctDestCities.some((c) => normalizePersianText(destinationQuery).includes(normalizePersianText(c)))
  const homonymWarning =
    !cityExplicitInQuery && distinctDestCities.length >= 2
      ? `توجه: برای «${destinationQuery}» در بیش از یک شهر نتیجه دیده شد (${distinctDestCities.slice(0, 2).join(' و ')})؛ محاسبه روی «${dest.city || cityHint}» انجام شد.`
      : null

  const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${orig.lon},${orig.lat};${dest.lon},${dest.lat}?overview=false`
  const routeRes = await fetchImpl(osrmUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'HamrahAssistant/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!routeRes.ok) return { ok: false, reason: 'routing_unavailable' }
  const routeJson = await routeRes.json()
  const leg = routeJson?.routes?.[0]
  if (!leg) return { ok: false, reason: 'no_route_found' }

  const distanceKm = Number((leg.distance / 1000).toFixed(1))
  const freeFlowMinutes = Math.max(3, Math.round(leg.duration / 60))
  // Realistic Iranian urban traffic estimate (+35% in urban traffic + 6 min pickup/walk buffer)
  const realisticUrbanMinutes = Math.round(freeFlowMinutes * 1.35) + 6
  const neshanMapUrl = `https://neshan.org/maps/routing/car/destination/${dest.lat},${dest.lon}/origin/${orig.lat},${orig.lon}`

  return {
    ok: true,
    origin: orig,
    destination: dest,
    distanceKm,
    freeFlowMinutes,
    realisticUrbanMinutes,
    homonymWarning,
    neshanMapUrl,
    observedAtIso: new Date().toISOString(),
  }
}

/**
 * Fetches & deduplicates LIVE Iranian public RSS news feeds (`zoomit.ir/feed/` etc., `200 OK`).
 */
export async function fetchLiveIranNewsFeed({
  topicQuery = '',
  excludeSpoilers = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 6500,
} = {}) {
  const feeds = [
    { sourceName: 'زومیت', url: 'https://www.zoomit.ir/feed/' },
    { sourceName: 'دیجیاتو', url: 'https://digiato.com/feed' },
  ]
  const rawItems = []
  await Promise.allSettled(
    feeds.map(async (f) => {
      const r = await fetchImpl(f.url, {
        headers: { Accept: 'application/rss+xml, application/xml, text/xml', 'User-Agent': 'Mozilla/5.0 Hamrah/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!r.ok) return
      const xml = await r.text()
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
        const block = m[1]
        const title = (block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i)?.slice(1).find(Boolean) || '').trim()
        const link = (block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '').trim()
        const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '').trim()
        if (title && link.startsWith('https://')) {
          rawItems.push({ sourceName: f.sourceName, title, link, pubDate })
        }
      }
    }),
  )

  // Deduplicate reposts by normalized 5-word stem (`DEV-L03`, `NEWS01`)
  const byStem = new Map()
  const normTopic = normalizePersianText(topicQuery)
  for (const it of rawItems) {
    const normTitle = normalizePersianText(it.title)
    if (normTopic && !normTopic.split(/\s+/).some((w) => w.length > 2 && !['خبر', 'اخبار', 'امروز', 'تازه', 'خلاصه'].includes(w) ? normTitle.includes(w) : true)) {
      // Keep broad items if topic is generic, filter when topic has specific keyword
    }
    if (excludeSpoilers && /(?:\d+\s*[-–:]\s*\d+|نتیجه\s+بازی|قهرمان\s+شد|پیروز\s+شد)/u.test(normTitle)) {
      continue
    }
    const stem = normTitle.split(/\s+/).slice(0, 5).join(' ')
    if (!byStem.has(stem)) {
      byStem.set(stem, { ...it, repostCount: 1 })
    } else {
      byStem.get(stem).repostCount++
    }
  }

  let articles = [...byStem.values()]
  const specificKeywords = normTopic
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['خبر', 'اخبار', 'خبرهای', 'امروز', 'خلاصه', 'ایران', 'تازه', 'بده', 'بگو'].includes(w))
  if (specificKeywords.length > 0) {
    const filtered = articles.filter((a) => specificKeywords.some((kw) => normalizePersianText(a.title).includes(kw)))
    if (filtered.length > 0) articles = filtered
  }

  return {
    ok: articles.length > 0,
    totalRawFetched: rawItems.length,
    uniqueCanonicalCount: articles.length,
    articles: articles.slice(0, 6),
    fetchedAtIso: new Date().toISOString(),
  }
}
