/**
 * T02（docs #38）：宿主运行时白名单叠加、本地密钥单次采纳与 8 位配对码前置拦截的 MOCK 单元测试。
 *
 * 证据层：MOCK。只证明 host-only 鉴权、extension API 隔离、有效白名单并集、
 * 本地密钥单次采纳 / 重复拒绝 / YAML 已配置拒绝，以及配对码在 `#allowed` 之前拦截且
 * 不入归档 / 不进 Router；真实 QQ / NapCat / dsh-superagent 行为为 NOT_RUN
 * （本机按仓库红线不运行真实实例）。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'
import { attachExtensionService, getExtensionApi } from '../lib/extension.js'

const CAP = 'test-host-capability'
const ADOPTED_CAP = 'a'.repeat(64)
const ADOPTED_TOKEN = 'b'.repeat(64)

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}
const brief = (value) => JSON.stringify(value ?? null).slice(0, 240)
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))
let seq = 0

class MockServer extends EventEmitter {
  constructor() {
    super()
    this.sent = []
    this.socket = { readyState: 1, OPEN: 1, send() {}, close() {} }
  }

  sendSegments(bot, messageType, targetId, segments) {
    this.sent.push({ bot, messageType, targetId, segments })
    return Promise.resolve({ data: { message_id: `mock-${this.sent.length}` } })
  }

  currentSocket() { return this.socket }
  uploadFile() { return Promise.resolve({}) }
  sendForwardMsg() { return Promise.resolve({ data: { message_id: 'mock-forward' } }) }
  getMsg() { return Promise.resolve({ message: [] }) }
}

const dirs = []
function makeBridge(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-binding-pairing-'))
  dirs.push(dir)
  const logger = { info() {}, warn() {}, error() {} }
  const ctx = {
    on: () => () => {},
    get: () => undefined,
    emit() {},
    agents: { create: async () => { throw new Error('agent must not be created in this test') } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
    logger: () => logger,
  }
  const server = new MockServer()
  const bridge = new QQBridge(ctx, {
    cwd: dir,
    routerOnly: true,
    botQq: 99999,
    hostCapability: CAP,
    allowUsers: [10001],
    allowGroups: [55501],
    recordInbound: false,
    historyArchiveEnabled: false,
    notifyEnabled: false,
    rateLimitEnabled: false,
    ...config,
  }, server, logger)
  return { bridge, server, dir }
}

function frame(server, text, extra = {}) {
  return {
    bot: server.socket,
    messageType: 'private',
    userId: 10001,
    groupId: 0,
    text,
    atMe: false,
    ats: [],
    reply: null,
    records: [],
    images: [],
    files: [],
    messageId: `t02-${++seq}`,
    senderName: '测试',
    selfId: 99999,
    raw: { message: [] },
    ...extra,
  }
}

async function send(server, payload) {
  server.emit('message', payload)
  await wait()
}

// ── 1. adoptLocalHostSecrets：空 YAML 单次采纳 / 重复拒绝 / 仅 host-only ─────────
{
  const { bridge } = makeBridge({ hostCapability: '', routerAuthToken: '' })
  const host = bridge.createHostApi()
  const extension = bridge.createExtensionApi()
  const names = ['adoptLocalHostSecrets', 'setRuntimeAllowUsers', 'setPairingHandler']

  check('three T02 methods are host-only (not in generic extension API)', names.every((name) => !(name in extension)))
  check('adoption before capability: runtime whitelist fails closed',
    host.setRuntimeAllowUsers([20002], { capability: ADOPTED_CAP })?.code === 'HOST_CAPABILITY_REQUIRED')
  check('empty local secrets are refused',
    host.adoptLocalHostSecrets({ hostCapability: '', routerAuthToken: ADOPTED_TOKEN })?.code === 'INVALID_SECRET')

  const adopted = host.adoptLocalHostSecrets({ hostCapability: ADOPTED_CAP, routerAuthToken: ADOPTED_TOKEN })
  check('empty YAML adopts local host secrets once', adopted?.ok === true, brief(adopted))
  check('second adoption is ALREADY_CONFIGURED',
    host.adoptLocalHostSecrets({ hostCapability: 'c'.repeat(64), routerAuthToken: 'd'.repeat(64) })?.code === 'ALREADY_CONFIGURED')
  check('adopted capability enables host-only methods',
    host.setRuntimeAllowUsers([20002], { capability: ADOPTED_CAP })?.ok === true)
  check('a non-adopted capability is still refused',
    host.setRuntimeAllowUsers([20002], { capability: CAP })?.code === 'HOST_CAPABILITY_REQUIRED')

  const snapshot = extension.config()
  const snapshotText = JSON.stringify(snapshot)
  check('config snapshot never carries hostCapability / routerAuthToken',
    !('hostCapability' in snapshot) && !('routerAuthToken' in snapshot)
    && !snapshotText.includes(ADOPTED_CAP) && !snapshotText.includes(ADOPTED_TOKEN), snapshotText.slice(0, 120))

  // 采纳后的密钥确实用于 Router transport 鉴权（否则“锁定后生效”只是空话）。
  let authenticatedToken = ''
  host.setRouterHandler({
    authenticate: async (token) => {
      authenticatedToken = String(token)
      return token === ADOPTED_TOKEN ? { ok: true, session_id: 'session-adopted' } : { ok: false, code: 'BAD_TOKEN' }
    },
    handle: async () => ({ status: 'accepted' }),
  }, { capability: ADOPTED_CAP })
  await wait(50)
  check('adopted router token is used for transport authentication',
    authenticatedToken === ADOPTED_TOKEN && typeof bridge.routerHandler === 'function', authenticatedToken.slice(0, 8))
  bridge.stop()
}
{
  const { bridge } = makeBridge({ hostCapability: 'yaml-cap', routerAuthToken: 'yaml-token' })
  const host = bridge.createHostApi()
  const rejected = host.adoptLocalHostSecrets({ hostCapability: ADOPTED_CAP, routerAuthToken: ADOPTED_TOKEN })
  check('YAML already configured rejects adoption with ALREADY_CONFIGURED',
    rejected?.ok === false && rejected.code === 'ALREADY_CONFIGURED', brief(rejected))
  check('YAML capability remains authoritative',
    host.setRuntimeAllowUsers([20002], { capability: 'yaml-cap' })?.ok === true)
  const snapshot = bridge.createExtensionApi().config()
  check('redactConfig strips YAML secrets too',
    !('hostCapability' in snapshot) && !('routerAuthToken' in snapshot) && !JSON.stringify(snapshot).includes('yaml-token'))
  bridge.stop()
}
{
  const { bridge } = makeBridge({ hostCapability: '', routerAuthToken: 'only-router-token' })
  const rejected = bridge.createHostApi().adoptLocalHostSecrets({ hostCapability: ADOPTED_CAP, routerAuthToken: ADOPTED_TOKEN })
  check('partially configured YAML also rejects adoption',
    rejected?.ok === false && rejected.code === 'ALREADY_CONFIGURED')
  bridge.stop()
}

// ── 2. 三个新方法只挂 ctx.qqBridge，getExtensionApi() 永不可见 ───────────────────
{
  const { bridge } = makeBridge()
  const host = bridge.createHostApi()
  const extension = bridge.createExtensionApi()
  const ctx = {
    values: {},
    set(name, value) { this.values[name] = value; this[name] = value },
  }
  const mounted = attachExtensionService(ctx, host, extension)
  const names = ['adoptLocalHostSecrets', 'setRuntimeAllowUsers', 'setPairingHandler']
  const registry = getExtensionApi()
  check('three T02 methods are mounted on ctx.qqBridge',
    mounted.ok === true && names.every((name) => typeof ctx.qqBridge?.[name] === 'function'), brief(mounted))
  check('getExtensionApi() never exposes the three T02 methods',
    names.every((name) => typeof registry?.[name] !== 'function'))
  bridge.stop()
}

// ── 3. setRuntimeAllowUsers：凭据校验与静态白名单叠加（入站 + 出站） ─────────────
{
  const { bridge, server } = makeBridge()
  const host = bridge.createHostApi()
  let routerCalls = 0
  bridge.routerIntake = {
    accept: async () => {
      routerCalls += 1
      return { status: 'routed', receipt: { status: 'accepted' } }
    },
  }
  bridge.start()

  check('missing capability is fail-closed', host.setRuntimeAllowUsers([20002])?.code === 'HOST_CAPABILITY_REQUIRED')
  check('wrong capability is fail-closed', host.setRuntimeAllowUsers([20002], { capability: 'wrong' })?.code === 'HOST_CAPABILITY_REQUIRED')
  for (const bad of [null, '20002', [0], [-1], [1.5], ['abc'], [20002, 0]]) {
    check(`invalid userIds refused: ${JSON.stringify(bad)}`,
      host.setRuntimeAllowUsers(bad, { capability: CAP })?.code === 'INVALID_USER_IDS')
  }
  check('duplicate positive integers are accepted and deduped',
    host.setRuntimeAllowUsers([20002, '20002', 20002], { capability: CAP })?.ok === true
    && host.setRuntimeAllowUsers([20002], { capability: CAP })?.ok === true)

  await send(server, frame(server, 'hello', { userId: 20002, messageId: 'runtime-in-1' }))
  check('runtime-bound user passes private inbound whitelist', routerCalls === 1, String(routerCalls))
  await send(server, frame(server, 'hello', { userId: 10001, messageId: 'static-in-1' }))
  check('static YAML user still passes (union, not replacement)', routerCalls === 2, String(routerCalls))
  await send(server, frame(server, 'hello', { userId: 30003, messageId: 'outsider-in-1' }))
  check('outsider still rejected', routerCalls === 2, String(routerCalls))

  bridge.routerHandler = async () => ({ status: 'accepted' })
  const runtimeOut = await host.sendRouterText({ channel: 'private', conversation_id: '20002', text: 'hi' }, { capability: CAP })
  check('runtime-bound user is allowed as an outbound private target', runtimeOut?.status === 'sent', brief(runtimeOut))
  const staticOut = await host.sendRouterText({ channel: 'private', conversation_id: '10001', text: 'hi' }, { capability: CAP })
  check('static user is still allowed as an outbound private target', staticOut?.status === 'sent', brief(staticOut))
  const outsiderOut = await host.sendRouterText({ channel: 'private', conversation_id: '30003', text: 'hi' }, { capability: CAP })
  check('outbound target outside both lists is refused',
    outsiderOut?.ok === false && outsiderOut.code === 'TARGET_NOT_ALLOWED', brief(outsiderOut))

  check('empty array clears the runtime set', host.setRuntimeAllowUsers([], { capability: CAP })?.ok === true)
  await send(server, frame(server, 'hello', { userId: 20002, messageId: 'runtime-in-2' }))
  check('cleared runtime user is rejected again', routerCalls === 2, String(routerCalls))
  check('static config.allowUsers is never mutated by the setter',
    bridge.config.allowUsers.length === 1 && bridge.config.allowUsers[0] === 10001)
  bridge.stop()
}

// ── 4. setPairingHandler：真实私聊前置拦截 / 异常来源拒绝 / 清除后恢复默认拒绝 ─────
{
  const { bridge, server } = makeBridge()
  const host = bridge.createHostApi()
  let archiveAppends = 0
  bridge.archive = { append: () => { archiveAppends += 1; return true } }
  let routerCalls = 0
  bridge.routerIntake = {
    accept: async () => {
      routerCalls += 1
      return { status: 'routed', receipt: { status: 'accepted' } }
    },
  }
  bridge.start()

  const calls = []
  const dispose = host.setPairingHandler(async (payload) => {
    calls.push(payload)
    if (payload.text === 'A1B2C3D4') return { matched: true, replyText: '✅ 配对成功，已绑定为管理员' }
    if (payload.text === 'N0R3PLY0') return { matched: true }
    return { matched: false }
  }, { capability: CAP })
  check('pairing handler registration returns a disposer', typeof dispose === 'function')
  check('pairing handler requires host capability',
    host.setPairingHandler(() => ({ matched: false }), { capability: 'wrong' })?.code === 'HOST_CAPABILITY_REQUIRED')
  check('invalid pairing handler shape is refused',
    host.setPairingHandler('not-a-function', { capability: CAP })?.code === 'INVALID_HANDLER')

  await send(server, frame(server, 'A1B2C3D4', { userId: 20002, senderName: '新主人', messageId: 'pair-real-1' }))
  check('real private code reaches the pairing handler before #allowed',
    calls.length === 1 && calls[0].userId === '20002' && calls[0].nickname === '新主人'
    && calls[0].text === 'A1B2C3D4' && calls[0].botId === 99999, brief(calls[0]))
  check('matched code never enters the archive', archiveAppends === 0, String(archiveAppends))
  check('matched code never enters Router', routerCalls === 0, String(routerCalls))
  const reply = server.sent.at(-1)
  check('matched code replies through the bridge-controlled private send',
    server.sent.length === 1 && reply.messageType === 'private' && reply.targetId === 20002
    && reply.segments.map((segment) => segment.data?.text ?? '').join('') === '✅ 配对成功，已绑定为管理员',
    brief(reply))

  await send(server, frame(server, 'N0R3PLY0', { userId: 20003, messageId: 'pair-real-2' }))
  check('matched code without replyText sends nothing and still bypasses Router',
    server.sent.length === 1 && routerCalls === 0 && calls.length === 2)

  await send(server, frame(server, 'WRONG123', { userId: 20004, messageId: 'pair-real-3' }))
  check('handler miss falls back to default whitelist rejection',
    calls.length === 3 && routerCalls === 0 && server.sent.length === 1 && archiveAppends === 0)

  await send(server, frame(server, 'A1B2C3D4', { userId: 20005, __injected: true, messageId: 'pair-injected' }))
  await send(server, frame(server, 'A1B2C3D4', { userId: 20005, __replayed: true, messageId: 'pair-replayed' }))
  await send(server, frame(server, 'A1B2C3D4', { userId: 20006, messageType: 'group', groupId: 55501, atMe: true, messageId: 'pair-group' }))
  check('injected / replayed / group messages never call the pairing handler',
    calls.length === 3, String(calls.length))

  check('pairing handler can be cleared with null', typeof host.setPairingHandler(null, { capability: CAP }) === 'function')
  await send(server, frame(server, 'A1B2C3D4', { userId: 20007, messageId: 'pair-real-4' }))
  check('after clearing, a real private code restores default deny',
    calls.length === 3 && routerCalls === 0 && server.sent.length === 1 && archiveAppends === 0,
    `calls=${calls.length} router=${routerCalls} sent=${server.sent.length}`)

  // handler 抛错不能炸桥：继续走原白名单（未命中即拒绝）。
  host.setPairingHandler(() => { throw new Error('pairing exploded') }, { capability: CAP })
  await send(server, frame(server, 'A1B2C3D4', { userId: 20008, messageId: 'pair-real-5' }))
  check('pairing handler exceptions never break the bridge (fallback deny)',
    routerCalls === 0 && server.sent.length === 1)
  bridge.stop()
}

for (const dir of dirs) {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* cleanup best effort */ }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
