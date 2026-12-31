/**
 * R1-B1（W1-2）：OneBot 入站事件 → `NormalizedInbound`（schema v1 输入侧切片）。
 *
 * 硬约束（接口契约 v1.0 §3、§2.2）：
 *   - 身份字段只从 OneBot 解析后的结构（message.userId / groupId / messageId）取，
 *     正文里自称 owner/admin 的文字一律不采信；
 *   - `event_key` 由 `bot_id + channel + conversation_id + source_event_id` 组成，
 *     不含 `adapter_instance_id`：桥重连/热装不得改变 key；
 *   - `message_id` 接受非空字符串或安全整数（含负数，如 SnowLuma 数字 id），
 *     统一无损规范成字符串；非法形状 fail-closed，不套 QQ 号正数校验；
 *   - 正文按 UTF-8 字节计上限 32 KiB，超限拒绝而不是截断后执行；
 *   - 本模块不做完整 AuthContext/ACL（W1-3）也不做账本（W2），只把“可信字段搬运 +
 *     稳定 key + 拒绝语义”这一层做对。
 */

export const NORMALIZED_SCHEMA_VERSION = 1
export const MAX_INBOUND_BYTES = 32 * 1024
/** D3（docs #95）：单条私聊入站消息最多放行的受控图片/表情包数量。 */
export const MAX_INBOUND_IMAGES = 4
const INBOUND_IMAGE_KINDS = new Set(['image', 'mface'])

/** 只接受正的安全整数 id（QQ 号/群号），其余一律 null。 */
function positiveId(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

/**
 * OneBot 源事件 ID（message_id）归一化：既有非空字符串 trim 后原样保留；
 * 安全整数（允许负数——SnowLuma/OneBot 数字 message_id 可为负）经 String() 无损转字符串。
 * NaN/Infinity/小数/不安全整数/null/对象/布尔/空串一律 null → fail-closed，
 * 等价的字符串/数值得到同一规范 key（去重稳定），不套 QQ 号 positiveId 校验。
 */
function canonicalSourceEventId(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value)
  }
  return null
}

/**
 * D3（docs #95）：仅私聊放行的受控图片附件投影。
 *
 * 只保留 `{ kind, sub_type, summary, url, file }` 白名单字段（未知字段一律丢弃），
 * 未知 kind / 畸形条目 / 超过数量上限一律返回 null，由调用方 fail-closed 整条拒绝。
 */
function normalizeInboundImages(rawImages) {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return []
  if (rawImages.length > MAX_INBOUND_IMAGES) return null
  const images = []
  for (const item of rawImages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    if (!INBOUND_IMAGE_KINDS.has(item.kind)) return null
    const rawSubType = item.subType ?? item.sub_type ?? 0
    const subType = Number(rawSubType)
    images.push({
      kind: item.kind,
      sub_type: Number.isFinite(subType) ? subType : 0,
      summary: typeof item.summary === 'string' ? item.summary : '',
      url: typeof item.url === 'string' ? item.url : '',
      file: typeof item.file === 'string' ? item.file : '',
    })
  }
  return images
}

/** 稳定事件 key：adapter instance 变化不影响；不同 source event 不会碰撞。 */
export function eventKey({ botId, channel, conversationId, sourceEventId }) {
  return `qq:v${NORMALIZED_SCHEMA_VERSION}:${botId}:${channel}:${conversationId}:${sourceEventId}`
}

/**
 * @param {{messageType?: string, userId?: number|string, groupId?: number|string,
 *          messageId?: string|number, text?: string, senderName?: string,
 *          images?: unknown[], files?: unknown[], records?: unknown[], forwards?: unknown[],
 *          atMe?: boolean, reply?: {messageId?: string|number},
 *          __injected?: boolean, __replayed?: boolean}} message
 * @param {{botId?: number|string, receivedAt?: number}} options
 * @returns {{ok: true, value: object} | {ok: false, reason: string}}
 */
export function normalizeInbound(message, { botId = 0, receivedAt = Date.now() } = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { ok: false, reason: 'not_an_object' }
  }
  const type = message.messageType
  if (type !== 'private' && type !== 'group') {
    return { ok: false, reason: 'unsupported_message_type' }
  }
  const userId = positiveId(message.userId)
  if (userId === null) return { ok: false, reason: 'invalid_user_id' }

  let conversationId
  if (type === 'group') {
    const groupId = positiveId(message.groupId)
    if (groupId === null) return { ok: false, reason: 'invalid_group_id' }
    conversationId = groupId
  } else {
    conversationId = userId
  }

  const sourceEventId = canonicalSourceEventId(message.messageId)
  if (sourceEventId === null) return { ok: false, reason: 'missing_source_event_id' }

  // OneBot parses image/file/record(voice)/forward segments into these arrays.
  // 文件/语音/转发在任何场景都 fail-closed（D3，docs #95）。
  if ([message.files, message.records, message.forwards]
    .some((items) => Array.isArray(items) && items.length > 0)) {
    return { ok: false, code: 'ATTACHMENTS_UNSUPPORTED', field: 'message' }
  }
  // D3：只有私聊允许受控 images 进入 NormalizedInbound.content.images；群聊附件继续拒绝。
  // 私聊白名单（allowUsers）由桥在进入 Router 之前完成门禁，这里只做形状与数量收敛。
  let images = []
  if (Array.isArray(message.images) && message.images.length > 0) {
    if (type !== 'private') {
      return { ok: false, code: 'ATTACHMENTS_UNSUPPORTED', field: 'message' }
    }
    const normalizedImages = normalizeInboundImages(message.images)
    if (normalizedImages === null) {
      return { ok: false, code: 'ATTACHMENTS_UNSUPPORTED', field: 'message' }
    }
    images = normalizedImages
  }
  const text = typeof message.text === 'string' ? message.text : ''
  // D3：纯图/纯表情包（images.length > 0 且 text === ''）允许入站；无图空文本仍拒绝。
  if (text.trim() === '' && images.length === 0) {
    return { ok: false, code: 'EMPTY_TEXT_UNSUPPORTED', field: 'message' }
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_INBOUND_BYTES) {
    return { ok: false, reason: 'input_too_large' }
  }

  const bot = positiveId(botId) ?? 0
  // reply.messageId 同走数值/负值安全归一化；无效或缺失按原空 reply 语义 null，
  // 不因可选 reply 字段损坏而拒绝整个合法正文。
  const replyTo = canonicalSourceEventId(message.reply?.messageId)
  return {
    ok: true,
    value: {
      schema_version: NORMALIZED_SCHEMA_VERSION,
      source: 'qq',
      bot_id: bot,
      channel: type,
      conversation_id: String(conversationId),
      source_event_id: sourceEventId,
      event_key: eventKey({ botId: bot, channel: type, conversationId, sourceEventId }),
      actor: {
        id: String(userId),
        // 仅展示用，不参与任何身份/权限判定。
        display_name: typeof message.senderName === 'string' ? message.senderName : '',
      },
      content: images.length > 0 ? { text, images } : { text },
      signals: {
        mentioned_bot: message.atMe === true,
        reply_to: replyTo,
        injected: message.__injected === true,
        replayed: message.__replayed === true,
      },
      received_at_ms: Number.isFinite(receivedAt) ? receivedAt : Date.now(),
    },
  }
}

/** 只收结构化回执字段；未知/缺失一律按 unknown，不把任意对象当契约。 */
export function normalizeReceipt(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { status: 'unknown' }
  return {
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    ...(typeof raw.ticket_id === 'string' ? { ticket_id: raw.ticket_id } : {}),
    ...(typeof raw.receive_id === 'string' ? { receive_id: raw.receive_id } : {}),
    ...(typeof raw.code === 'string' ? { code: raw.code } : {}),
  }
}

/**
 * router-only 接受器：规范化 → 交给唯一 Router handler。
 *
 * 失败一律 fail-closed：没有 handler、handler 抛错、字段非法都只返回状态，
 * **不回落旧 agent 路径**（调用方拿到任何状态都必须结束本条消息）。
 */
export function createRouterIntake({ getHandler = () => null, onEvent = null, now = () => Date.now() } = {}) {
  return {
    async accept(message, { botId = 0, session = undefined } = {}) {
      const normalized = normalizeInbound(message, { botId, receivedAt: now() })
      if (!normalized.ok) {
        const reason = normalized.code ?? normalized.reason
        onEvent?.({ stage: 'router-intake', ok: false, reason })
        return { status: 'rejected', reason }
      }
      const handler = getHandler()
      if (typeof handler !== 'function') {
        onEvent?.({ stage: 'router-intake', ok: false, reason: 'no_router_handler', event_key: normalized.value.event_key })
        return { status: 'blocked', reason: 'no_router_handler' }
      }
      let receipt
      try {
        receipt = normalizeReceipt(await handler(normalized.value, { session_id: session }))
        onEvent?.({
          stage: 'router-receipt',
          ok: receipt.status === 'accepted' || receipt.status === 'duplicate',
          reason: `回执 ${receipt.status}${receipt.code ? ` ${receipt.code}` : ''}`,
          event_key: normalized.value.event_key,
        })
      } catch (error) {
        onEvent?.({ stage: 'router-intake', ok: false, reason: 'router_error', event_key: normalized.value.event_key })
        return { status: 'blocked', reason: 'router_error' }
      }
      return { status: 'routed', inbound: normalized.value, receipt }
    },
  }
}
