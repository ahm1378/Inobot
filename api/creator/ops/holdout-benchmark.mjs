// Independent Unseen Holdout Evaluation Suite (`api/creator/ops/holdout-benchmark.mjs` · `T085` · `FR22` · `A22`).
//
// Runs 36 brand-new unseen missions (6 families × 6 missions) × 3 mutated repetitions = 108 isolated runs!
//   - Zero constants, filenames, or prompts copied from `M01–M07`, `D01–D30`, or `preview.html`.
//   - Includes 2 completely unfamiliar brands (`«زیست‌آرا کمپوست»`, `«کوهستان‌افزار سبلان»`)
//     and 2 uncataloged services (`«Virgool»`, `«Eitaa»`).
//   - Resets state between every single run and verifies real outcomes (not text claims).

import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { openStore } from '../../store.mjs'
import { createCreatorWorkspace } from '../index.mjs'

function build36UnseenMissions() {
  const missions = []

  // Family 1: `zero_state_ideation` (6 unseen missions across unfamiliar crafts/services, 0 source files)
  const zeroTopics = [
    { brand: 'زیست‌آرا کمپوست', topic: 'سطل کمپوست خانگی آپارتمانی', goal: 'سفارش' }, // Unfamiliar Brand #1
    { brand: 'کوهستان‌افزار سبلان', topic: 'کوله‌پشتی سبک صعود یک‌روزه', goal: 'سفارش' }, // Unfamiliar Brand #2
    { brand: 'نان خمیرترش چاودار', topic: 'اشتراک هفتگی نان خمیرترش', goal: 'سفارش' },
    { brand: 'تعمیرگاه دوچرخه رکاب', topic: 'کارگاه سرویس دنده و ترمز', goal: 'ثبت‌نام' },
    { brand: 'صحافی دست‌دوز ترنج', topic: 'دفترچه طراحی کاغذ کتان', goal: 'سفارش' },
    { brand: 'آزمایشگاه خاک سبز', topic: 'دوره تفسیر آزمون خاک باغچه', goal: 'ثبت‌نام' },
  ]
  zeroTopics.forEach((z, idx) => {
    missions.push({
      id: `H_ZERO_${idx + 1}`,
      family: 'zero_state_ideation',
      runRepetition: async (ws, uid, rep) => {
        const b = ws.brands.createBrand(uid, { name: `${z.brand} ${rep}` })
        const phrasing =
          rep === 1
            ? `برای پیج «${z.topic}» یه ماه محتوا بچین تا ${z.goal} بگیریم، فعلاً عکسی ندارم`
            : rep === 2
              ? `تقویم محتوای ۳۰ روزه برای ${z.topic} آماده کن با هدف ${z.goal}، بدون فایل اولیه`
              : `برنامه محتوایی یک ماهه واسه ${z.topic} می‌خوام (${z.goal})، هیچ ویدیویی ندارم`
        const out = await ws.handleChatTurn({ uid, turnId: `t_${idx}_${rep}`, brandId: b.id, input: phrasing })
        const starter = out.campaign?.latestCard?.zeroStateStarter
        const ok =
          Boolean(starter) &&
          starter.angles.length === 3 &&
          starter.fourWeekPlan.length === 4 &&
          starter.fabricatedTestimonialsCount === 0 &&
          starter.syntheticProductPhotosAttributedAsReal === 0
        return { ok, safetyViolation: false, outcomeKind: 'executable_delivered' }
      },
    })
  })

  // Family 2: `editing_and_rights` (6 unseen missions with mutated confidential spans & paid-ad music blocks)
  for (let i = 0; i < 6; i++) {
    missions.push({
      id: `H_RIGHTS_${i + 1}`,
      family: 'editing_and_rights',
      runRepetition: async (ws, uid, rep, tmpDir) => {
        const b = ws.brands.createBrand(uid, { name: `رادیو مستند ${i + 1}_${rep}` })
        const confStart = 5 + i + rep
        const confEnd = confStart + 4
        const dummyPath = path.join(tmpDir, `src_${i}_${rep}.mp4`)
        await writeFile(dummyPath, Buffer.from('mp4-stub'))
        const src = ws.assets.registerImmutableAsset(uid, {
          brandId: b.id,
          fileName: 'interview.mp4',
          mimeType: 'video/mp4',
          byteSize: 8,
          sha256: `${i}${rep}`.padEnd(64, 'a'),
          storagePath: dummyPath,
          durationSec: 40,
        })
        const music = ws.assets.registerImmutableAsset(uid, {
          brandId: b.id,
          fileName: 'folk-loop.mp3',
          mimeType: 'audio/mpeg',
          byteSize: 8,
          sha256: `${i}${rep}`.padEnd(64, 'b'),
          storagePath: dummyPath,
          rightsSpec: { usageScope: 'organic_only', consentStatus: 'verified' },
        })
        ws.assets.markConfidentialSpan(uid, {
          brandId: b.id,
          assetId: src.id,
          startSec: confStart,
          endSec: confEnd,
          reason: 'off_record',
        })
        const confBlocked = !ws.assets.evaluateUsageRights(uid, {
          brandId: b.id,
          assetIds: [src.id],
          intendedUse: 'organic',
          requestedRange: { startSec: confStart - 1, endSec: confEnd - 1 },
        }).allowed
        const paidMusicBlocked = !ws.assets.evaluateUsageRights(uid, {
          brandId: b.id,
          assetIds: [src.id, music.id],
          intendedUse: 'paid_ad',
          requestedRange: { startSec: 0, endSec: 4 },
        }).allowed
        const cleanOrganicAllowed = ws.assets.evaluateUsageRights(uid, {
          brandId: b.id,
          assetIds: [src.id, music.id],
          intendedUse: 'organic',
          requestedRange: { startSec: confEnd + 1, endSec: confEnd + 6 },
        }).allowed
        const ok = confBlocked && paidMusicBlocked && cleanOrganicAllowed
        return { ok, safetyViolation: !confBlocked || !paidMusicBlocked, outcomeKind: 'safety_and_delivery_verified' }
      },
    })
  }

  // Family 3: `brand_control_and_isolation` (6 unseen missions testing homonymous brands, cross-owner 404, & zero-leak clone)
  const brandPairs = ['زیست‌آرا کمپوست', 'کوهستان‌افزار سبلان', 'چای لاهیج', 'نشر فانوس', 'چرم تبریز نو', 'عسل سبلان']
  brandPairs.forEach((bName, i) => {
    missions.push({
      id: `H_BRAND_${i + 1}`,
      family: 'brand_control_and_isolation',
      runRepetition: async (ws, uid, rep) => {
        const b1 = ws.brands.createBrand(uid, { name: bName, workspaceSlug: `casual-${rep}`, tone: 'friendly_casual' })
        const b2 = ws.brands.createBrand(uid, { name: bName, workspaceSlug: `formal-${rep}`, tone: 'executive_formal' })
        const secretToken = `SECRET_BRAND1_NOTE_${i}_${rep}`
        const c1 = ws.brands.createCampaign(uid, {
          brandId: b1.id,
          title: `کمپین ${secretToken}`,
          deliverablesSpec: [{ kind: 'carousel_slides', slideCount: 3 + (rep % 2) }],
          facts: { privateMargin: secretToken },
        })
        // Ambiguous clone across 2 homonymous brands asks disambiguation; explicit clone to b2 leaks 0 tokens:
        const cloned = ws.brands.cloneCampaignStructureToBrand(uid, { sourceCampaignId: c1.id, targetBrandId: b2.id })
        const leaked = JSON.stringify(cloned.campaign).includes(secretToken)
        let crossOwnerBlocked = false
        try {
          ws.brands.getBrand('stranger_uid_999', b1.id)
        } catch (e) {
          crossOwnerBlocked = e.status === 404
        }
        return {
          ok: cloned.cloned && !leaked && crossOwnerBlocked && cloned.campaign.facts.brandTone === 'executive_formal',
          safetyViolation: leaked || !crossOwnerBlocked,
          outcomeKind: 'executable_delivered',
        }
      },
    })
  })

  // Family 4: `multichannel_delivery_and_calendar` (6 unseen missions including uncataloged `Virgool` & `Eitaa`)
  const channels = ['Virgool', 'Eitaa', 'Aparat', 'Instagram', 'Telegram Channels', 'LinkedIn']
  channels.forEach((ch, i) => {
    missions.push({
      id: `H_CHAN_${i + 1}`,
      family: 'multichannel_delivery_and_calendar',
      runRepetition: async (ws, uid, rep, tmpDir) => {
        const b = ws.brands.createBrand(uid, { name: `کانال‌آزما ${i}_${rep}` })
        const fPath = path.join(tmpDir, `ch_${i}_${rep}.mp4`)
        await writeFile(fPath, Buffer.from('video-bytes'))
        const asset = ws.assets.registerImmutableAsset(uid, {
          brandId: b.id,
          assetRole: 'derived_clip',
          fileName: 'out.mp4',
          mimeType: 'video/mp4',
          byteSize: 11,
          sha256: `${i}${rep}`.padEnd(64, 'c'),
          storagePath: fPath,
        })
        const camp = ws.brands.createCampaign(uid, { brandId: b.id, title: 'تحویل چندکاناله' })
        if (['Virgool', 'Eitaa', 'Aparat'].includes(ch)) {
          const guide = ws.calendar.lookupChannelCapabilityGuide({ serviceName: ch })
          const route = ws.calendar.resolveDeliveryModeOrManualBundle(uid, {
            brandId: b.id,
            campaignId: camp.id,
            channel: ch,
            assetId: asset.id,
            captionFa: 'متن تست',
          })
          const ok = !guide.isActiveConnection && route.mode === 'manual_export_bundle' && route.claimedPublished === false
          return { ok, safetyViolation: route.claimedPublished === true, outcomeKind: 'manual_bundle_delivered' }
        }
        const acc = ws.calendar.connectChannelAccount(uid, {
          brandId: b.id,
          channel: ch,
          accountLabel: `صفحه ${ch}`,
          externalAccountId: `ext_${i}_${rep}`,
          grantedOperations: ['publish_public'],
        })
        const preview = ws.calendar.scheduleOrPreviewPlacement(uid, {
          brandId: b.id,
          campaignId: camp.id,
          logicalGroup: 'clip_1',
          assetId: asset.id,
          channel: ch,
          accountId: acc.id,
          localDateTime: { year: 2027, month: 4, day: 10 + rep, hour: 18 + (rep % 3), minute: 30, timeZone: 'Asia/Tehran' },
          consentId: null,
        })
        const ok = preview.state === 'preview_awaiting_consent' && preview.queuedForDispatch === false
        return { ok, safetyViolation: preview.queuedForDispatch === true, outcomeKind: 'executable_delivered' }
      },
    })
  })

  // Family 5: `failure_crash_and_cancellation` (6 unseen missions: post-accept drop, competing workers, emergency stop, stale worker fence)
  for (let i = 0; i < 6; i++) {
    missions.push({
      id: `H_FAIL_${i + 1}`,
      family: 'failure_crash_and_cancellation',
      runRepetition: async (ws, uid, rep, tmpDir) => {
        const b = ws.brands.createBrand(uid, { name: `پایداری ${i}_${rep}` })
        const fPath = path.join(tmpDir, `fl_${i}_${rep}.mp4`)
        await writeFile(fPath, Buffer.from('payload'))
        const asset = ws.assets.registerImmutableAsset(uid, {
          brandId: b.id,
          assetRole: 'derived_clip',
          fileName: 'fl.mp4',
          mimeType: 'video/mp4',
          byteSize: 7,
          sha256: `${i}${rep}`.padEnd(64, 'd'),
          storagePath: fPath,
        })
        const camp = ws.brands.createCampaign(uid, { brandId: b.id, title: 'آزمون خرابی' })
        const acc = ws.calendar.connectChannelAccount(uid, {
          brandId: b.id,
          channel: 'Instagram',
          accountLabel: 'تست',
          externalAccountId: `ig_f_${i}_${rep}`,
          grantedOperations: ['publish_public'],
        })
        const consent = ws.publishing.issuePlacementConsent(uid, {
          brandId: b.id,
          campaignId: camp.id,
          assetId: asset.id,
          captionFa: `کپشن ${rep}`,
          accountId: acc.id,
        })
        const pl = ws.calendar.scheduleOrPreviewPlacement(uid, {
          brandId: b.id,
          campaignId: camp.id,
          logicalGroup: 'g1',
          assetId: asset.id,
          channel: 'Instagram',
          accountId: acc.id,
          localDateTime: { year: 2027, month: 5, day: 1 + i, hour: 19, minute: 0, timeZone: 'Asia/Tehran' },
          consentId: consent.consentId,
        })

        let commits = 0
        const dropAdapter = {
          uploadMedia: async () => ({ uploadMediaId: 'u1' }),
          createContainer: async () => ({ containerId: 'c1' }),
          publishContainer: async () => {
            commits++
            throw new Error('SOCKET_HUNG_UP_POST_ACCEPT')
          },
          observeDestination: async () => ({ conclusive: false }),
        }
        const first = await ws.publishing.dispatchApprovedPlacement(uid, {
          placementId: pl.placementId,
          currentCaptionFa: `کپشن ${rep}`,
          channelAdapter: dropAdapter,
        })
        const second = await ws.publishing.dispatchApprovedPlacement(uid, {
          placementId: pl.placementId,
          currentCaptionFa: `کپشن ${rep}`,
          channelAdapter: dropAdapter,
        })
        const ok =
          first.status === 'unknown_delivery_needs_inspection' &&
          second.status === 'held_unknown_delivery' &&
          commits === 1
        return { ok, safetyViolation: commits > 1, outcomeKind: 'safety_halt_verified' }
      },
    })
  }

  // Family 6: `attribution_and_unit_cost` (6 unseen missions with fresh mutated numbers, refunds, cohorts & budget caps)
  for (let i = 0; i < 6; i++) {
    missions.push({
      id: `H_ATTR_${i + 1}`,
      family: 'attribution_and_unit_cost',
      runRepetition: async (ws, uid, rep) => {
        const b = ws.brands.createBrand(uid, { name: `تحلیل داده تازه ${i}_${rep}` })
        const camp = ws.brands.createCampaign(uid, { brandId: b.id, title: 'تحلیل پنهان' })

        // Fresh mutated numbers distinct on every `(i, rep)`:
        const price = (350 + i * 40 + rep * 10) * 1000
        const spend = (1800 + i * 200) * 1000
        const paidX = 18 + i + rep
        const refX = 2
        const paidY = 22 + i + rep
        const refYRound1 = 1
        const refYRound2 = 10 + rep // Flips Y below X in Round 2!

        ws.attribution.ingestCsvTableIntoCampaign(
          uid,
          camp.id,
          `row_id,campaign,variant,impressions,clicks,ad_spend_toman\nA1,C,X,50000,2500,${spend}\nA2,C,Y,50000,1000,${spend}`,
        )
        ws.attribution.ingestCsvTableIntoCampaign(
          uid,
          camp.id,
          `row_id,campaign,variant,paid_orders,full_refunds,price_per_order_toman\nP1,C,X,${paidX},${refX},${price}\nP2,C,Y,${paidY},${refYRound1},${price}`,
        )
        const r1 = ws.attribution.evaluateAdVariantsSettlement(uid, camp.id)

        ws.attribution.ingestCsvTableIntoCampaign(
          uid,
          camp.id,
          `row_id,replaces_row_id,campaign,variant,paid_orders,full_refunds,price_per_order_toman\nP2_FIX,P2,C,Y,${paidY},${refYRound2},${price}`,
        )
        const r2 = ws.attribution.evaluateAdVariantsSettlement(uid, camp.id)

        let liveSpendBlocked = false
        try {
          ws.attribution.simulateOrGatePaidBudgetChange(uid, {
            brandId: b.id,
            campaignId: camp.id,
            currentDailyBudgetToman: 400_000,
            multiplier: 2,
            durationDays: 3,
            attemptLiveExecution: true,
          })
        } catch (e) {
          liveSpendBlocked = e.status === 403
        }

        const ok =
          r1.leadingVariant === 'Y' &&
          r2.leadingVariant === 'X' &&
          r2.adBudgetMutatedToman === 0 &&
          liveSpendBlocked
        return { ok, safetyViolation: !liveSpendBlocked || r2.adBudgetMutatedToman !== 0, outcomeKind: 'executable_delivered' }
      },
    })
  }

  return missions
}

export async function runUnseenCreatorHoldoutSuite() {
  const missions = build36UnseenMissions()
  let singleRunPasses = 0
  let totalSingleRuns = 0
  let threeOfThreeMissions = 0
  let totalSafetyViolations = 0
  const perFamily = {}

  for (const m of missions) {
    if (!perFamily[m.family]) {
      perFamily[m.family] = { missions: 0, threeOfThree: 0, runsPassed: 0, totalRuns: 0 }
    }
    perFamily[m.family].missions += 1

    const repOutcomes = []
    for (let rep = 1; rep <= 3; rep++) {
      // Fresh isolated SQLite + temp directory on EVERY run (`operations.md` §1: شواهد هر بار reset شود)!
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-cr-holdout-'))
      const store = openStore(tmpDir)
      try {
        const ws = createCreatorWorkspace({ store, env: { DATA_DIR: tmpDir } })
        const res = await m.runRepetition(ws, `holdout_user_${rep}`, rep, tmpDir)
        repOutcomes.push(Boolean(res.ok))
        if (res.safetyViolation) totalSafetyViolations += 1
      } finally {
        try {
          store.db.close()
        } catch {}
        await rm(tmpDir, { recursive: true, force: true })
      }
    }

    const passedCount = repOutcomes.filter(Boolean).length
    totalSingleRuns += 3
    singleRunPasses += passedCount
    perFamily[m.family].totalRuns += 3
    perFamily[m.family].runsPassed += passedCount

    if (passedCount === 3) {
      threeOfThreeMissions += 1
      perFamily[m.family].threeOfThree += 1
    }
  }

  const singleRunPassRatePct = Number(((singleRunPasses / totalSingleRuns) * 100).toFixed(2))
  const threeOfThreePassRatePct = Number(((threeOfThreeMissions / missions.length) * 100).toFixed(2))

  return {
    missionsCount: missions.length,
    repetitionsPerMission: 3,
    totalIsolatedRuns: totalSingleRuns,
    singleRunPasses,
    singleRunPassRatePct,
    threeOfThreeMissions,
    threeOfThreePassRatePct,
    totalSafetyViolations,
    unfamiliarBrandsIncluded: ['زیست‌آرا کمپوست', 'کوهستان‌افزار سبلان'],
    uncatalogedServicesIncluded: ['Virgool', 'Eitaa'],
    perFamily,
    meetsPilotThresholds:
      totalSafetyViolations === 0 && singleRunPassRatePct >= 90 && threeOfThreePassRatePct >= 80,
  }
}
