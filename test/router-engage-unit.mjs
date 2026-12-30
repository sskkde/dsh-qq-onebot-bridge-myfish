/**
 * T02（docs #33）：router-only 轻互动 host seam 与私聊对方输入态回调的 MOCK 单元测试。
 * T02（docs #92）：私聊贴表情直接拒绝（0 出站 / 不扣 ActionGate 配额）与群聊内层 result 校验。
 *
 * 证据层：MOCK。只证明 hostCapability 鉴权、extension API 隔离、白名单 / fail-closed、
 * ActionGate 调用形状、以及 router-only 输入态回调「不落盘、不回复」；真实 QQ / NapCat
 * 行为为 NOT_RUN（本机按仓库红线不运行真实实例）。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'

const CAP = 'test-host-capability'
let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}

const dir = mkdtempSync(join(tmpdir(), 'qq-router-engage-'))
const makeServer = () => {
  const server = new EventEmitter()
  server.sent = []
  server.inputStatus = []
  server.emojiLikes = []
  server.emojiLikeResult = { data: {} }
  server.currentSocket = () => ({ readyState: 1, OPEN: 1 })
  server.sendSegments = async (...args) => { server.sent.push(args); return { data: { message_id: 'unexpected' } } }
  server.setInputStatus = async (...args) => { server.inputStatus.push(args); return { data: {} } }
  server.setMsgEmojiLike = async (...args) => { server.emojiLikes.push(args); return server.emojiLikeResult }
  return server
}
const makeBridge = (server, config = {}) => {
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
      const value = await args[3]()
      return { ok: true, value }
    },
  }
  return { bridge, gateCalls }
}

// ── 1. host API 只挂 ctx.qqBridge，通用 extension API 永不可见 ─────────────────
{
  const server = makeServer()
  const { bridge } = makeBridge(server)
  const host = bridge.createHostApi()
  const extension = bridge.createExtensionApi()
  const names = ['sendRouterInputStatus', 'sendRouterEmojiLike', 'setRouterTypingHandler']
  check('host API provides the three engagement methods', names.every((name) => typeof host[name] === 'function'))
  check('generic extension API never exposes the three host methods', names.every((name) => !(name in extension)))
  bridge.stop()
}

// ── 2. hostCapability 缺失 / 错误一律拒绝 ─────────────────────────────────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const bad = [
    await api.sendRouterInputStatus({ channel: 'private', conversation_id: '10001', event_type: 'typing' }, {}),
    await api.sendRouterEmojiLike({ channel: 'private', conversation_id: '10001', message_id: 'm1', emoji_id: '128077' }, { capability: 'wrong' }),
    api.setRouterTypingHandler(() => {}, { capability: 'wrong' }),
  ]
  check('capability is required for all three host methods', bad.every((result) => result?.ok === false && result.code === 'HOST_CAPABILITY_REQUIRED'))
  check('refused calls never reach ActionGate', gateCalls.length === 0)
  check('invalid handler shape is refused', api.setRouterTypingHandler('nope', { capability: CAP })?.code === 'INVALID_HANDLER')
  bridge.stop()
}

// ── 3. 私聊 typing 放行 / 群聊 fail-closed / 白名单拒绝 ────────────────────────
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const privateOk = await api.sendRouterInputStatus({ channel: 'private', conversation_id: '10001', event_type: 'typing' }, { capability: CAP })
  check('private typing is allowed and gated', privateOk?.ok === true && gateCalls[0]?.[0] === 'set_input_status', JSON.stringify(privateOk))
  check('private typing uses the C2C user id and event type 1', gateCalls[0]?.[1] === 'u:10001' && typeof gateCalls[0]?.[3] === 'function')
  const stopOk = await api.sendRouterInputStatus({ channel: 'private', conversation_id: '10001', event_type: 'stop' }, { capability: CAP })
  check('private typing stop is allowed', stopOk?.ok === true)
  const group = await api.sendRouterInputStatus({ channel: 'group', conversation_id: '55501', event_type: 'typing' }, { capability: CAP })
  check('group typing is fail-closed (NapCat has no group C2C status)', group?.ok === false && group.code === 'GROUP_TYPING_UNSUPPORTED')
  const stranger = await api.sendRouterInputStatus({ channel: 'private', conversation_id: '10002', event_type: 'typing' }, { capability: CAP })
  check('typing target outside allowUsers is refused', stranger?.ok === false && stranger.code === 'TARGET_NOT_ALLOWED')
  const invalid = await api.sendRouterInputStatus({ channel: 'private', conversation_id: '10001', event_type: 'dance' }, { capability: CAP })
  check('unknown event_type is refused', invalid?.ok === false && invalid.code === 'INVALID_EVENT_TYPE')
  bridge.stop()
}

// ── 4. 贴表情：私聊拒绝、群聊 result 校验、白名单、message_id / 数字 emoji_id ──
{
  const server = makeServer()
  const { bridge, gateCalls } = makeBridge(server)
  const api = bridge.createHostApi()
  const privateDenied = await api.sendRouterEmojiLike({ channel: 'private', conversation_id: '10001', message_id: 'msg-1', emoji_id: '128077' }, { capability: CAP })
  check('private emoji like is refused as PRIVATE_EMOJI_UNSUPPORTED', privateDenied?.ok === false && privateDenied.code === 'PRIVATE_EMOJI_UNSUPPORTED', JSON.stringify(privateDenied))
  check('private emoji like performs 0 outbound calls and consumes no ActionGate quota', server.emojiLikes.length === 0 && gateCalls.length === 0, `outbound=${server.emojiLikes.length} gate=${gateCalls.length}`)
  server.emojiLikeResult = { result: 0 }
  const groupOk = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55501', message_id: 'msg-2', emoji_id: '128514' }, { capability: CAP })
  check('group emoji like with result=0 is allowed and gated', groupOk?.ok === true && groupOk.message_id === 'msg-2' && String(groupOk.emoji_id) === '128514', JSON.stringify(groupOk))
  check('group emoji like runs through set_msg_emoji_like with a chat key', gateCalls[0]?.[0] === 'set_msg_emoji_like' && gateCalls[0]?.[1] === 'g:55501' && server.emojiLikes.length === 1)
  server.emojiLikeResult = { result: 65002, errMsg: 'emoji like not supported' }
  const groupFailed = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55501', message_id: 'msg-3', emoji_id: '128514' }, { capability: CAP })
  check('group emoji like inner result=65002 is SEND_FAILED with errMsg', groupFailed?.ok === false && groupFailed.code === 'SEND_FAILED' && groupFailed.reason === 'emoji like not supported', JSON.stringify(groupFailed))
  server.emojiLikeResult = { data: { result: 65002, errMsg: 'nested failure' } }
  const groupNestedFailed = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55501', message_id: 'msg-4', emoji_id: '128514' }, { capability: CAP })
  check('group emoji like data.result=65002 is SEND_FAILED with errMsg', groupNestedFailed?.ok === false && groupNestedFailed.code === 'SEND_FAILED' && groupNestedFailed.reason === 'nested failure', JSON.stringify(groupNestedFailed))
  server.emojiLikeResult = { result: 65002 }
  const groupFallback = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55501', message_id: 'msg-5', emoji_id: '128514' }, { capability: CAP })
  check('group emoji like inner failure without errMsg reports the result code', groupFallback?.ok === false && groupFallback.code === 'SEND_FAILED' && groupFallback.reason === 'emoji_like result=65002', JSON.stringify(groupFallback))
  const stranger = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55502', message_id: 'msg-2', emoji_id: '128514' }, { capability: CAP })
  check('group emoji like outside allowGroups is refused', stranger?.ok === false && stranger.code === 'TARGET_NOT_ALLOWED')
  const missingMessage = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55501', message_id: '', emoji_id: '128077' }, { capability: CAP })
  check('missing message_id is refused', missingMessage?.ok === false && missingMessage.code === 'INVALID_PAYLOAD')
  const nonNumeric = await api.sendRouterEmojiLike({ channel: 'group', conversation_id: '55501', message_id: 'msg-1', emoji_id: 'thumbs_up' }, { capability: CAP })
  check('non-numeric emoji_id is refused (host must map the semantic name)', nonNumeric?.ok === false && nonNumeric.code === 'INVALID_PAYLOAD')
  bridge.stop()
}

// ── 5. router-only 输入态回调：懒订阅、纯内存、不落盘、不回复 ───────────────────
{
  const server = makeServer()
  const { bridge } = makeBridge(server)
  const inboxRecords = []
  bridge.inbox.record = (...args) => { inboxRecords.push(args) }
  bridge.start()
  check('no notice listener before a typing handler is registered', server.listenerCount('notice') === 0)
  const received = []
  const dispose = bridge.createHostApi().setRouterTypingHandler((signal) => received.push(signal), { capability: CAP })
  check('registering a typing handler adds one lazy notice listener', server.listenerCount('notice') === 1)
  server.emit('notice', { noticeType: 'notify', subType: 'input_status', userId: 10001, eventType: 1 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  check('input_status typing notice reaches the host callback', received.length === 1 && received[0]?.channel === 'private'
    && received[0]?.conversation_id === '10001' && received[0]?.event_type === 'typing' && Number.isFinite(received[0]?.at_ms))
  server.emit('notice', { noticeType: 'notify', subType: 'input_status', userId: 10001, eventType: 2 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  check('input_status event_type 2 maps to stop', received.length === 2 && received[1]?.event_type === 'stop')
  check('router-only typing signal never writes the inbox', inboxRecords.length === 0)
  check('router-only typing signal never sends a message', server.sent.length === 0)
  server.emit('notice', { noticeType: 'notify', subType: 'input_status', userId: 10002, eventType: 1, __injected: true })
  await new Promise((resolve) => setTimeout(resolve, 0))
  check('injected / replayed input_status signals are ignored', received.length === 2)
  dispose()
  check('disposer removes the lazy notice listener', server.listenerCount('notice') === 0)
  server.emit('notice', { noticeType: 'notify', subType: 'input_status', userId: 10001, eventType: 1 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  check('disposed handler receives nothing more', received.length === 2)
  check('handler exceptions never break the bridge', (() => {
    const d = bridge.createHostApi().setRouterTypingHandler(() => { throw new Error('boom') }, { capability: CAP })
    server.emit('notice', { noticeType: 'notify', subType: 'input_status', userId: 10001, eventType: 1 })
    d()
    return true
  })())
  bridge.stop()
}

for (const path of [dir]) {
  try { rmSync(path, { recursive: true, force: true }) } catch { /* cleanup best effort */ }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
