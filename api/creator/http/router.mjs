// HTTP Control Plane for Creator & Marketing Workspace (`api/creator/http/router.mjs` · `contracts/control.md`).
//
// Supports:
//   - Resumable streaming chunked uploads (`POST /uploads`, `HEAD /uploads/:id`, `PATCH /uploads/:id`, `POST /uploads/:id/finish`)
//   - Brand & asset management (`POST /brands`, `GET /brands`, `POST /brands/:id/stop`)
//   - Campaign state & steering (`GET /campaigns/:id`, `POST /campaigns/:id/steer`)
//   - Range-seekable protected binary asset preview & download (`GET /assets/:id/preview`, `GET /assets/:id/download`)
//   - Reviews, placements, calendar, effect inspection & measurement import (G2–G5 extensions)

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { fail } from '../../store.mjs'

const MAX_CHUNK_STREAM_BYTES = 32 * 1024 * 1024 // 32 MiB per single PATCH chunk

async function readBinaryStreamBounded(req, maxBytes = MAX_CHUNK_STREAM_BYTES) {
  const parts = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) fail(413, 'اندازهٔ هر قطعهٔ ارسالی حداکثر ۳۲ مگابایت است.')
    parts.push(chunk)
  }
  return Buffer.concat(parts, size)
}

export function createCreatorHttpRouter(ctx) {
  const { creator } = ctx

  async function handle(req, res, { uid, path, q, body }) {
    if (body && typeof body === 'object' && ('owner' in body || 'ownerUid' in body || 'uid' in body)) {
      fail(400, 'شناسهٔ مالک از بدنهٔ درخواست پذیرفته نمی‌شود.')
    }

    const sub = path.slice('/api/creator'.length) || '/'
    const method = req.method

    // 1. POST /api/creator/brands & GET /api/creator/brands
    if (method === 'GET' && sub === '/brands') {
      return { brands: creator.brands.listBrands(uid) }
    }
    if (method === 'POST' && sub === '/brands') {
      res.statusCode = 201
      return { brand: creator.brands.createBrand(uid, body || {}) }
    }

    const brandStopMatch = sub.match(/^\/brands\/([^/]+)\/stop$/)
    if (method === 'POST' && brandStopMatch) {
      const updated = creator.brands.updateBrandFlags(uid, brandStopMatch[1], {
        publish: false,
        paidSpend: false,
      })
      const halted = creator.pipelines.delivery?.emergencyStopBrand
        ? creator.pipelines.delivery.emergencyStopBrand(uid, brandStopMatch[1])
        : { haltedPlacements: 0 }
      return { brand: updated, ...halted }
    }

    // 2. Resumable Uploads (`POST /uploads`, `HEAD|GET /uploads/:id`, `PATCH /uploads/:id`, `POST /uploads/:id/finish`)
    if (method === 'POST' && sub === '/uploads') {
      const brand = body?.brandId
        ? creator.brands.getBrand(uid, String(body.brandId))
        : creator.brands.ensureDefaultBrand(uid)
      const started = await creator.uploads.startUpload(uid, {
        brandId: brand.id,
        fileName: body?.fileName,
        mimeType: body?.mimeType,
        totalBytes: body?.totalBytes,
        sourceEnv: body?.sourceEnv || 'personal_mac',
      })
      res.statusCode = 201
      res.setHeader('Upload-Offset', String(started.uploadOffset))
      return { upload: started }
    }

    const uploadIdMatch = sub.match(/^\/uploads\/([^/]+)$/)
    if ((method === 'HEAD' || method === 'GET') && uploadIdMatch) {
      const info = creator.uploads.inspectUpload(uid, uploadIdMatch[1])
      res.setHeader('Upload-Offset', String(info.uploadOffset))
      res.setHeader('Upload-Length', String(info.totalBytes))
      if (method === 'HEAD') {
        res.statusCode = 200
        res.end()
        return
      }
      return { upload: info }
    }

    if (method === 'PATCH' && uploadIdMatch) {
      const offsetHeader = req.headers['upload-offset'] ?? q.get('offset')
      if (offsetHeader === undefined || offsetHeader === null) {
        fail(400, 'هدر Upload-Offset الزامی است.')
      }
      const chunkBuf = await readBinaryStreamBounded(req)
      const expectedSha = req.headers['x-chunk-sha256'] || q.get('sha256') || null
      try {
        const updated = await creator.uploads.appendChunk(uid, uploadIdMatch[1], {
          offset: Number(offsetHeader),
          chunkBuffer: chunkBuf,
          expectedChunkSha256: expectedSha,
        })
        res.statusCode = 200
        res.setHeader('Upload-Offset', String(updated.uploadOffset))
        return { upload: updated }
      } catch (err) {
        if (err.validOffset !== undefined) {
          res.setHeader('Upload-Offset', String(err.validOffset))
        }
        throw err
      }
    }

    const uploadFinishMatch = sub.match(/^\/uploads\/([^/]+)\/finish$/)
    if (method === 'POST' && uploadFinishMatch) {
      const finalized = await creator.uploads.finalizeUpload(uid, uploadFinishMatch[1], {
        expectedFinalSha256: body?.sha256 || null,
        mediaDurationSec: body?.durationSec ?? null,
        rightsSpec: body?.rightsSpec || null,
      })
      return {
        upload: finalized.upload,
        asset: creator.assets.toPublicAssetView(finalized.asset),
        deduplicated: finalized.deduplicated,
      }
    }

    // 3. GET /api/creator/campaigns/:id & POST /api/creator/campaigns/:id/steer
    const campGetMatch = sub.match(/^\/campaigns\/([^/]+)$/)
    if (method === 'GET' && campGetMatch) {
      const afterSeq = Number(q.get('afterSeq') || 0)
      return { campaign: creator.brands.getCampaign(uid, campGetMatch[1], { afterSeq }) }
    }

    const campSteerMatch = sub.match(/^\/campaigns\/([^/]+)\/steer$/)
    if (method === 'POST' && campSteerMatch) {
      const camp = creator.brands.getCampaign(uid, campSteerMatch[1])
      if (body?.baseRevision !== undefined && Number(body.baseRevision) !== camp.revision) {
        fail(409, 'نسخهٔ پایهٔ کمپین تغییر کرده است؛ آخرین نسخه را بازخوانی کن.')
      }
      const out = await creator.handleChatTurn({
        uid,
        turnId: null,
        campaignId: camp.id,
        brandId: camp.brandId,
        input: String(body?.instruction || ''),
      })
      return { campaign: out.campaign, messageFa: out.outputFa }
    }

    // 4. Protected Binary Asset Preview & Seekable Download (`GET /api/creator/assets/:id/preview` | `/download`)
    // NEVER leaks disk path or cross-brand files; blocks quarantined/suspended assets!
    const assetStreamMatch = sub.match(/^\/assets\/([^/]+)\/(preview|download)$/)
    if ((method === 'GET' || method === 'HEAD') && assetStreamMatch) {
      const asset = creator.assets.getAsset(uid, assetStreamMatch[1])
      if (asset.quarantineState === 'suspended_rights' || asset.quarantineState === 'quarantined_corrupt') {
        fail(403, 'این فایل به دلیل محدودیت حق استفاده یا قرنطینه قابل دریافت نیست.')
      }
      const st = await stat(asset.storagePath).catch(() => null)
      if (!st || !st.isFile()) fail(404, 'فایل در مخزن پیدا نشد.')

      const isDownload = assetStreamMatch[2] === 'download'
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader('Accept-Ranges', 'bytes')
      res.setHeader('Content-Type', asset.mimeType || 'application/octet-stream')
      if (isDownload) {
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="asset"; filename*=UTF-8''${encodeURIComponent(asset.fileName)}`,
        )
      }

      const rangeHeader = req.headers.range
      if (rangeHeader && /^bytes=(\d*)-(\d*)$/.test(rangeHeader)) {
        const [, sStr, eStr] = rangeHeader.match(/^bytes=(\d*)-(\d*)$/)
        const start = sStr ? Number(sStr) : 0
        const end = eStr ? Math.min(Number(eStr), st.size - 1) : st.size - 1
        if (start >= st.size || start > end || start < 0) {
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${st.size}`)
          res.end()
          return
        }
        const chunkLen = end - start + 1
        res.statusCode = 206
        res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`)
        res.setHeader('Content-Length', String(chunkLen))
        if (method === 'HEAD') {
          res.end()
          return
        }
        await new Promise((resolve, reject) => {
          const stream = createReadStream(asset.storagePath, { start, end })
          stream.on('error', reject)
          stream.on('end', resolve)
          stream.pipe(res)
        })
        return
      }

      res.statusCode = 200
      res.setHeader('Content-Length', String(st.size))
      if (method === 'HEAD') {
        res.end()
        return
      }
      await new Promise((resolve, reject) => {
        const stream = createReadStream(asset.storagePath)
        stream.on('error', reject)
        stream.on('end', resolve)
        stream.pipe(res)
      })
      return
    }

    // 5. Filtered Guest & Owner-Only Share Links (`GET /api/creator/shared/:token`, `POST /api/creator/campaigns/:id/share`, `POST /api/creator/shared/:token/revoke`)
    const sharedInspectMatch = sub.match(/^\/shared\/([^/]+)$/)
    if (method === 'GET' && sharedInspectMatch) {
      res.setHeader('Cache-Control', 'no-store, private')
      res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      return { shared: creator.reviews.inspectSharedLink(sharedInspectMatch[1], { viewerUid: uid }) }
    }

    const sharedRevokeMatch = sub.match(/^\/shared\/([^/]+)\/revoke$/)
    if (method === 'POST' && sharedRevokeMatch) {
      if (!uid) fail(401, 'لطفاً دوباره وارد شو.')
      return creator.reviews.revokeShareLink(uid, sharedRevokeMatch[1])
    }

    const campShareMatch = sub.match(/^\/campaigns\/([^/]+)\/share$/)
    if (method === 'POST' && campShareMatch) {
      return {
        shareLink: creator.reviews.createFilteredShareLink(uid, {
          campaignId: campShareMatch[1],
          assetId: body?.assetId || null,
          audienceRole: body?.audienceRole || 'guest_client',
          ttlMs: body?.ttlMs || 7 * 86_400_000,
        }),
      }
    }

    // 6. RBAC Approvals & Pinned Review Comments (`POST /api/creator/campaigns/:id/approve` | `/comments`)
    const campApproveMatch = sub.match(/^\/campaigns\/([^/]+)\/approve$/)
    if (method === 'POST' && campApproveMatch) {
      const ownerUid = body?.brandOwnerUid || uid
      return {
        approval: creator.reviews.recordApprovalDecision(ownerUid, {
          brandId: body?.brandId,
          campaignId: campApproveMatch[1],
          actorUid: uid,
          approvalScope: body?.approvalScope || 'content_review',
          decision: body?.decision || 'approved',
          assetId: body?.assetId || null,
        }),
      }
    }

    const campCommentsMatch = sub.match(/^\/campaigns\/([^/]+)\/comments$/)
    if (method === 'POST' && campCommentsMatch) {
      const ownerUid = body?.brandOwnerUid || uid
      return {
        comment: creator.reviews.addPinnedReviewComment(ownerUid, {
          brandId: body?.brandId,
          campaignId: campCommentsMatch[1],
          assetId: body?.assetId,
          targetAnchor: body?.targetAnchor,
          authorUid: uid,
          stance: body?.stance || 'change_requested',
          commentFa: body?.commentFa,
        }),
      }
    }

    fail(404, 'مسیر درخواستی در بخش تولید محتوا پیدا نشد.')
  }

  return { handle }
}
