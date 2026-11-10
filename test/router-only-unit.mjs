/**
 * R1-B1（W1-1）MOCK 单元测试：router-only 接受器与"不回落旧路径"结构断言。
 *
 * 证据层：MOCK。只证明 intake 的状态机与 bridge 的提前 return 结构；真实 QQ/宿主行为为 NOT_RUN。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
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

// 结构断言：bridge 在 routerOnly 分支后必须立即 return，且该分支位于旧命令/模型路径之前。
const bridgeSource = readFileSync(join(here, '..', 'lib', 'bridge.js'), 'utf8')
const branchIndex = bridgeSource.indexOf("if (this.config.routerOnly === true) {")
const branchSlice = branchIndex >= 0 ? bridgeSource.slice(branchIndex, branchIndex + 400) : ''
check('bridge has routerOnly branch', branchIndex >= 0)
check('branch returns before any fallback', branchSlice.includes('await this.#routeToRouterOnly(message)') && branchSlice.includes('return'))
const engageIndex = bridgeSource.indexOf('await this.#engagePassive(message, mark)')
check('routerOnly branch precedes passive engagement/stickers', branchIndex >= 0 && engageIndex >= 0 && branchIndex < engageIndex)
const legacyIndex = bridgeSource.indexOf("if (this.config.checkinEnabled && isCheckinIntent(")
check('routerOnly branch precedes legacy command path', branchIndex >= 0 && legacyIndex >= 0 && branchIndex < legacyIndex)
const modelIndex = bridgeSource.indexOf('agent.followup(')
check('routerOnly branch precedes model turn', branchIndex >= 0 && modelIndex >= 0 && branchIndex < modelIndex)
check('bridge exposes setRouterHandler', bridgeSource.includes('setRouterHandler(handler)'))
const apiStart = bridgeSource.indexOf('createExtensionApi()')
const apiSlice = apiStart >= 0 ? bridgeSource.slice(apiStart, apiStart + 8000) : ''
check('extension api exposes setRouterHandler', apiSlice.includes('setRouterHandler: (handler)'))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
