/**
 * D3（docs #95）：受控 sendRouterImage 与主人私聊受控入站图片透传的 MOCK 单元测试。
 *
 * 证据层：MOCK。只证明 hostCapability 鉴权、extension API 隔离、白名单、client_msg_id 幂等去重、
 * ActionGate 独立配额、魔数/MIME 一致与 ≤5 MiB 上限、base64:// + sub_type:1 帧载荷，以及
 * 仅授权私聊 images 进入 Router、群聊/非白名单 fail-closed；真实 QQ/NapCat 送达为 NOT_RUN
 * （本机按仓库红线不运行真实实例、不跑构建/测试）。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_ACTION_LIMITS } from '../lib/actions.js'
import { QQBridge } from '../lib/bridge.js'

const CAP = 'test-host-capability'
let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}

/** D3（docs #109 / Issue #112）：提交前拒绝统一回执断言。 */
const isPreSubmit = (r, code, retryable) => r?.ok === false && r.code === code
  && r.status === 'failed' && r.provably_not_submitted === true && r.retryable === retryable
  && typeof r.reason === 'string'

const dir = mkdtempSync(join(tmpdir(), 'qq-router-sticker-image-'))
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')])
const GIF = Buffer.from('GIF89a-body')
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('webp-body')])
const b64 = (buffer) => buffer.toString('base64')

const makeServer = () => {
  const server = new EventEmitter()
  server.imageSegments = []
  server.segments = []
  server.currentSocket = () => ({ readyState: 1, OPEN: 1 })
  server.sendImageSegment = async (socket, channel, targetId, payload) => {
    server.imageSegments.push({ socket, channel, targetId, payload })
    return { message_id: 4242 }
  }
  server.sendSegments = async (...args) => {
    server.segments.push(args)
    return { data: { message_id: 'unexpected' } }
  }
  return server
}

const makeBridge = (server, config = {}, { denyGate = false } = {}) => {
  const bridge = new QQBridge(
    { on: () => () => {}, emit() {}, get: () => undefined },
    { cwd: dir, routerOnly: true, botQq: 99999, hostCapability: CAP,
      allowUsers: [10001], allowGroups: [55501], notifyEnabled: false, ...config },
    server,
    { info() {}, warn() {}, error() {} },
  )
  const gateCalls = []
  bridge.gate = {
    run: async (...args) => {
      gateCalls.push(args)
      if (denyGate) return { ok: false, skipped: true, reason: 'test quota denied' }
      const value = await args[3]()
      return { ok: true, value }
    },
  }
  return { bridge, gateCalls }
}

// ── 1. host API 只挂 ctx.qqBridge；capability 缺失/错误 fail-closed ─────────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const host = bridge.createHostApi()
  const extension = bridge.createExtensionApi()
  check('sendRouterImage is exposed on host API', typeof host.sendRouterImage === 'function')
  check('sendRouterImage never appears in generic extension API', !('sendRouterImage' in extension))
  const payload = { channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'ac-1' }
  const noCap = await host.sendRouterImage(payload)
  const wrongCap = await host.sendRouterImage(payload, { capability: 'wrong-cap' })
  check('missing/wrong capability is refused with structured non-retryable receipts',
    isPreSubmit(noCap, 'HOST_CAPABILITY_REQUIRED', false)
    && isPreSubmit(wrongCap, 'HOST_CAPABILITY_REQUIRED', false),
    `${JSON.stringify(noCap)} ${JSON.stringify(wrongCap)}`)
  check('capability refusals never reach OneBot or ActionGate',
    server.imageSegments.length === 0 && gateCalls.length === 0)
  check('send_router_image has its own ActionGate quota',
    DEFAULT_ACTION_LIMITS.send_router_image?.perMinute > 0 && DEFAULT_ACTION_LIMITS.send_router_image?.perDay > 0,
    JSON.stringify(DEFAULT_ACTION_LIMITS.send_router_image))
  bridge.stop()
}

// ── 2. 合法私聊/群聊发图：base64:// + 默认 sub_type:1、sub_type:0 回退、去重、ActionGate ──
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const r = await api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'img-1',
  }, { capability: CAP })
  check('private png is sent with receipt', r?.ok === true && r.status === 'sent' && r.message_id === '4242', JSON.stringify(r))
  const call = server.imageSegments[0]
  check('sendImageSegment receives base64 payload with default sub_type:1 and summary',
    server.imageSegments.length === 1 && call?.channel === 'private' && call?.targetId === 10001
    && call?.payload?.base64 === b64(PNG) && call?.payload?.subType === 1
    && call?.payload?.summary === '[动画表情]',
    JSON.stringify(call?.payload))
  check('ActionGate runs send_router_image with the chat key',
    gateCalls.length === 1 && gateCalls[0][0] === 'send_router_image' && gateCalls[0][1] === 'u:10001')
  const dup = await api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'img-1',
  }, { capability: CAP })
  check('duplicate client_msg_id returns idempotent sent',
    dup?.ok === true && dup.status === 'sent' && dup.reason === 'duplicate_client_msg_id', JSON.stringify(dup))
  check('duplicate client_msg_id performs 0 outbound and 0 gate',
    server.imageSegments.length === 1 && gateCalls.length === 1)
  const group = await api.sendRouterImage({
    channel: 'group', conversation_id: '55501', content_base64: b64(GIF), mime: 'image/gif',
    sub_type: 0, summary: '[图片]', client_msg_id: 'img-2',
  }, { capability: CAP })
  check('group gif with sub_type:0 fallback is sent',
    group?.ok === true && group.status === 'sent' && server.imageSegments.length === 2, JSON.stringify(group))
  check('group call uses g: chat key and explicit sub_type/summary',
    server.imageSegments[1]?.channel === 'group' && server.imageSegments[1]?.targetId === 55501
    && server.imageSegments[1]?.payload?.subType === 0 && server.imageSegments[1]?.payload?.summary === '[图片]'
    && gateCalls[1]?.[1] === 'g:55501')
  bridge.stop()
}

// ── 3. 白名单：私聊 allowUsers（含运行时主人白名单叠加）/ 群聊 allowGroups ─────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const strangerPrivate = await api.sendRouterImage({
    channel: 'private', conversation_id: '10002', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'wl-1',
  }, { capability: CAP })
  const strangerGroup = await api.sendRouterImage({
    channel: 'group', conversation_id: '55502', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'wl-2',
  }, { capability: CAP })
  check('private target outside allowUsers is refused with structured non-retryable receipt',
    isPreSubmit(strangerPrivate, 'TARGET_NOT_ALLOWED', false), JSON.stringify(strangerPrivate))
  check('group target outside allowGroups is refused with structured non-retryable receipt',
    isPreSubmit(strangerGroup, 'TARGET_NOT_ALLOWED', false), JSON.stringify(strangerGroup))
  check('whitelist refusals perform 0 outbound and 0 gate',
    server.imageSegments.length === 0 && gateCalls.length === 0)
  const runtime = api.setRuntimeAllowUsers([20002], { capability: CAP })
  check('runtime owner allowlist accepted', runtime?.ok === true)
  const allowed = await api.sendRouterImage({
    channel: 'private', conversation_id: '20002', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'wl-3',
  }, { capability: CAP })
  check('runtime allowlisted private target is sent',
    allowed?.ok === true && server.imageSegments.length === 1 && server.imageSegments[0]?.targetId === 20002,
    JSON.stringify(allowed))
  bridge.stop()
}

// ── 4. 魔数 / MIME 一致性 / payload 形状校验（违规 0 出站、不扣配额） ─────────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const send = (overrides) => api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', ...overrides,
  }, { capability: CAP })

  check('png magic accepted with image/png', (await send({}))?.ok === true)
  check('jpeg magic accepted with image/jpeg', (await send({ content_base64: b64(JPEG), mime: 'image/jpeg' }))?.ok === true)
  check('gif magic accepted with image/gif', (await send({ content_base64: b64(GIF), mime: 'image/gif' }))?.ok === true)
  check('webp magic accepted with image/webp', (await send({ content_base64: b64(WEBP), mime: 'image/webp' }))?.ok === true)
  check('all four allowed formats reach OneBot', server.imageSegments.length === 4 && gateCalls.length === 4)

  const before = server.imageSegments.length
  const mismatch = await send({ content_base64: b64(PNG), mime: 'image/jpeg' })
  check('magic/mime mismatch is rejected',
    isPreSubmit(mismatch, 'IMAGE_MIME_MISMATCH', false), JSON.stringify(mismatch))
  const badMime = await send({ content_base64: b64(PNG), mime: 'image/svg+xml' })
  check('unsupported declared mime is rejected',
    isPreSubmit(badMime, 'UNSUPPORTED_IMAGE_TYPE', false), JSON.stringify(badMime))
  const fakeMagic = await send({ content_base64: Buffer.from('this is not an image').toString('base64'), mime: 'image/png' })
  check('unrecognized magic is rejected',
    isPreSubmit(fakeMagic, 'UNSUPPORTED_IMAGE_TYPE', false), JSON.stringify(fakeMagic))
  const badBase64 = await send({ content_base64: 'not base64' })
  check('malformed base64 is rejected',
    isPreSubmit(badBase64, 'INVALID_PAYLOAD', false), JSON.stringify(badBase64))
  const badSubType = await send({ sub_type: 2 })
  check('unsupported sub_type is rejected',
    isPreSubmit(badSubType, 'INVALID_PAYLOAD', false), JSON.stringify(badSubType))
  const badSummary = await send({ summary: 123 })
  check('non-string summary is rejected',
    isPreSubmit(badSummary, 'INVALID_PAYLOAD', false), JSON.stringify(badSummary))
  const badTarget = await send({ conversation_id: 'abc' })
  check('non-numeric conversation id is rejected',
    isPreSubmit(badTarget, 'INVALID_PAYLOAD', false), JSON.stringify(badTarget))
  const badChannel = await send({ channel: 'channel' })
  check('unsupported channel is rejected',
    isPreSubmit(badChannel, 'INVALID_PAYLOAD', false), JSON.stringify(badChannel))
  const notObject = await api.sendRouterImage('not-an-object', { capability: CAP })
  check('non-object payload is rejected',
    isPreSubmit(notObject, 'INVALID_PAYLOAD', false), JSON.stringify(notObject))
  check('all format/payload refusals perform 0 extra outbound and 0 extra gate',
    server.imageSegments.length === before && gateCalls.length === before)
  bridge.stop()
}

// ── 5. 体积上限：≤ 5 MiB 放行，> 5 MiB 直接拒绝且 0 出站 ────────────────────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const exactly = Buffer.alloc(5 * 1024 * 1024, 0)
  PNG.copy(exactly, 0)
  const okRes = await api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(exactly), mime: 'image/png', client_msg_id: 'sz-ok',
  }, { capability: CAP })
  check('exactly 5 MiB image is accepted',
    okRes?.ok === true && server.imageSegments.length === 1 && gateCalls.length === 1, JSON.stringify(okRes))
  const over = Buffer.alloc(5 * 1024 * 1024 + 1, 0)
  PNG.copy(over, 0)
  const overRes = await api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(over), mime: 'image/png', client_msg_id: 'sz-over',
  }, { capability: CAP })
  check('over 5 MiB image is rejected with structured non-retryable IMAGE_TOO_LARGE',
    isPreSubmit(overRes, 'IMAGE_TOO_LARGE', false), JSON.stringify(overRes))
  check('over 5 MiB performs 0 outbound and 0 extra gate',
    server.imageSegments.length === 1 && gateCalls.length === 1)
  bridge.stop()
}

// ── 6. ActionGate 拒绝 / 无连接 / 发送异常 / routerOnly 关闭 ────────────────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server, {}, { denyGate: true })
  const api = bridge.createHostApi()
  const payload = { channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'gate-1' }
  const denied = await api.sendRouterImage(payload, { capability: CAP })
  check('ActionGate denial rejects with structured non-retryable ACTION_GATE_DENIED and 0 outbound',
    isPreSubmit(denied, 'ACTION_GATE_DENIED', false)
    && server.imageSegments.length === 0 && gateCalls.length === 1,
    JSON.stringify(denied))
  bridge.gate = { run: async (...args) => ({ ok: true, value: await args[3]() }) }
  const retried = await api.sendRouterImage(payload, { capability: CAP })
  check('gate denial does not consume the client_msg_id dedup slot',
    retried?.ok === true && server.imageSegments.length === 1, JSON.stringify(retried))
  bridge.stop()
}
{
  const server = makeServer()
  server.currentSocket = () => null
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const noConn = await api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'nc-1',
  }, { capability: CAP })
  check('missing OneBot connection rejects with structured retryable NO_ONEBOT_CONNECTION and 0 outbound',
    isPreSubmit(noConn, 'NO_ONEBOT_CONNECTION', true) && noConn.reason === 'no_onebot_connection'
    && server.imageSegments.length === 0 && gateCalls.length === 0, JSON.stringify(noConn))
  bridge.stop()
}
{
  const server = makeServer()
  server.sendImageSegment = async () => { throw new Error('ws closed') }
  const { bridge } = makeBridge(server)
  const api = bridge.createHostApi()
  const failed = await api.sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'err-1',
  }, { capability: CAP })
  check('send failure reports unknown (not provably submitted, never auto-retried)',
    failed?.ok === false && failed.code === 'SEND_FAILED' && failed.status === 'unknown'
    && failed.provably_not_submitted !== true && failed.retryable !== true, JSON.stringify(failed))
  bridge.stop()
}
{
  const server = makeServer()
  const { bridge } = makeBridge(server, { routerOnly: false })
  const r = await bridge.createHostApi().sendRouterImage({
    channel: 'private', conversation_id: '10001', content_base64: b64(PNG), mime: 'image/png', client_msg_id: 'ro-1',
  }, { capability: CAP })
  check('routerOnly off rejects the image seam with structured non-retryable receipt',
    isPreSubmit(r, 'ROUTER_ONLY_DISABLED', false) && server.imageSegments.length === 0, JSON.stringify(r))
  bridge.stop()
}

// ── 7. 入站：仅授权私聊 images 透传给 Router，群聊/文件/非白名单继续 fail-closed ──
{
  const server = makeServer()
  const { bridge } = makeBridge(server)
  const received = []
  const traces = []
  bridge.routerHandler = async (inbound) => {
    received.push(inbound)
    return { status: 'accepted' }
  }
  bridge.trace = {
    enabled: true,
    start: () => 'trace-test',
    now: () => Date.now(),
    event: (event) => traces.push(event),
    get: () => [],
    summary: () => ({}),
    listTraces: () => [],
  }
  bridge.start()
  const baseMessage = {
    messageType: 'private',
    userId: 10001,
    messageId: 'in-img-1',
    text: '',
    atMe: false,
    ats: [],
    reply: null,
    records: [],
    files: [],
    forwards: [],
    images: [{ kind: 'image', subType: 1, summary: '[动画表情]', url: 'https://example.invalid/a.png', file: 'a.png' }],
    senderName: 'owner',
  }
  server.emit('message', { ...baseMessage })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const routed = received[0]
  check('authorized private image-only message reaches Router with content.images',
    received.length === 1 && routed?.content?.text === '' && routed?.content?.images?.length === 1
    && routed.content.images[0].kind === 'image' && routed.content.images[0].sub_type === 1
    && routed.content.images[0].url === 'https://example.invalid/a.png'
    && routed.content.images[0].file === 'a.png' && routed.content.images[0].summary === '[动画表情]',
    JSON.stringify(routed?.content))
  server.emit('message', { ...baseMessage, messageId: 'in-img-stranger', userId: 10002 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('non-allowlisted private image never reaches Router', received.length === 1)
  check('non-allowlisted image is blocked by the allowlist gate',
    traces.some((event) => event.stage === 'whitelist' && event.ok === false), JSON.stringify(traces.slice(-3)))
  server.emit('message', {
    ...baseMessage,
    messageId: 'in-img-group',
    messageType: 'group',
    groupId: 55501,
    userId: 10001,
    atMe: true,
    images: [{ kind: 'image', subType: 1, summary: '', url: 'https://example.invalid/g.png', file: 'g.png' }],
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('group image never reaches Router and stays ATTACHMENTS_UNSUPPORTED',
    received.length === 1 && traces.some((event) => event.reason === 'ATTACHMENTS_UNSUPPORTED'),
    JSON.stringify(traces.slice(-3)))
  server.emit('message', { ...baseMessage, messageId: 'in-file-1', text: '看到文件', images: [], files: [{ name: 'report.pdf', url: '', file: '' }] })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('private file inbound still never reaches Router', received.length === 1)
  server.emit('message', { ...baseMessage, messageId: 'in-record-1', text: '', images: [], records: [{ file: 'voice.amr', url: '' }] })
  await new Promise((resolve) => setTimeout(resolve, 20))
  check('private voice inbound still never reaches Router', received.length === 1)
  check('inbound image passthrough performs 0 bridge-initiated outbound', server.imageSegments.length === 0)
  bridge.stop()
}

try { rmSync(dir, { recursive: true, force: true }) } catch { /* cleanup best effort */ }
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
