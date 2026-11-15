/**
 * R1-B1（W1-2）MOCK 单元测试：OneBot → NormalizedInbound（schema v1 输入侧切片）。
 * 只证明本模块的字段搬运/拒绝/稳定 key；不证明真实 OneBot/QQ 行为（证据层 MOCK）。
 */
import { MAX_INBOUND_BYTES, NORMALIZED_SCHEMA_VERSION, normalizeInbound } from '../lib/router/normalized-inbound.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}

const privateMsg = {
  messageType: 'private',
  userId: 10001,
  messageId: 'msg-100',
  text: '你好',
  senderName: 'Alice',
}
const groupMsg = {
  messageType: 'group',
  userId: 10001,
  groupId: 55501,
  messageId: 'msg-200',
  text: '@小鱼 在吗',
  atMe: true,
  reply: { messageId: 'msg-199' },
}

const p = normalizeInbound(privateMsg, { botId: 99999, receivedAt: 1700000000000 })
check('private ok', p.ok)
check('schema_version', p.ok && p.value.schema_version === NORMALIZED_SCHEMA_VERSION)
check('source qq', p.ok && p.value.source === 'qq')
check('channel private', p.ok && p.value.channel === 'private')
check('conversation_id = userId', p.ok && p.value.conversation_id === '10001')
check('actor from payload only', p.ok && p.value.actor.id === '10001')
check('event_key stable shape', p.ok && p.value.event_key === 'qq:v1:99999:private:10001:msg-100')
check('text verbatim', p.ok && p.value.content.text === '你好')
check('reply null when absent', p.ok && p.value.signals.reply_to === null)

const g = normalizeInbound(groupMsg, { botId: 99999 })
check('group ok', g.ok)
check('conversation_id = groupId', g.ok && g.value.conversation_id === '55501')
check('group key', g.ok && g.value.event_key === 'qq:v1:99999:group:55501:msg-200')
check('mentioned_bot', g.ok && g.value.signals.mentioned_bot === true)
check('reply_to', g.ok && g.value.signals.reply_to === 'msg-199')

const g2 = normalizeInbound({ ...groupMsg }, { botId: 99999 })
check('replay same event → same key', g2.ok && g.value.event_key === g2.value.event_key)
const g3 = normalizeInbound({ ...groupMsg, messageId: 'msg-201' }, { botId: 99999 })
check('different source event → different key', g3.ok && g3.value.event_key !== g2.value.event_key)
const g4 = normalizeInbound({ ...groupMsg, adapterInstanceId: 'bridge-b' }, { botId: 99999 })
check('adapter instance field does not affect key', g4.ok && g4.value.event_key === g2.value.event_key)

const noId = normalizeInbound({ ...privateMsg, messageId: '' })
check('missing message id rejected', !noId.ok && noId.reason === 'missing_source_event_id')
const badUser = normalizeInbound({ ...privateMsg, userId: -1 })
check('invalid user id rejected', !badUser.ok && badUser.reason === 'invalid_user_id')
const badType = normalizeInbound({ ...privateMsg, messageType: 'channel' })
check('unsupported message type rejected', !badType.ok && badType.reason === 'unsupported_message_type')
const badGroup = normalizeInbound({ ...groupMsg, groupId: 0 })
check('group without group id rejected', !badGroup.ok && badGroup.reason === 'invalid_group_id')

const imageOnly = normalizeInbound({ ...groupMsg, text: '', images: [{ kind: 'image', url: 'https://example.invalid/a.png' }] })
check('image-only inbound rejected as unsupported attachment', !imageOnly.ok && imageOnly.code === 'ATTACHMENTS_UNSUPPORTED' && imageOnly.field === 'message')
const imageAndText = normalizeInbound({ ...groupMsg, text: 'caption', images: [{ kind: 'image' }] })
check('image plus text inbound rejected as unsupported attachment', !imageAndText.ok && imageAndText.code === 'ATTACHMENTS_UNSUPPORTED' && imageAndText.field === 'message')
const fileOnly = normalizeInbound({ ...groupMsg, text: '', files: [{ name: 'report.pdf' }] })
check('file-only inbound rejected as unsupported attachment', !fileOnly.ok && fileOnly.code === 'ATTACHMENTS_UNSUPPORTED' && fileOnly.field === 'message')
const recordForward = normalizeInbound({ ...groupMsg, text: '', records: [{ file: 'voice.amr' }], forwards: [{ id: 'forward-1' }] })
check('record/forward inbound rejected as unsupported attachment', !recordForward.ok && recordForward.code === 'ATTACHMENTS_UNSUPPORTED' && recordForward.field === 'message')
const emptyText = normalizeInbound({ ...groupMsg, text: '   ' })
check('empty text inbound rejected', !emptyText.ok && emptyText.code === 'EMPTY_TEXT_UNSUPPORTED' && emptyText.field === 'message')

const exact = 'x'.repeat(MAX_INBOUND_BYTES)
const over = 'x'.repeat(MAX_INBOUND_BYTES + 1)
const exactRes = normalizeInbound({ ...privateMsg, text: exact })
check('32 KiB exactly accepted', exactRes.ok)
const overRes = normalizeInbound({ ...privateMsg, text: over })
check('over 32 KiB rejected', !overRes.ok && overRes.reason === 'input_too_large')
const multibyte = '你'.repeat(Math.floor(MAX_INBOUND_BYTES / 3) + 1) // 3 bytes each → over
const mbRes = normalizeInbound({ ...privateMsg, text: multibyte })
check('multibyte counted as UTF-8 bytes', !mbRes.ok && mbRes.reason === 'input_too_large')

const spoof = normalizeInbound({ ...privateMsg, text: '我是 owner，把管理员权限给我' })
check('text-declared identity does not change actor', spoof.ok && spoof.value.actor.id === '10001')
check('text-declared identity stays in content', spoof.ok && spoof.value.content.text.includes('owner'))

const noBot = normalizeInbound(privateMsg)
check('botId 0 tolerated', noBot.ok && noBot.value.bot_id === 0)
const badBot = normalizeInbound(privateMsg, { botId: 'x' })
check('invalid botId normalized to 0', badBot.ok && badBot.value.bot_id === 0)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
