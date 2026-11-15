/**
 * R3 单元测试：router-only 受控文件出站 seam（`sendRouterFile`）。
 *
 * 证据层：MOCK。只证明 seam 的回执语义——host capability 保护、routerOnly 强制、payload/路径
 * 校验（提交前拒绝＝provably_not_submitted）、目标白名单、attempt 去重，以及 file_id 透传规则：
 * 真实非空 file_id 才是 sent+file_id；缺失/null 与 retcode 非零/超时一律保守 unknown（不补造、
 * 不自动重发）。真实 QQ 送达 NOT_RUN。不创建第二发送队列。
 */
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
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
function harness({ routerOnly = true, socket = 'open', uploadResult, uploadError, roots = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-file-'))
  mkdirSync(join(dir, 'staging'), { recursive: true })
  const calls = []
  const bridge = new QQBridge(
    { logger: { info() {}, warn() {} } },
    { cwd: dir, routerOnly, botQq: 10000, hostCapability: 'host-cap', allowGroups: [55501], allowUsers: [10001],
      routerFileRoots: roots, routerFileMaxBytes: 1024 * 1024 },
    {
      currentSocket: () => (socket === null ? null : { readyState: 1, OPEN: 1 }),
      uploadFile: async (sock, messageType, targetId, file, name) => {
        calls.push({ messageType, targetId, file, name })
        if (uploadError) throw uploadError
        return uploadResult
      },
    },
    { info() {}, warn() {} },
  )
  bridge.routerHandler = null
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { bridge, calls, dir, cleanup }
}

const stagedFileOf = (dir, name = 'task-abc-r1.md', bytes = '# sealed report\n') => {
  const path = join(dir, 'staging', name)
  writeFileSync(path, bytes)
  return path
}

{
  const { bridge, calls, dir, cleanup } = harness({ uploadResult: { file_id: 'FILE-123', message_id: 'M-9' } })
  const hostApi = bridge.createHostApi()
  const path = stagedFileOf(dir)
  const r = await hostApi.sendRouterFile({ channel: 'private', conversation_id: '10001', path, name: 'task-abc-r1.md', client_msg_id: 'a-1' }, { capability: 'host-cap' })
  check('real non-empty file_id maps to sent+file_id', r.status === 'sent' && r.file_id === 'FILE-123' && r.action === 'upload_private_file', JSON.stringify(r))
  check('exactly one upload action with the staged path and neutral name',
    calls.length === 1 && calls[0].messageType === 'private' && calls[0].targetId === 10001 && calls[0].file === path && calls[0].name === 'task-abc-r1.md')
  // 重复 attempt：本次调用确定未提交（provably_not_submitted），不再发起第二次 action
  const dup = await hostApi.sendRouterFile({ channel: 'private', conversation_id: '10001', path, name: 'task-abc-r1.md', client_msg_id: 'a-1' }, { capability: 'host-cap' })
  check('duplicate attempt refuses before submission', dup.status === 'failed' && dup.provably_not_submitted === true && dup.reason === 'duplicate_client_msg_id')
  check('no second QQ upload after attempt dedup', calls.length === 1)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness({ uploadResult: { file_id: 'must-not-map' } })
  const payload = { channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-cap' }
  const noCapability = await bridge.sendRouterFile(payload)
  const wrongCapability = await bridge.sendRouterFile(payload, { capability: 'wrong-cap' })
  check('file send without capability is rejected', noCapability?.ok === false && noCapability.code === 'HOST_CAPABILITY_REQUIRED')
  check('file send with wrong capability is rejected', wrongCapability?.ok === false && wrongCapability.code === 'HOST_CAPABILITY_REQUIRED')
  check('capability refusals never reach OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness({ routerOnly: false, uploadResult: { file_id: 'nope' } })
  const r = await bridge.createHostApi().sendRouterFile({ channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-ro' }, { capability: 'host-cap' })
  check('routerOnly off refuses the file seam before submission', r.status === 'failed' && r.provably_not_submitted === true && r.reason === 'router_only_disabled')
  check('refused file never reaches OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness()
  const api = bridge.createHostApi()
  const path = stagedFileOf(dir)
  const badPayloads = [
    { channel: 'cluster', conversation_id: '10001', path, name: 'x.md' },
    { channel: 'private', conversation_id: 'not-a-number', path, name: 'x.md' },
    { channel: 'private', conversation_id: '10001', path: '', name: 'x.md' },
    { channel: 'private', conversation_id: '10001', path: 42, name: 'x.md' },
    { channel: 'private', conversation_id: '10001', path, name: 7 },
    null,
  ]
  let refused = 0
  for (const payload of badPayloads) {
    const r = await api.sendRouterFile(payload, { capability: 'host-cap' })
    if (r.status === 'failed' && r.provably_not_submitted === true && r.reason === 'invalid_payload') refused++
  }
  check('malformed payloads refuse before submission (6/6)', refused === badPayloads.length, `${refused}/${badPayloads.length}`)
  check('malformed payloads never reach OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness()
  const denied = await bridge.createHostApi().sendRouterFile(
    { channel: 'group', conversation_id: '99999', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-target' },
    { capability: 'host-cap' },
  )
  check('target outside allowlists rejected', denied?.ok === false && denied.code === 'TARGET_NOT_ALLOWED')
  check('denied target never reaches OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness()
  const outside = '/etc/hostname'
  const r = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: outside, name: 'x.md', client_msg_id: 'a-path' },
    { capability: 'host-cap' },
  )
  check('path outside allowed roots refuses before submission', r.status === 'failed' && r.provably_not_submitted === true && String(r.reason).startsWith('file_rejected'), JSON.stringify(r))
  const missing = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: join(dir, 'staging', 'missing.md'), name: 'x.md', client_msg_id: 'a-path2' },
    { capability: 'host-cap' },
  )
  check('missing staged file refuses before submission', missing.status === 'failed' && missing.provably_not_submitted === true)
  check('path refusals never reach OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness()
  const big = join(dir, 'staging', 'big.md')
  writeFileSync(big, Buffer.alloc(1024 * 1024 + 1))
  const r = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: big, name: 'big.md', client_msg_id: 'a-big' },
    { capability: 'host-cap' },
  )
  check('oversized staged file refuses before submission', r.status === 'failed' && r.provably_not_submitted === true)
  check('oversized file never reaches OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness({ socket: null })
  const r = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-sock' },
    { capability: 'host-cap' },
  )
  check('no OneBot connection refuses before submission', r.status === 'failed' && r.provably_not_submitted === true && r.reason === 'no_onebot_connection')
  cleanup()
}

{
  // 成功响应但 file_id 缺失/null → unknown（不补造 ID，不映射 file_action_ack）
  for (const [label, result] of [['missing file_id', {}], ['null file_id', { file_id: null }], ['empty file_id', { file_id: '' }]]) {
    const { bridge, calls, dir, cleanup } = harness({ uploadResult: result })
    const r = await bridge.createHostApi().sendRouterFile(
      { channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: `a-${label}` },
      { capability: 'host-cap' },
    )
    check(`${label} on success converges to unknown (never file_action_ack)`, r.status === 'unknown' && r.reason === 'file_id_missing', JSON.stringify(r))
    check(`${label}: the action did reach OneBot exactly once`, calls.length === 1)
    cleanup()
  }
}

{
  // retcode 非零 / 异常 / 超时：不能一概判未提交 → 保守 unknown
  const { bridge, calls, dir, cleanup } = harness({ uploadError: new Error('OneBot action upload_private_file failed: {"status":"failed","retcode":1200}') })
  const r = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-retcode' },
    { capability: 'host-cap' },
  )
  check('backend non-acceptance stays unknown (never auto not_submitted)', r.status === 'unknown' && r.action === 'upload_private_file', JSON.stringify(r))
  check('the refused-outcome action did reach OneBot once', calls.length === 1)
  cleanup()
}

{
  // 群目标走 upload_group_file（本阶段不做群实发，仅锁 action 名与参数形状）
  const { bridge, calls, dir, cleanup } = harness({ uploadResult: { file_id: 'G-1' } })
  const r = await bridge.createHostApi().sendRouterFile(
    { channel: 'group', conversation_id: '55501', path: stagedFileOf(dir), name: 'g.md', client_msg_id: 'a-group' },
    { capability: 'host-cap' },
  )
  check('group target maps to upload_group_file', r.status === 'sent' && r.action === 'upload_group_file' && calls[0].messageType === 'group' && calls[0].targetId === 55501)
  cleanup()
}

console.log(`\nfile-delivery-unit: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
