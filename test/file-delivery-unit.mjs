/**
 * R3 单元测试：router-only 受控文件出站 seam（`sendRouterFile`）。
 *
 * 证据层：MOCK。只证明 seam 的回执语义——host capability 保护、routerOnly 强制、payload/路径
 * 校验（提交前拒绝＝ok:false + status:'failed' + provably_not_submitted + retryable 分类）、目标白名单、
 * attempt 去重，以及 file_id 透传规则：
 * 真实非空 file_id 才是 sent+file_id；缺失/null 与 retcode 非零/超时一律保守 unknown（不补造、
 * 不自动重发）。真实 QQ 送达 NOT_RUN。不创建第二发送队列。
 */
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'
import { Config } from '../lib/index.js'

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

/** 真实 QQBridge + 最小桩依赖（temp cwd；不连 OneBot，不出网）。 */
function harness({ routerOnly = true, socket = 'open', uploadResult, uploadError, roots = [], inlineMaxBytes = 1024, maxBytes = 1024 * 1024 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-file-'))
  mkdirSync(join(dir, 'staging'), { recursive: true })
  const calls = []
  const bridge = new QQBridge(
    { logger: { info() {}, warn() {} } },
    { cwd: dir, routerOnly, botQq: 10000, hostCapability: 'host-cap', allowGroups: [55501], allowUsers: [10001],
      routerFileRoots: roots, routerFileMaxBytes: maxBytes, routerFileInlineMaxBytes: inlineMaxBytes },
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
  check('duplicate attempt refuses before submission with structured non-retryable receipt',
    isPreSubmit(dup, 'DUPLICATE_CLIENT_MSG_ID', false) && dup.reason === 'duplicate_client_msg_id', JSON.stringify(dup))
  check('no second QQ upload after attempt dedup', calls.length === 1)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness({ uploadResult: { file_id: 'must-not-map' } })
  const payload = { channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-cap' }
  const noCapability = await bridge.sendRouterFile(payload)
  const wrongCapability = await bridge.sendRouterFile(payload, { capability: 'wrong-cap' })
  check('file send without capability is rejected with structured non-retryable receipt',
    isPreSubmit(noCapability, 'HOST_CAPABILITY_REQUIRED', false), JSON.stringify(noCapability))
  check('file send with wrong capability is rejected with structured non-retryable receipt',
    isPreSubmit(wrongCapability, 'HOST_CAPABILITY_REQUIRED', false), JSON.stringify(wrongCapability))
  check('capability refusals never reach OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness({ routerOnly: false, uploadResult: { file_id: 'nope' } })
  const r = await bridge.createHostApi().sendRouterFile({ channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-ro' }, { capability: 'host-cap' })
  check('routerOnly off refuses the file seam before submission',
    isPreSubmit(r, 'ROUTER_ONLY_DISABLED', false) && r.reason === 'router_only_disabled', JSON.stringify(r))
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
    if (isPreSubmit(r, 'INVALID_PAYLOAD', false) && r.reason === 'invalid_payload') refused++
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
  check('target outside allowlists rejected with structured non-retryable receipt',
    isPreSubmit(denied, 'TARGET_NOT_ALLOWED', false), JSON.stringify(denied))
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
  check('path outside allowed roots refuses before submission',
    isPreSubmit(r, 'FILE_REJECTED', false) && String(r.reason).startsWith('file_rejected'), JSON.stringify(r))
  const missing = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: join(dir, 'staging', 'missing.md'), name: 'x.md', client_msg_id: 'a-path2' },
    { capability: 'host-cap' },
  )
  check('missing staged file refuses before submission', isPreSubmit(missing, 'FILE_REJECTED', false), JSON.stringify(missing))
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
  check('oversized staged file refuses before submission', isPreSubmit(r, 'FILE_REJECTED', false), JSON.stringify(r))
  check('oversized file never reaches OneBot', calls.length === 0)
  cleanup()
}

{
  const { bridge, calls, dir, cleanup } = harness({ socket: null })
  const r = await bridge.createHostApi().sendRouterFile(
    { channel: 'private', conversation_id: '10001', path: stagedFileOf(dir), name: 'x.md', client_msg_id: 'a-sock' },
    { capability: 'host-cap' },
  )
  check('no OneBot connection refuses with structured retryable receipt',
    isPreSubmit(r, 'NO_ONEBOT_CONNECTION', true) && r.reason === 'no_onebot_connection', JSON.stringify(r))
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
    check(`${label} on success converges to unknown (never file_action_ack)`,
      r.status === 'unknown' && r.reason === 'file_id_missing' && r.provably_not_submitted !== true, JSON.stringify(r))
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
  check('backend non-acceptance stays unknown (never auto not_submitted)',
    r.status === 'unknown' && r.action === 'upload_private_file' && r.provably_not_submitted !== true, JSON.stringify(r))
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

// ── D9 (#51)：inline_base64 跨容器传文件 ────────────────────────────────────────
{
  // content_base64 → base64://<...> 经 upload_private_file；file_id 映射 sent
  const { bridge, calls, cleanup } = harness({ inlineMaxBytes: 64, uploadResult: { file_id: 'INLINE-1' } })
  const api = bridge.createHostApi()
  const raw = Buffer.from('inline report body\n')
  const r = await api.sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', content_base64: raw.toString('base64'), name: 'inline.md', client_msg_id: 'in-1' },
    { capability: 'host-cap' },
  )
  check('inline_base64 content maps to base64:// wire payload and sent+file_id',
    r.status === 'sent' && r.file_id === 'INLINE-1' && r.action === 'upload_private_file'
      && calls.length === 1 && calls[0].messageType === 'private' && calls[0].targetId === 10001
      && calls[0].file === `base64://${raw.toString('base64')}` && calls[0].name === 'inline.md', JSON.stringify(r))
  const dup = await api.sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', content_base64: raw.toString('base64'), name: 'inline.md', client_msg_id: 'in-1' },
    { capability: 'host-cap' },
  )
  check('inline_base64 duplicate attempt refuses before submission',
    isPreSubmit(dup, 'DUPLICATE_CLIENT_MSG_ID', false) && dup.reason === 'duplicate_client_msg_id', JSON.stringify(dup))
  check('inline_base64 duplicate never reaches OneBot again', calls.length === 1)
  cleanup()
}

{
  // 超限：解码字节 > routerFileInlineMaxBytes → 提交前拒绝
  const { bridge, calls, cleanup } = harness({ inlineMaxBytes: 64 })
  const r = await bridge.createHostApi().sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', content_base64: Buffer.alloc(65, 7).toString('base64'), name: 'big.md', client_msg_id: 'in-big' },
    { capability: 'host-cap' },
  )
  check('inline_base64 over limit refuses before submission',
    isPreSubmit(r, 'INLINE_TOO_LARGE', false) && r.reason === 'inline_too_large', JSON.stringify(r))
  check('inline_base64 over limit never reaches OneBot', calls.length === 0)
  cleanup()
}

{
  // 群聊与未授权目标一律拒发（inline 仅限主人私聊）
  const { bridge, calls, cleanup } = harness({ inlineMaxBytes: 256 })
  const api = bridge.createHostApi()
  const body = Buffer.from('hi').toString('base64')
  const group = await api.sendRouterFile(
    { mode: 'inline_base64', channel: 'group', conversation_id: '55501', content_base64: body, name: 'g.md', client_msg_id: 'in-g' },
    { capability: 'host-cap' },
  )
  check('inline_base64 group target rejected',
    isPreSubmit(group, 'TARGET_NOT_ALLOWED', false), JSON.stringify(group))
  const stranger = await api.sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10002', content_base64: body, name: 's.md', client_msg_id: 'in-s' },
    { capability: 'host-cap' },
  )
  check('inline_base64 stranger target rejected',
    isPreSubmit(stranger, 'TARGET_NOT_ALLOWED', false), JSON.stringify(stranger))
  const noCap = await bridge.sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', content_base64: body, name: 'x.md', client_msg_id: 'in-nc' },
  )
  check('inline_base64 without host capability rejected',
    isPreSubmit(noCap, 'HOST_CAPABILITY_REQUIRED', false), JSON.stringify(noCap))
  check('inline_base64 refusals never reach OneBot', calls.length === 0)
  cleanup()
}

{
  // inline 从允许路径读取并编码（不允许根 / 超限路径仍拒）
  const { bridge, calls, dir, cleanup } = harness({ inlineMaxBytes: 64, maxBytes: 1024 * 1024, uploadResult: { file_id: 'INLINE-2' } })
  const api = bridge.createHostApi()
  const staged = stagedFileOf(dir, 'inline-path.md', 'path body\n')
  const r = await api.sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', path: staged, client_msg_id: 'in-p' },
    { capability: 'host-cap' },
  )
  check('inline_base64 path mode encodes allowed file to base64://',
    r.status === 'sent' && calls.length === 1 && calls[0].file === `base64://${readFileSync(staged).toString('base64')}` && calls[0].name === 'inline-path.md', JSON.stringify(r))
  const outside = await api.sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', path: '/etc/hostname', client_msg_id: 'in-p2' },
    { capability: 'host-cap' },
  )
  check('inline_base64 path outside allowed roots refuses before submission',
    isPreSubmit(outside, 'FILE_REJECTED', false) && String(outside.reason).startsWith('file_rejected'), JSON.stringify(outside))
  cleanup()
}

{
  // inline 模式缺少 content_base64 与 path → 提交前 INVALID_PAYLOAD（不可重试）
  const { bridge, calls, cleanup } = harness({ inlineMaxBytes: 64 })
  const r = await bridge.createHostApi().sendRouterFile(
    { mode: 'inline_base64', channel: 'private', conversation_id: '10001', name: 'none.md', client_msg_id: 'in-none' },
    { capability: 'host-cap' },
  )
  check('inline_base64 without content or path is structured non-retryable invalid payload',
    isPreSubmit(r, 'INVALID_PAYLOAD', false) && r.reason === 'invalid_payload', JSON.stringify(r))
  check('inline_base64 invalid payload never reaches OneBot', calls.length === 0)
  cleanup()
}

// ── D9 (#51)：只读能力探活 probeRouterFileCapability ──────────────────────────
{
  const { bridge, cleanup } = harness({ inlineMaxBytes: 4096, maxBytes: 8192 })
  const api = bridge.createHostApi()
  const ext = bridge.createExtensionApi()
  const ok = await api.probeRouterFileCapability({ capability: 'host-cap' })
  check('probe returns ok + connected + routerOnly + modes + limits + implementation',
    ok?.ok === true && ok.connected === true && ok.routerOnly === true
      && JSON.stringify(ok.modes) === JSON.stringify(['inline_base64', 'local_path'])
      && ok.maxInlineBytes === 4096 && ok.maxFileBytes === 8192
      && ok.implementation && typeof ok.implementation === 'object', JSON.stringify(ok))
  check('probe leaks no secret or absolute host path',
    !JSON.stringify(ok).includes('host-cap') && !JSON.stringify(ok).includes(bridge.config.cwd))
  const noCap = await api.probeRouterFileCapability()
  const wrong = await api.probeRouterFileCapability({ capability: 'wrong-cap' })
  check('probe without/wrong capability is rejected', noCap?.ok === false && noCap.code === 'HOST_CAPABILITY_REQUIRED' && wrong?.ok === false && wrong.code === 'HOST_CAPABILITY_REQUIRED')
  check('probeRouterFileCapability is absent from generic extension API', !('probeRouterFileCapability' in ext) && !('sendRouterFile' in ext))
  cleanup()
}

{
  // routerOnly 关闭：探活如实报 modes=[] 且 routerOnly=false；无连接：connected=false
  const { bridge, cleanup } = harness({ routerOnly: false, socket: null, inlineMaxBytes: 2048 })
  const r = await bridge.createHostApi().probeRouterFileCapability({ capability: 'host-cap' })
  check('probe reflects routerOnly off and offline socket', r?.ok === true && r.routerOnly === false && r.connected === false && Array.isArray(r.modes) && r.modes.length === 0, JSON.stringify(r))
  check('probe maxInlineBytes reflects configured inline limit', r.maxInlineBytes === 2048)
  cleanup()
}

{
  // schema 默认值：routerFileInlineMaxBytes = 5 MiB
  const cfg = Config({})
  check('Config schema default routerFileInlineMaxBytes is 5 MiB', cfg.routerFileInlineMaxBytes === 5 * 1024 * 1024, String(cfg.routerFileInlineMaxBytes))
}

console.log(`\nfile-delivery-unit: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
