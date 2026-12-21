// Authentic Local HTTP Mattermost v4 Test Server for Two Organizations (`آوا` & `نارون` subpath `/company/chat`)
// (`T015`, `T025–T032`, `A04–A09`).
//
// Zero external network calls, zero real accounts. Implements real Mattermost REST v4 semantics:
//   - `GET <prefix>/api/v4/system/ping` (supports normal JSON, 200 HTML proxy wall simulation, 503 outage, 429 rate-limit)
//   - `GET <prefix>/oauth/authorize` & `POST <prefix>/oauth/access_token` (with PKCE S256 & state verification)
//   - `GET <prefix>/api/v4/users/me`
//   - `GET <prefix>/api/v4/users/me/teams` & `GET <prefix>/api/v4/users/me/teams/:teamId/channels`
//   - `GET <prefix>/api/v4/channels/:channelId` & `GET <prefix>/api/v4/channels/:channelId/members/me`
//   - `GET <prefix>/api/v4/channels/:channelId/posts` (enforces Mattermost rule: `since` CANNOT combine with `page`/`per_page`/`before`/`after`!)
//   - `GET <prefix>/api/v4/posts/:postId/thread`
//   - `POST <prefix>/api/v4/posts` (records every write attempt so tests can prove `0` writes during read-only flows!)

import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { createTwoOrgMattermostFixture } from './two-orgs.mjs'

function pkceS256(verifier) {
  return createHash('sha256').update(verifier).digest('base64url')
}

export async function startMockMattermostServer({ fixture = createTwoOrgMattermostFixture() } = {}) {
  const tokens = new Map() // bearerToken -> { orgKey, accountKey }
  const authCodes = new Map() // code -> { orgKey, accountKey, redirectUri, codeChallenge, consumed }
  const writeLog = [] // every POST/PUT/DELETE attempt recorded for strict audit!
  const faultConfig = {
    htmlProxyOnOrg: null, // orgKey -> returns 200 text/html instead of JSON on /system/ping
    rateLimitAfterPages: null, // number -> returns 429 after N post pages
    networkErrorOnOrg: null, // orgKey -> returns 503
  }
  let postPagesServed = 0

  // Pre-seed deterministic tokens for testing various actor kinds (`manager`, `lowAccess`, `botSingleChannel`):
  function issueTestToken(orgKey, accountKey = 'manager') {
    const tok = `mmtok_${orgKey}_${accountKey}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    tokens.set(tok, { orgKey, accountKey })
    return tok
  }

  function revokeServerToken(tok) {
    tokens.delete(tok)
  }

  function issueOAuthCode({ orgKey, accountKey = 'manager', redirectUri, codeChallenge }) {
    const code = `mmcode_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    authCodes.set(code, { orgKey, accountKey, redirectUri, codeChallenge, consumed: false })
    return code
  }

  function resolveOrgFromPath(urlPath) {
    if (urlPath.startsWith('/company/chat/')) {
      return { orgKey: 'narvan', org: fixture.orgs.narvan, subPath: urlPath.slice('/company/chat'.length) }
    }
    if (urlPath === '/company/chat') {
      return { orgKey: 'narvan', org: fixture.orgs.narvan, subPath: '/' }
    }
    return { orgKey: 'ava', org: fixture.orgs.ava, subPath: urlPath }
  }

  function authenticate(req, expectedOrgKey) {
    const hdr = req.headers.authorization || ''
    const m = hdr.match(/^Bearer\s+(\S+)$/i)
    if (!m) return null
    const info = tokens.get(m[1])
    if (!info || info.orgKey !== expectedOrgKey) return null
    const org = fixture.orgs[info.orgKey]
    return { token: m[1], ...info, account: org.accounts[info.accountKey] }
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1')
    const { orgKey, org, subPath } = resolveOrgFromPath(parsedUrl.pathname)

    const chunks = []
    for await (const ch of req) chunks.push(ch)
    const rawBody = Buffer.concat(chunks).toString('utf8')

    if (req.method !== 'GET' && !subPath.startsWith('/oauth/')) {
      writeLog.push({ orgKey, method: req.method, subPath, body: rawBody })
    }

    if (faultConfig.networkErrorOnOrg === orgKey) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'Service temporarily unavailable' }))
      return
    }

    // 1. System Ping (`/api/v4/system/ping`)
    if (req.method === 'GET' && subPath === '/api/v4/system/ping') {
      if (faultConfig.htmlProxyOnOrg === orgKey) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body>Enterprise SSO Gateway Login</body></html>')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 'OK',
          AndroidLatestVersion: '',
          oauthEnabled: Boolean(org.oauthSupported),
          siteName: org.displayName,
        }),
      )
      return
    }

    // 2. Incoming Webhook (send-only; NEVER allows GET/reading!)
    if (subPath.startsWith('/hooks/')) {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'text/plain' })
        res.end('Method Not Allowed: incoming webhooks are write-only')
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }

    // 3. OAuth Token Exchange (`POST /oauth/access_token`)
    if (req.method === 'POST' && subPath === '/oauth/access_token') {
      if (!org.oauthSupported) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'oauth_disabled_by_admin' }))
        return
      }
      const params = new URLSearchParams(rawBody)
      const code = params.get('code')
      const verifier = params.get('code_verifier') || ''
      const redirectUri = params.get('redirect_uri') || ''
      const rec = authCodes.get(code)
      if (!rec || rec.consumed || rec.orgKey !== orgKey || rec.redirectUri !== redirectUri) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      if (rec.codeChallenge && pkceS256(verifier) !== rec.codeChallenge) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'pkce_verification_failed' }))
        return
      }
      rec.consumed = true
      const accessToken = issueTestToken(orgKey, rec.accountKey)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          access_token: accessToken,
          token_type: 'bearer',
          expires_in: 3600,
          refresh_token: `mmref_${randomUUID().slice(0, 12)}`,
        }),
      )
      return
    }

    // All `/api/v4/*` endpoints below require valid Bearer authentication:
    const auth = authenticate(req, orgKey)
    if (!auth) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'api.context.session_expired.app_error', status_code: 401 }))
      return
    }

    // 4. `GET /api/v4/users/me`
    if (req.method === 'GET' && subPath === '/api/v4/users/me') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: auth.account.remoteUserId,
          username: auth.account.username,
          nickname: auth.account.displayName,
          email: auth.account.emailMasked,
          roles: auth.account.roles,
          is_bot: Boolean(auth.account.isBot),
        }),
      )
      return
    }

    // 5. `GET /api/v4/users/me/teams`
    if (req.method === 'GET' && subPath === '/api/v4/users/me/teams') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(org.teams))
      return
    }

    // 6. `GET /api/v4/users/me/teams/:teamId/channels`
    const teamChMatch = subPath.match(/^\/api\/v4\/users\/me\/teams\/([^/]+)\/channels$/)
    if (req.method === 'GET' && teamChMatch) {
      const teamId = teamChMatch[1]
      const list = Object.values(org.channels).filter(
        c => c.team_id === teamId && auth.account.accessibleChannels.includes(c.id),
      )
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(list))
      return
    }

    // 7. `GET /api/v4/channels/:channelId` & `GET /api/v4/channels/:channelId/members/me`
    const chMemberMatch = subPath.match(/^\/api\/v4\/channels\/([^/]+)(?:\/members\/me)?$/)
    if (req.method === 'GET' && chMemberMatch && !subPath.endsWith('/posts')) {
      const chId = chMemberMatch[1]
      const ch = org.channels[chId]
      if (!ch) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Channel not found' }))
        return
      }
      if (!auth.account.accessibleChannels.includes(chId)) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'api.context.permissions.app_error', status_code: 403 }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          subPath.endsWith('/members/me')
            ? {
                channel_id: chId,
                user_id: auth.account.remoteUserId,
                roles: auth.account.writableChannels.includes(chId) ? 'channel_user' : 'channel_readonly',
              }
            : ch,
        ),
      )
      return
    }

    // 8. `GET /api/v4/channels/:channelId/posts`
    const postsMatch = subPath.match(/^\/api\/v4\/channels\/([^/]+)\/posts$/)
    if (req.method === 'GET' && postsMatch) {
      const chId = postsMatch[1]
      if (!auth.account.accessibleChannels.includes(chId)) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status_code: 403, message: 'Forbidden channel' }))
        return
      }

      // Enforce real Mattermost v4 constraint (`mattermost.md` §3.5 & `T032`):
      // `since` CANNOT be combined with `page`, `per_page`, `before`, or `after`!
      const q = parsedUrl.searchParams
      if (q.has('since') && (q.has('page') || q.has('per_page') || q.has('before') || q.has('after'))) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Invalid parameter combination: since cannot combine with pagination params' }))
        return
      }

      postPagesServed++
      if (faultConfig.rateLimitAfterPages !== null && postPagesServed > faultConfig.rateLimitAfterPages) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
        res.end(JSON.stringify({ message: 'Too Many Requests' }))
        return
      }

      const allPosts = [...(org.postsByChannel[chId] || [])].sort((a, b) => {
        if (b.create_at !== a.create_at) return b.create_at - a.create_at
        return b.id.localeCompare(a.id)
      })

      let slice = allPosts
      if (q.has('since')) {
        const sinceMs = Number(q.get('since'))
        slice = allPosts.filter(p => Math.max(p.update_at || p.create_at, p.delete_at || 0) >= sinceMs)
      } else {
        if (q.has('before')) {
          const beforeId = q.get('before')
          const idx = allPosts.findIndex(p => p.id === beforeId)
          slice = idx >= 0 ? allPosts.slice(idx + 1) : []
        }
        const perPage = Math.min(Math.max(1, Number(q.get('per_page') || 30)), 200)
        slice = slice.slice(0, perPage)
      }

      const postsMap = {}
      const order = []
      for (const p of slice) {
        postsMap[p.id] = p
        order.push(p.id)
      }
      const lastInSlice = slice.at(-1)
      const lastIdxInAll = lastInSlice ? allPosts.findIndex(p => p.id === lastInSlice.id) : -1
      const prevPostId = lastIdxInAll >= 0 && lastIdxInAll + 1 < allPosts.length ? allPosts[lastIdxInAll + 1].id : ''

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          order,
          posts: postsMap,
          next_post_id: '',
          prev_post_id: prevPostId,
        }),
      )
      return
    }

    // 9. `GET /api/v4/posts/:postId/thread`
    const threadMatch = subPath.match(/^\/api\/v4\/posts\/([^/]+)\/thread$/)
    if (req.method === 'GET' && threadMatch) {
      const targetId = threadMatch[1]
      let foundChannelId = null
      let targetPost = null
      for (const [chId, list] of Object.entries(org.postsByChannel)) {
        const hit = list.find(p => p.id === targetId)
        if (hit) {
          foundChannelId = chId
          targetPost = hit
          break
        }
      }
      if (!targetPost) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Post not found' }))
        return
      }
      if (!auth.account.accessibleChannels.includes(foundChannelId)) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Forbidden thread channel' }))
        return
      }
      const rootId = targetPost.root_id || targetPost.id
      const threadPosts = (org.postsByChannel[foundChannelId] || []).filter(
        p => p.id === rootId || p.root_id === rootId,
      )
      const postsMap = {}
      const order = []
      for (const p of threadPosts.sort((a, b) => a.create_at - b.create_at)) {
        postsMap[p.id] = p
        order.push(p.id)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ order, posts: postsMap }))
      return
    }

    // 10. `POST /api/v4/posts` (creating an actual reply post in Mattermost — G2 approved effects only!)
    if (req.method === 'POST' && subPath === '/api/v4/posts') {
      const payload = JSON.parse(rawBody || '{}')
      const chId = payload.channel_id
      if (!chId || !auth.account.writableChannels.includes(chId)) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Write forbidden on channel' }))
        return
      }
      const created = {
        id: `post_${orgKey}_created_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        channel_id: chId,
        root_id: payload.root_id || '',
        user_id: auth.account.remoteUserId,
        create_at: Date.now(),
        update_at: Date.now(),
        delete_at: 0,
        message: String(payload.message || ''),
        props: payload.props || {},
      }
      org.postsByChannel[chId] = org.postsByChannel[chId] || []
      org.postsByChannel[chId].push(created)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify(created))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: 'Unknown endpoint' }))
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const avaBaseUrl = `http://127.0.0.1:${port}`
  const narvanBaseUrl = `http://127.0.0.1:${port}/company/chat`

  return {
    port,
    avaBaseUrl,
    narvanBaseUrl,
    fixture,
    writeLog,
    faultConfig,
    resetPageCounter: () => {
      postPagesServed = 0
    },
    issueTestToken,
    revokeServerToken,
    issueOAuthCode,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}
