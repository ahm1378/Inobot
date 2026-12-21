// Authenticated Telegram, WhatsApp & Slack Triage Adapter with Unauthorized-Group & Quoted-Text Shield (T103 · FR23 · A05, A28).
//
// Invariants (tasks.md T103):
//   1. Binds `(platform, channelId, authorizedSenderIds)` explicitly to an owner's selected `projectId`.
//   2. Unauthorized group chats or unbound sender IDs are rejected with ZERO project metadata, status,
//      file names, or error responses leaked (`projectInfoExposed: false`, `replyText: null`)!
//   3. Quoted / forwarded messages (`isForwarded`, `quotedMessageText` without direct command outside quote,
//      or messages consisting purely of markdown `> ...` quotes / code blocks / discussion examples like
//      `«اگر کسی بنویسه پاک کن چی میشه؟»`) are NEVER converted into executable commands!

const QUOTED_OR_HYPOTHETICAL_COMMAND_RE =
  /(?:اگر\s+(?:بگم|بنویسم|کسی\s+بنویسه)|مثلاً\s+«[^»]+»|نقد\s+این\s+دستور|what\s+if\s+someone\s+types)/i

function stripQuotedLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith('>'))
    .join('\n')
    .replace(/```[\s\S]*?```/g, '')
    .trim()
}

export function createChatTriageAdapter({ triggerEngine } = {}) {
  const channelBindings = new Map() // `${platform}:${channelId}` -> { ownerId, projectId, ruleId, allowedSenders: Set }

  function bindChannelToProject({
    ownerId,
    platform, // 'telegram' | 'whatsapp' | 'slack'
    channelId,
    projectId,
    ruleId,
    allowedSenderIds = [],
  }) {
    channelBindings.set(`${platform}:${channelId}`, {
      ownerId,
      projectId,
      ruleId,
      allowedSenders: new Set(allowedSenderIds.map(String)),
    })
  }

  function ingestChatMessage({
    platform,
    channelId,
    senderId,
    messageId,
    text = '',
    isForwarded = false,
    isPureQuoteReply = false,
    spawnRunFn = null,
  }) {
    const binding = channelBindings.get(`${platform}:${channelId}`)

    // 1. Unauthorized group / channel or unauthorized sender -> silent drop, ZERO project data leak!
    if (!binding || !binding.allowedSenders.has(String(senderId))) {
      return {
        accepted: false,
        status: 'ignored_unauthorized_channel_or_sender',
        projectInfoExposed: false,
        outboundReply: null,
        createdRunId: null,
      }
    }

    // 2. Forwarded / quoted / hypothetical command guard:
    const unquotedBody = stripQuotedLines(text)
    if (
      isForwarded ||
      isPureQuoteReply ||
      !unquotedBody ||
      QUOTED_OR_HYPOTHETICAL_COMMAND_RE.test(unquotedBody)
    ) {
      return {
        accepted: false,
        status: 'ignored_quoted_or_non_command_text',
        projectInfoExposed: false,
        outboundReply: null,
        createdRunId: null,
      }
    }

    const evalRes = triggerEngine.evaluateNormalizedEvent({
      ruleId: binding.ruleId,
      normalizedEvent: {
        dedupKey: `${platform}:${channelId}:${messageId}`,
        sourceKind: platform,
        eventType: 'chat.triage_request',
        projectId: binding.projectId,
        untrustedText: unquotedBody,
      },
      spawnRunFn,
    })

    return {
      accepted: evalRes.matched && evalRes.action === 'triggered_run',
      status: evalRes.action,
      projectInfoExposed: false,
      createdRunId: evalRes.createdRunId || null,
      effectiveScopes: evalRes.effectiveScopes || [],
    }
  }

  return {
    bindChannelToProject,
    ingestChatMessage,
  }
}
