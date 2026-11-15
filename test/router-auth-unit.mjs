/**
 * R1 收口单元测试：transport 认证会话（对象形态 handler）与 fail-closed 语义。
 *
 * 证据层：MOCK。证明：未配置/错误令牌 → handler 保持 null（不注册、不回落）；
 * 正确认证 → handler 包装注入 session_id；intake 把 session_id 传给宿主 handler。
 * 真实 QQ 身份/送达 NOT_RUN。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'
import { createRouterIntake } from '../lib/router/normalized-inbound.js'
import { attachExtensionService, getExtensionApi } from '../lib/extension.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}
const wait = (ms) => new Promise(resolvePromise => setTimeout(resolvePromise, ms))

function harness({ routerAuthToken = '', botQq = 10000, hostCapability = 'host-cap' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-auth-'))
  const warnings = []
  const logger = { info() {}, warn: (message) => warnings.push(String(message)) }
  const bridge = new QQBridge(
    { logger },
    { cwd: dir, routerOnly: true, botQq, routerAuthToken, hostCapability, allowGroups: [55501], allowUsers: [10001] },
    { currentSocket: () => null, sendSegments: async () => ({}) },
    logger,
  )
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { bridge, cleanup, botQq, warnings }
}

{
  const { bridge, cleanup, warnings } = harness({ routerAuthToken: 'right-token', hostCapability: '' })
  const handler = { authenticate: async () => ({ ok: true, session_id: 'must-not-register' }), handle: async () => ({ status: 'accepted' }) }
  const noCapability = bridge.createHostApi().setRouterHandler(handler)
  const wrongCapability = bridge.createHostApi().setRouterHandler(handler, { capability: 'wrong-cap' })
  check('no hostCapability configured warns and fails closed', warnings.some((warning) => warning.includes('hostCapability is not configured'))
    && noCapability?.ok === false && noCapability.code === 'HOST_CAPABILITY_REQUIRED' && bridge.routerHandler === null)
  check('wrong registration capability rejected', wrongCapability?.ok === false && wrongCapability.code === 'HOST_CAPABILITY_REQUIRED' && bridge.routerHandler === null)
  cleanup()
}
{
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  const handler = { authenticate: async () => ({ ok: true, session_id: 'must-not-register' }), handle: async () => ({ status: 'accepted' }) }
  const noCapability = bridge.createHostApi().setRouterHandler(handler)
  const wrongCapability = bridge.createHostApi().setRouterHandler(handler, { capability: 'wrong-cap' })
  check('registration without capability rejected', noCapability?.ok === false && noCapability.code === 'HOST_CAPABILITY_REQUIRED' && bridge.routerHandler === null)
  check('registration with wrong capability rejected', wrongCapability?.ok === false && wrongCapability.code === 'HOST_CAPABILITY_REQUIRED' && bridge.routerHandler === null)
  cleanup()
}

{
  // 未配置令牌：对象 handler 被整体拒绝
  const { bridge, cleanup, botQq } = harness({ routerAuthToken: '' })
  const seen = []
  bridge.setRouterHandler({
    authenticate: async () => ({ ok: true, session_id: 's-1' }),
    handle: async inbound => { seen.push(inbound.event_key); return { status: 'accepted', receive_id: 'x' } },
  }, { capability: 'host-cap' })
  await wait(50)
  check('no configured token → handler stays null (fail-closed)', bridge.routerHandler === null)
  const intake = createRouterIntake({ getHandler: () => bridge.routerHandler })
  const result = await intake.accept({ messageType: 'group', userId: 1, groupId: 2, messageId: 'm1', text: 'hi', atMe: true }, { botQq })
  check('unauthenticated event is blocked, never routed', result.status === 'blocked' && result.reason === 'no_router_handler')
  check('no handler invocation without authentication', seen.length === 0)
  cleanup()
}
{
  // 认证是异步的：完成前保持 null（不回落到半注册状态），完成之后才可用
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  let authenticated = 0
  bridge.setRouterHandler({
    authenticate: async () => { await wait(10); authenticated++; return { ok: true, session_id: 's-2' } },
    handle: async () => ({ status: 'accepted', receive_id: 'x' }),
  }, { capability: 'host-cap' })
  check('handler is not registered before authentication completes', bridge.routerHandler === null)
  await wait(80)
  check('handler registers once authentication succeeded', typeof bridge.routerHandler === 'function' && authenticated === 1)
  cleanup()
}
{
  // 错误令牌：拒绝，且旧会话不得在重新注册期间继续可用
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  bridge.setRouterHandler({
    authenticate: async () => ({ ok: true, session_id: 's-old' }),
    handle: async () => ({ status: 'accepted', receive_id: 'x' }),
  }, { capability: 'host-cap' })
  await wait(50)
  check('first registration authenticated', typeof bridge.routerHandler === 'function')
  bridge.setRouterHandler({
    authenticate: async () => ({ ok: false, code: 'TRANSPORT_AUTH_FAILED' }),
    handle: async () => ({ status: 'accepted', receive_id: 'x' }),
  }, { capability: 'host-cap' })
  check('re-registration invalidates the previous session immediately', bridge.routerHandler === null)
  await wait(50)
  check('refused re-registration leaves no handler (fail-closed)', bridge.routerHandler === null)
  cleanup()
}
{
  // 正确认证：session_id 注入每次调用；intake 透传
  const { bridge, cleanup, botQq } = harness({ routerAuthToken: 'right-token' })
  const sessionsSeen = []
  const hostApi = bridge.createHostApi()
  const off = hostApi.setRouterHandler({
    authenticate: async (token, botId) => (token === 'right-token' && botId === botQq ? { ok: true, session_id: 's-3' } : { ok: false, code: 'X' }),
    handle: async (inbound, session) => { sessionsSeen.push(session?.session_id); return { status: 'accepted', receive_id: 'r1' } },
  }, { capability: 'host-cap' })
  check('valid capability registers through host-only channel', typeof off === 'function' && !('setRouterHandler' in bridge.createExtensionApi()))
  await wait(50)
  check('valid auth registers the wrapped handler', typeof bridge.routerHandler === 'function')
  const intake = createRouterIntake({ getHandler: () => bridge.routerHandler })
  const routed = await intake.accept({ messageType: 'group', userId: 10001, groupId: 55501, messageId: 'm2', text: 'hi', atMe: true }, { botQq })
  check('routed with structured receipt', routed.status === 'routed' && routed.receipt?.status === 'accepted')
  // direct call through the wrapped handler proves the session injection
  await bridge.routerHandler({ event_key: 'qq:v1:10000:group:55501:m2' })
  check('handler receives the authenticated session id', sessionsSeen.at(-1) === 's-3', JSON.stringify(sessionsSeen))
  cleanup()
}
{
  // authenticate 抛错：fail-closed
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  bridge.setRouterHandler({
    authenticate: async () => { throw new Error('boom') },
    handle: async () => ({ status: 'accepted' }),
  }, { capability: 'host-cap' })
  await wait(50)
  check('authenticate throwing keeps handler null', bridge.routerHandler === null)
  cleanup()
}
{
  // P1-4（复核阻断项）：裸函数形态没有 transport 认证能力，必须被拒绝——不得存在免认证的入站旁路
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  const seen = []
  bridge.setRouterHandler(async () => { seen.push('legacy'); return { status: 'accepted', receive_id: 'legacy' } }, { capability: 'host-cap' })
  await wait(30)
  check('bare function handler is refused (no unauthenticated inbound path)', bridge.routerHandler === null && seen.length === 0)
  // 拒绝后入站只能得到 no_router_handler（既不路由也不回落旧 agent）
  {
    const intake = createRouterIntake({ getHandler: () => bridge.routerHandler })
    const blocked = await intake.accept({ messageType: 'group', userId: 1, groupId: 2, messageId: 'm-bare', text: 'hi', atMe: true }, { botQq: 10000 })
    check('refused bare handler leaves inbound blocked', blocked.status === 'blocked' && blocked.reason === 'no_router_handler' && seen.length === 0)
  }
  cleanup()
}
{
  // P1-4（复核阻断项）：迟到的 authenticate 不得覆盖更新/已注销的登记（并发重注册竞态）
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  const order = []
  bridge.setRouterHandler({
    authenticate: async () => { await wait(60); order.push('slow'); return { ok: true, session_id: 'slow-session' } },
    handle: async () => ({ status: 'accepted', receive_id: 'slow' }),
  }, { capability: 'host-cap' })
  const slow = bridge.routerHandler
  bridge.setRouterHandler({
    authenticate: async () => { await wait(5); order.push('fast'); return { ok: true, session_id: 'fast-session' } },
    handle: async () => ({ status: 'accepted', receive_id: 'fast' }),
  }, { capability: 'host-cap' })
  await wait(120)
  check('later registration wins the race', typeof bridge.routerHandler === 'function' && order.join(',') === 'fast,slow')
  const receipt = await bridge.routerHandler({ event_key: 'k-race' })
  check('stale authenticate cannot overwrite the newer registration', receipt.receive_id === 'fast')
  // 注销后迟到的注册结果必须无效
  bridge.setRouterHandler(null, { capability: 'host-cap' })
  await wait(80)
  check('disposed registration stays disposed', bridge.routerHandler === null)
  cleanup()
}
{
  // P1-5（复核阻断项）：router-only 下旧扩展出站 API 必须失败关闭（唯一出站 = sendRouterText）
  const { bridge, cleanup } = harness({ routerAuthToken: 'right-token' })
  await wait(10)
  bridge.setRouterHandler({
    authenticate: async () => ({ ok: true, session_id: 's-out' }),
    handle: async () => ({ status: 'accepted', receive_id: 'x' }),
  }, { capability: 'host-cap' })
  await wait(30)
  const api = bridge.createExtensionApi()
  const calls = []
  for (const [name, args] of [['sendText', ['g:20001', 'hello']], ['sendImage', ['g:20001', '/tmp/x.png']],
    ['sendFile', ['g:20001', '/tmp/x.txt']], ['sendVoice', ['g:20001', 'hi']], ['recall', ['g:20001', 1]], ['react', ['g:20001', 'm-1', '1']]]) {
    const result = await api[name](...args)
    calls.push([name, result && result.ok === false, typeof (result && result.reason) === 'string' ? result.reason : ''])
  }
  check('router-only closes every legacy outbound API', calls.every(([, closed]) => closed === true), JSON.stringify(calls.map(c => c[0])))
  check('router-only refusal names the host Outbox', calls.every(([, , reason]) => reason.includes('router-only')), calls[0][2])
  const hostApi = bridge.createHostApi()
  check('router-only host seams are capability-gated and absent from generic extension API',
    typeof hostApi.sendRouterText === 'function' && typeof hostApi.setRouterHandler === 'function'
      && !('sendRouterText' in api) && !('setRouterHandler' in api))
  check('generic config snapshot does not expose hostCapability', !('hostCapability' in api.config()))
  const hostContext = { set(name, value) { this[name] = value } }
  const publicApi = bridge.createExtensionApi()
  attachExtensionService(hostContext, hostApi, publicApi)
  check('ctx.qqBridge receives host API while global registry remains generic',
    hostContext.qqBridge === hostApi && getExtensionApi() === publicApi
      && !('setRouterHandler' in getExtensionApi()) && !('sendRouterText' in getExtensionApi()))
  cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
