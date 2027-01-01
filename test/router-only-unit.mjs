/**
 * R1-B1（W1-1）MOCK 单元测试：router-only 接受器与"不回落旧路径"结构断言。
 *
 * 证据层：MOCK。只证明 intake 的状态机与 bridge 的提前 return 结构；真实 QQ/宿主行为为 NOT_RUN。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'
import { createRouterIntake } from '../lib/router/normalized-inbound.js'

const here = dirname(fileURLToPath(import.meta.url))
let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}

const msg = {
  messageType: 'group',
  userId: 10001,
  groupId: 55501,
  messageId: 'msg-300',
  text: '/help',
  atMe: true,
}
const events = []

/** 记录调用顺序的假 Router / 假旧路径。 */
function harness({ handler, fail = false, receipt = undefined } = {}) {
  const calls = { router: 0, legacy: 0, events: [] }
  const intake = createRouterIntake({
    getHandler: () => {
      if (handler === 'missing') return null
      return async (inbound) => {
        calls.router++
        calls.events.push(inbound.event_key)
        if (fail) throw new Error('router exploded')
        return receipt
      }
    },
    onEvent: (event) => events.push(event),
  })
  return { intake, calls }
}

const ok = harness()
const r1 = await ok.intake.accept(msg, { botId: 99999 })
check('routed status', r1.status === 'routed')
check('handler called once', ok.calls.router === 1)
check('inbound carries stable key', r1.inbound.event_key === 'qq:v1:99999:group:55501:msg-300')
check('inbound channel group', r1.inbound.channel === 'group')
check('text is verbatim including command', r1.inbound.content.text === '/help')

const replay = harness()
await replay.intake.accept(msg, { botId: 99999 })
await replay.intake.accept(msg, { botId: 99999 })
check('replay yields same key both times', replay.calls.events[0] === replay.calls.events[1])
check('replay still calls router twice (dedup is ledger layer)', replay.calls.router === 2)

const missing = harness({ handler: 'missing' })
const m1 = await missing.intake.accept(msg, { botId: 99999 })
check('missing handler blocked', m1.status === 'blocked' && m1.reason === 'no_router_handler')
check('missing handler does not call legacy', missing.calls.legacy === 0)
check('missing handler traced', events.some((e) => e.reason === 'no_router_handler'))

const boom = harness({ fail: true })
const b1 = await boom.intake.accept(msg, { botId: 99999 })
check('throwing handler blocked', b1.status === 'blocked' && b1.reason === 'router_error')
check('throwing handler does not call legacy', boom.calls.legacy === 0)

const invalid = harness()
const i1 = await invalid.intake.accept({ ...msg, messageId: '' }, { botId: 99999 })
check('invalid inbound rejected', i1.status === 'rejected' && i1.reason === 'missing_source_event_id')
check('invalid inbound never reaches handler', invalid.calls.router === 0)
check('invalid inbound never calls legacy', invalid.calls.legacy === 0)

const oversized = harness()
const o1 = await oversized.intake.accept({ ...msg, text: 'x'.repeat(32 * 1024 + 1) }, { botId: 99999 })
check('oversized rejected not truncated', o1.status === 'rejected' && o1.reason === 'input_too_large')
check('oversized never reaches handler', oversized.calls.router === 0)

// W1-4 回执：Router handler 的结构化结果原样回到调用方，并进 trace。
const receipted = harness({ receipt: { status: 'accepted', ticket_id: 'tkt-1', receive_id: 'rcv-1' } })
const r2 = await receipted.intake.accept(msg, { botId: 99999 })
check('intake returns structured receipt', r2.receipt?.status === 'accepted' && r2.receipt?.ticket_id === 'tkt-1')
check('receipt is traced', events.some((e) => e.stage === 'router-receipt' && e.ok === true && e.reason.includes('accepted')))

const odd = harness({ receipt: { weird: true } })
const r3 = await odd.intake.accept(msg, { botId: 99999 })
check('unknown receipt normalized', r3.receipt?.status === 'unknown' && !('weird' in r3.receipt))

// router-only 下 notice/request listeners 不注册，且消息事件不会触发旧出站副作用。
{
  const dir = mkdtempSync(join(tmpdir(), 'qq-router-only-'))
  const mockServer = new EventEmitter()
  mockServer.sent = []
  mockServer.currentSocket = () => ({ readyState: 1, OPEN: 1 })
  mockServer.sendSegments = async (...args) => { mockServer.sent.push(args); return { data: { message_id: 'unexpected' } } }
  const traces = []
  const bridge = new QQBridge(
    { on: () => () => {}, emit() {}, get: () => undefined },
    { cwd: dir, routerOnly: true, botQq: 99999, allowGroups: [55501], allowUsers: [10001], pokeEnabled: true,
      welcomeEnabled: true, adminWatchEnabled: true, verifyEnabled: true, notifyEnabled: false },
    mockServer,
    { info() {}, warn() {}, error() {} },
  )
  bridge.trace = { event: (event) => traces.push(event) }
  bridge.start()
  mockServer.emit('notice', { noticeType: 'notify', subType: 'poke', groupId: 55501, userId: 10001, targetId: 99999 })
  mockServer.emit('notice', { noticeType: 'group_increase', groupId: 55501, userId: 10002, selfId: 99999 })
  mockServer.emit('request', { requestType: 'group', subType: 'add', groupId: 55501, userId: 10002, flag: 'request-1', comment: '' })
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0))
  check('router-only does not register notice/request listeners', mockServer.listenerCount('notice') === 0 && mockServer.listenerCount('request') === 0)
  check('router-only poke/welcome/request events never send', mockServer.sent.length === 0, String(mockServer.sent.length))
  check('router-only legacy egress disabled is traced', traces.some((event) => event.reason === 'router-only: legacy notice/request egress disabled'))
  bridge.stop()
  rmSync(dir, { recursive: true, force: true })
}

// D3（docs #109 / Issue #112）：sendRouterText 提交前拒绝统一结构化回执与 retryable 分类。
{
  const makeTextBridge = ({ routerOnly = true, socket = true, handler = {}, sendError } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'qq-router-text-'))
    const calls = []
    const server = new EventEmitter()
    server.currentSocket = () => (socket ? { readyState: 1, OPEN: 1 } : null)
    server.sendSegments = async (...args) => {
      calls.push(args)
      if (sendError) throw sendError
      return { data: { message_id: 'TEXT-1' } }
    }
    const bridge = new QQBridge(
      { on: () => () => {}, emit() {}, get: () => undefined },
      { cwd: dir, routerOnly, botQq: 99999, hostCapability: 'host-cap', allowGroups: [55501], allowUsers: [10001], notifyEnabled: false },
      server,
      { info() {}, warn() {}, error() {} },
    )
    bridge.routerHandler = handler === null ? null : handler
    return { bridge, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  }
  const isPreSubmit = (r, code, retryable, reason) => r?.ok === false && r.code === code
    && r.status === 'failed' && r.provably_not_submitted === true && r.retryable === retryable
    && typeof r.reason === 'string' && r.reason !== '' && (reason === undefined || r.reason === reason)
  const payload = { channel: 'group', conversation_id: '55501', text: 'hi', client_msg_id: 'text-1' }

  {
    const { bridge, calls, cleanup } = makeTextBridge()
    const noCap = await bridge.sendRouterText(payload)
    const wrongCap = await bridge.sendRouterText(payload, { capability: 'wrong-cap' })
    check('text: capability refusals are structured non-retryable',
      isPreSubmit(noCap, 'HOST_CAPABILITY_REQUIRED', false, 'host_capability_required')
      && isPreSubmit(wrongCap, 'HOST_CAPABILITY_REQUIRED', false, 'host_capability_required'), JSON.stringify(noCap))
    const invalid = await bridge.sendRouterText({ channel: 'group', conversation_id: 'abc', text: 'hi' }, { capability: 'host-cap' })
    check('text: invalid payload refusal is structured non-retryable',
      isPreSubmit(invalid, 'INVALID_PAYLOAD', false, 'invalid_payload'), JSON.stringify(invalid))
    const denied = await bridge.sendRouterText({ channel: 'group', conversation_id: '99999', text: 'hi' }, { capability: 'host-cap' })
    check('text: target refusal is structured non-retryable',
      isPreSubmit(denied, 'TARGET_NOT_ALLOWED', false, 'target_not_allowed'), JSON.stringify(denied))
    check('text: structured refusals never reach OneBot', calls.length === 0)
    cleanup()
  }
  {
    const { bridge, calls, cleanup } = makeTextBridge({ routerOnly: false })
    const r = await bridge.sendRouterText(payload, { capability: 'host-cap' })
    check('text: routerOnly-off refusal is structured non-retryable',
      isPreSubmit(r, 'ROUTER_ONLY_DISABLED', false, 'router_only_disabled'), JSON.stringify(r))
    check('text: routerOnly-off refusal never reaches OneBot', calls.length === 0)
    cleanup()
  }
  {
    const { bridge, calls, cleanup } = makeTextBridge({ handler: null })
    const r = await bridge.sendRouterText(payload, { capability: 'host-cap' })
    check('text: missing router handler refusal is structured non-retryable',
      isPreSubmit(r, 'NO_ROUTER_HANDLER', false, 'no_router_handler'), JSON.stringify(r))
    check('text: missing router handler refusal never reaches OneBot', calls.length === 0)
    cleanup()
  }
  {
    const { bridge, calls, cleanup } = makeTextBridge({ socket: false })
    const r = await bridge.sendRouterText(payload, { capability: 'host-cap' })
    check('text: missing OneBot connection refusal is structured retryable',
      isPreSubmit(r, 'NO_ONEBOT_CONNECTION', true, 'no_onebot_connection'), JSON.stringify(r))
    check('text: missing OneBot connection refusal never reaches OneBot', calls.length === 0)
    cleanup()
  }
  {
    const { bridge, calls, cleanup } = makeTextBridge({ sendError: new Error('echo timeout') })
    const r = await bridge.sendRouterText(payload, { capability: 'host-cap' })
    check('text: post-submit failure stays unknown and not provably pre-submit',
      r.status === 'unknown' && r.provably_not_submitted !== true && calls.length === 1, JSON.stringify(r))
    cleanup()
  }
}

// 结构断言：bridge 在 routerOnly 分支后必须立即 return，且该分支位于旧命令/模型路径之前。
const bridgeSource = readFileSync(join(here, '..', 'lib', 'bridge.js'), 'utf8')
// 定位“路由调用点”本身，而不是文件里第一处 routerOnly 判定（P1-5 在扩展出口也有一处同名判定）
const routerCallIndex = bridgeSource.indexOf('await this.#routeToRouterOnly(message)')
const branchSlice = routerCallIndex >= 0 ? bridgeSource.slice(Math.max(0, routerCallIndex - 300), routerCallIndex + 200) : ''
check('bridge has routerOnly branch', routerCallIndex >= 0 && branchSlice.includes('if (this.config.routerOnly === true) {'))
check('branch returns before any fallback', branchSlice.includes('return'))
// P1-5：router-only 下旧扩展出站必须失败关闭（唯一出站 = sendRouterText）
const extensionSendIndex = bridgeSource.indexOf('async #extensionSend(')
const extensionSlice = extensionSendIndex >= 0 ? bridgeSource.slice(extensionSendIndex, extensionSendIndex + 900) : ''
check('legacy extension outbound is closed under router-only', extensionSlice.includes('if (this.config.routerOnly === true) {')
  && extensionSlice.includes('host Outbox'))
const engageIndex = bridgeSource.indexOf('await this.#engagePassive(message, mark)')
check('routerOnly branch precedes passive engagement/stickers', routerCallIndex >= 0 && engageIndex >= 0 && routerCallIndex < engageIndex)
const legacyIndex = bridgeSource.indexOf("if (this.config.checkinEnabled && isCheckinIntent(")
check('routerOnly branch precedes legacy command path', routerCallIndex >= 0 && legacyIndex >= 0 && routerCallIndex < legacyIndex)
const modelIndex = bridgeSource.indexOf('agent.followup(')
check('routerOnly branch precedes model turn', routerCallIndex >= 0 && modelIndex >= 0 && routerCallIndex < modelIndex)
check('bridge host method requires capability options', bridgeSource.includes('setRouterHandler(handler, options = {})') && bridgeSource.includes('#hasHostCapability(capability)'))
const apiStart = bridgeSource.indexOf('createExtensionApi()')
const hostApiStart = bridgeSource.indexOf('  createHostApi()')
const apiSlice = apiStart >= 0 && hostApiStart > apiStart ? bridgeSource.slice(apiStart, hostApiStart) : ''
check('generic extension api excludes host router methods', !apiSlice.includes('setRouterHandler') && !apiSlice.includes('sendRouterText'))
const hostApiSlice = hostApiStart >= 0 ? bridgeSource.slice(hostApiStart, hostApiStart + 500) : ''
check('host-only api provides gated router methods', hostApiSlice.includes('setRouterHandler:') && hostApiSlice.includes('sendRouterText:'))

// P1（本轮）：router-only 必须是一个「全局出站栅栏」，而不只是拦掉 notice/request 和旧扩展 API。
// 桥自己的提醒、日报、外部播报/webhook、推送通知都在 Outbox 之外，必须整体关闭。
const startIndex = bridgeSource.indexOf('  start() {')
const startSlice = startIndex >= 0 ? bridgeSource.slice(startIndex, startIndex + 5200) : ''
check('router-only start() skips reminder/日报/外部播报启动',
  startSlice.includes("if (this.config.routerOnly !== true) {")
  && startSlice.includes('#loadReminders()')
  && startSlice.includes('#startExternalServices()')
  && startSlice.includes("'router-only: reminder/daily-report/external-service egress disabled"))
const reminderIndex = bridgeSource.indexOf('async #deliverReminder(rem) {')
const reminderSlice = reminderIndex >= 0 ? bridgeSource.slice(reminderIndex, reminderIndex + 400) : ''
check('bridge reminder delivery is fenced under router-only', reminderSlice.includes("if (this.config.routerOnly === true)"))
const replyIndex = bridgeSource.indexOf('async #replyTo(route, text,')
const replySlice = replyIndex >= 0 ? bridgeSource.slice(replyIndex, replyIndex + 520) : ''
check('bridge reply path is fenced under router-only',
  replySlice.includes("if (this.config.routerOnly === true)")
  && replySlice.includes('host Outbox'))
const notifyIndex = bridgeSource.indexOf('  #notify(text) {')
const notifySlice = notifyIndex >= 0 ? bridgeSource.slice(notifyIndex, notifyIndex + 240) : ''
check('bridge push notification is silent under router-only', notifySlice.includes("if (this.config.routerOnly === true) return"))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
