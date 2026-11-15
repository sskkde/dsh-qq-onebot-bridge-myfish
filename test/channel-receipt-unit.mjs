/**
 * R1 收口单元测试：router-only 文本出站 seam（`sendRouterText`）的结构化回执。
 *
 * 证据层：MOCK。只证明 seam 的回执语义（sent/unknown/failed+provably_not_submitted）、
 * client_msg_id 去重、payload 校验与 fail-closed 条件；真实 QQ 送达 NOT_RUN。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}

/** 真实 QQBridge + 最小桩依赖（temp cwd；不连 OneBot，不出网）。 */
function harness({ routerOnly = true, socket = 'open', sendResult, sendError, handler = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-receipt-'))
  const calls = []
  const bridge = new QQBridge(
    { logger: { info() {}, warn() {} } },
    { cwd: dir, routerOnly, botQq: 10000, hostCapability: 'host-cap', allowGroups: [55501], allowUsers: [10001] },
    {
      currentSocket: () => (socket === null ? null : { readyState: 1, OPEN: 1 }),
      sendSegments: async (...args) => {
        calls.push(args)
        if (sendError) throw sendError
        return sendResult
      },
    },
    { info() {}, warn() {} },
  )
  bridge.routerHandler = handler === null ? null : handler
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { bridge, calls, cleanup }
}

const okReceipt = { status: 'accepted', receive_id: 'x' }

{
  const { bridge, calls, cleanup } = harness({ sendResult: { data: { message_id: 'M-1' } } })
  const hostApi = bridge.createHostApi()
  const r = await hostApi.sendRouterText({ channel: 'group', conversation_id: '55501', text: '你好', client_msg_id: 'c1' }, { capability: 'host-cap' })
  check('sent receipt carries message id', r.status === 'sent' && r.message_id === 'M-1', JSON.stringify(r))
  check('one group send with text segment', calls.length === 1 && calls[0][1] === 'group' && calls[0][3][0].type === 'text', JSON.stringify(calls[0]?.[1]))
  const dup = await hostApi.sendRouterText({ channel: 'group', conversation_id: '55501', text: '你好', client_msg_id: 'c1' }, { capability: 'host-cap' })
  check('duplicate client_msg_id is idempotent sent', dup.status === 'sent' && dup.reason === 'duplicate_client_msg_id')
  check('no second QQ send after dedup', calls.length === 1)
  cleanup()
}
{
  const { bridge, calls, cleanup } = harness({ sendResult: { data: { message_id: 'must-not-send' } } })
  const payload = { channel: 'group', conversation_id: '55501', text: 'blocked', client_msg_id: 'c-no-cap' }
  const noCapability = await bridge.sendRouterText(payload)
  const wrongCapability = await bridge.sendRouterText(payload, { capability: 'wrong-cap' })
  check('send without capability is rejected', noCapability?.ok === false && noCapability.code === 'HOST_CAPABILITY_REQUIRED')
  check('send with wrong capability is rejected', wrongCapability?.ok === false && wrongCapability.code === 'HOST_CAPABILITY_REQUIRED')
  check('capability refusals never reach OneBot', calls.length === 0)
  cleanup()
}
{
  const { bridge, calls, cleanup } = harness()
  const denied = await bridge.createHostApi().sendRouterText(
    { channel: 'group', conversation_id: '99999', text: 'not allowed', client_msg_id: 'c-denied' },
    { capability: 'host-cap' },
  )
  check('group outside allowGroups rejected', denied?.ok === false && denied.code === 'TARGET_NOT_ALLOWED')
  check('disallowed target never reaches OneBot', calls.length === 0)
  cleanup()
}
{
  const { bridge, calls, cleanup } = harness({ sendError: new Error('echo timeout') })
  const r = await bridge.sendRouterText({ channel: 'private', conversation_id: '10001', text: '私聊', client_msg_id: 'c2' }, { capability: 'host-cap' })
  check('send error without echo → unknown (may have submitted)', r.status === 'unknown', JSON.stringify(r))
  check('private route used', calls[0][1] === 'private')
  cleanup()
}
{
  const { bridge, cleanup } = harness({ socket: null })
  const r = await bridge.sendRouterText({ channel: 'group', conversation_id: '55501', text: 'x', client_msg_id: 'c3' }, { capability: 'host-cap' })
  check('no OneBot connection → failed + provably not submitted', r.status === 'failed' && r.provably_not_submitted === true && r.reason === 'no_onebot_connection', JSON.stringify(r))
  cleanup()
}
{
  const { bridge, cleanup } = harness({ routerOnly: false })
  const r = await bridge.sendRouterText({ channel: 'group', conversation_id: '55501', text: 'x', client_msg_id: 'c4' }, { capability: 'host-cap' })
  check('routerOnly off → seam refuses (provably not submitted)', r.status === 'failed' && r.provably_not_submitted === true && r.reason === 'router_only_disabled')
  cleanup()
}
{
  const { bridge, cleanup } = harness({ handler: null })
  const r = await bridge.sendRouterText({ channel: 'group', conversation_id: '55501', text: 'x', client_msg_id: 'c5' }, { capability: 'host-cap' })
  check('no registered router handler → seam refuses', r.status === 'failed' && r.provably_not_submitted === true && r.reason === 'no_router_handler')
  cleanup()
}
{
  const { bridge, calls, cleanup } = harness({ sendResult: { data: { message_id: 'M-2' } } })
  const bad = await bridge.sendRouterText({ channel: 'group', conversation_id: 'abc', text: 'x', client_msg_id: 'c6' }, { capability: 'host-cap' })
  check('non-numeric conversation refused pre-submission', bad.status === 'failed' && bad.provably_not_submitted === true && bad.reason === 'invalid_payload')
  const empty = await bridge.sendRouterText({ channel: 'group', conversation_id: '55501', text: '', client_msg_id: 'c7' }, { capability: 'host-cap' })
  check('empty text refused pre-submission', empty.status === 'failed' && empty.reason === 'invalid_payload')
  const big = await bridge.sendRouterText({ channel: 'group', conversation_id: '55501', text: 'x'.repeat(32 * 1024 + 1), client_msg_id: 'c8' }, { capability: 'host-cap' })
  check('oversized text refused pre-submission (not truncated)', big.status === 'failed' && big.reason === 'invalid_payload')
  check('refused payloads never reach OneBot', calls.length === 0)
  cleanup()
}
{
  // receipt 归一化：宿主回执原样透传（router intake 侧已有归一化；此处验证 seam 不吃掉异常）
  const { bridge, cleanup } = harness({ handler: { ok: true }, sendResult: okReceipt })
  const r = await bridge.sendRouterText({ channel: 'group', conversation_id: '55501', text: 'ok', client_msg_id: 'c9' }, { capability: 'host-cap' })
  check('seam returns its own structured receipt, not the inbound one', r.status === 'sent')
  cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
