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

// —— D3（docs #95）：仅私聊放行受控 images（含纯图 text === ''）；群聊/文件/语音/转发保持 fail-closed ——
const privateImageOnly = normalizeInbound({
  ...privateMsg,
  messageId: 'msg-100-image',
  text: '',
  images: [{ kind: 'image', subType: 1, summary: '[动画表情]', url: 'https://example.invalid/a.png', file: 'a.png', injected: 'drop-me' }],
}, { botId: 99999, receivedAt: 1700000000000 })
check('private image-only inbound accepted (empty text)', privateImageOnly.ok, JSON.stringify(privateImageOnly))
const privateImage = privateImageOnly.ok ? privateImageOnly.value : null
check('private image maps into content.images with controlled shape',
  privateImage !== null && Array.isArray(privateImage.content.images) && privateImage.content.images.length === 1
  && privateImage.content.images[0].kind === 'image'
  && privateImage.content.images[0].sub_type === 1
  && privateImage.content.images[0].summary === '[动画表情]'
  && privateImage.content.images[0].url === 'https://example.invalid/a.png'
  && privateImage.content.images[0].file === 'a.png',
  JSON.stringify(privateImage?.content?.images))
check('private image unknown fields are dropped',
  privateImage !== null && !('injected' in privateImage.content.images[0])
  && !('subType' in privateImage.content.images[0]))
check('private image keeps empty text', privateImage !== null && privateImage.content.text === '')

const privateMface = normalizeInbound({
  ...privateMsg,
  messageId: 'msg-100-mface',
  text: '',
  images: [{ kind: 'mface', url: 'https://example.invalid/m.gif', file: '', summary: '[表情]', emojiId: '123' }],
}, { botId: 99999 })
check('private mface-only inbound accepted',
  privateMface.ok && privateMface.value.content.images.length === 1
  && privateMface.value.content.images[0].kind === 'mface'
  && privateMface.value.content.images[0].sub_type === 0
  && privateMface.value.content.images[0].url === 'https://example.invalid/m.gif',
  JSON.stringify(privateMface))

const privateImageText = normalizeInbound({
  ...privateMsg,
  messageId: 'msg-100-image-text',
  text: '看看这个',
  images: [{ kind: 'image', subType: 0, summary: '', url: 'https://example.invalid/b.jpg', file: 'b.jpg' }],
}, { botId: 99999 })
check('private text + image accepted with both preserved',
  privateImageText.ok && privateImageText.value.content.text === '看看这个'
  && privateImageText.value.content.images.length === 1
  && privateImageText.value.content.images[0].sub_type === 0)

const groupImageOnly = normalizeInbound({ ...groupMsg, messageId: 'msg-200-image', text: '', images: [{ kind: 'image', subType: 1, url: 'https://example.invalid/g.png' }] })
check('group image-only inbound remains ATTACHMENTS_UNSUPPORTED',
  !groupImageOnly.ok && groupImageOnly.code === 'ATTACHMENTS_UNSUPPORTED' && groupImageOnly.field === 'message')

const privateFile = normalizeInbound({ ...privateMsg, messageId: 'msg-100-file', text: '', files: [{ name: 'report.pdf' }] })
check('private file inbound rejected as unsupported attachment',
  !privateFile.ok && privateFile.code === 'ATTACHMENTS_UNSUPPORTED' && privateFile.field === 'message')
const privateRecord = normalizeInbound({ ...privateMsg, messageId: 'msg-100-record', text: '', records: [{ file: 'voice.amr' }] })
check('private record inbound rejected as unsupported attachment',
  !privateRecord.ok && privateRecord.code === 'ATTACHMENTS_UNSUPPORTED' && privateRecord.field === 'message')
const privateForward = normalizeInbound({ ...privateMsg, messageId: 'msg-100-forward', text: '', forwards: [{ id: 'forward-1' }] })
check('private forward inbound rejected as unsupported attachment',
  !privateForward.ok && privateForward.code === 'ATTACHMENTS_UNSUPPORTED' && privateForward.field === 'message')

const fourImages = Array.from({ length: 4 }, (_item, index) => ({
  kind: 'image', subType: 0, summary: '', url: `https://example.invalid/${index}.png`, file: '',
}))
const fourRes = normalizeInbound({ ...privateMsg, messageId: 'msg-100-four', text: '', images: fourImages }, { botId: 99999 })
check('private up to 4 images accepted', fourRes.ok && fourRes.value.content.images.length === 4)
const fiveRes = normalizeInbound({
  ...privateMsg,
  messageId: 'msg-100-five',
  text: '',
  images: [...fourImages, { kind: 'image', subType: 0, summary: '', url: 'https://example.invalid/4.png', file: '' }],
}, { botId: 99999 })
check('private over 4 images rejected fail-closed',
  !fiveRes.ok && fiveRes.code === 'ATTACHMENTS_UNSUPPORTED' && fiveRes.field === 'message')
const badKind = normalizeInbound({
  ...privateMsg,
  messageId: 'msg-100-bad-kind',
  text: '',
  images: [{ kind: 'video', url: 'https://example.invalid/v.mp4' }],
}, { botId: 99999 })
check('private unknown image kind rejected fail-closed',
  !badKind.ok && badKind.code === 'ATTACHMENTS_UNSUPPORTED' && badKind.field === 'message')
const badEntry = normalizeInbound({
  ...privateMsg,
  messageId: 'msg-100-bad-entry',
  text: '',
  images: ['https://example.invalid/not-an-object.png'],
}, { botId: 99999 })
check('private non-object image entry rejected fail-closed',
  !badEntry.ok && badEntry.code === 'ATTACHMENTS_UNSUPPORTED' && badEntry.field === 'message')
const privateImageNoText = normalizeInbound({ ...privateMsg, messageId: 'msg-100-image-no-text', text: '', images: [] }, { botId: 99999 })
check('private empty images array still requires text',
  !privateImageNoText.ok && privateImageNoText.code === 'EMPTY_TEXT_UNSUPPORTED' && privateImageNoText.field === 'message')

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

// —— J-SL02（R3 SnowLuma）：数字 message_id 无损归一化（OneBot 数字 id 可为负） ——
const numPos = normalizeInbound({ ...privateMsg, messageId: 123456 }, { botId: 99999 })
check('numeric positive safe-integer id accepted',
  numPos.ok && numPos.value.source_event_id === '123456'
  && numPos.value.event_key === 'qq:v1:99999:private:10001:123456')
const numNeg = normalizeInbound({ ...privateMsg, messageId: -2115079469 }, { botId: 99999 })
check('numeric negative id accepted (SnowLuma shape)',
  numNeg.ok && numNeg.value.source_event_id === '-2115079469'
  && numNeg.value.event_key === 'qq:v1:99999:private:10001:-2115079469')

// 等价字符串/数值 → 同一规范 key（去重稳定）；trim 后同形。
const strNeg = normalizeInbound({ ...privateMsg, messageId: '-2115079469' }, { botId: 99999 })
check('string form of numeric id shares canonical key', strNeg.ok && strNeg.value.event_key === numNeg.value.event_key)
const strTrim = normalizeInbound({ ...privateMsg, messageId: '  -2115079469  ' }, { botId: 99999 })
check('whitespace-padded string id shares canonical key', strTrim.ok && strTrim.value.event_key === numNeg.value.event_key)
const otherNum = normalizeInbound({ ...privateMsg, messageId: -2115079470 }, { botId: 99999 })
check('different numeric ids do not collide', otherNum.ok && otherNum.value.event_key !== numNeg.value.event_key)

// 非法形状 fail-closed，保持 missing_source_event_id 拒绝语义。
const unsafe = normalizeInbound({ ...privateMsg, messageId: 9007199254740992 }, { botId: 99999 }) // 2^53
check('unsafe integer id rejected', !unsafe.ok && unsafe.reason === 'missing_source_event_id')
const nanId = normalizeInbound({ ...privateMsg, messageId: Number.NaN }, { botId: 99999 })
check('NaN id rejected', !nanId.ok && nanId.reason === 'missing_source_event_id')
const infId = normalizeInbound({ ...privateMsg, messageId: Number.POSITIVE_INFINITY }, { botId: 99999 })
check('Infinity id rejected', !infId.ok && infId.reason === 'missing_source_event_id')
const negInfId = normalizeInbound({ ...privateMsg, messageId: Number.NEGATIVE_INFINITY }, { botId: 99999 })
check('-Infinity id rejected', !negInfId.ok && negInfId.reason === 'missing_source_event_id')
const floatId = normalizeInbound({ ...privateMsg, messageId: 1.5 }, { botId: 99999 })
check('fractional id rejected', !floatId.ok && floatId.reason === 'missing_source_event_id')
const nullId = normalizeInbound({ ...privateMsg, messageId: null }, { botId: 99999 })
check('null id rejected', !nullId.ok && nullId.reason === 'missing_source_event_id')
const objId = normalizeInbound({ ...privateMsg, messageId: { id: 1 } }, { botId: 99999 })
check('object id rejected', !objId.ok && objId.reason === 'missing_source_event_id')
const boolId = normalizeInbound({ ...privateMsg, messageId: true }, { botId: 99999 })
check('boolean id rejected', !boolId.ok && boolId.reason === 'missing_source_event_id')
const zeroId = normalizeInbound({ ...privateMsg, messageId: 0 }, { botId: 99999 })
check('zero numeric id accepted (safe integer, not QQ-number-validated)', zeroId.ok && zeroId.value.source_event_id === '0')

// group 通道数字 id + reply_to 数值正负/非法输入。
const groupNum = normalizeInbound({ ...groupMsg, messageId: -999 }, { botId: 99999 })
check('group numeric negative id accepted', groupNum.ok && groupNum.value.event_key === 'qq:v1:99999:group:55501:-999')
const replyPos = normalizeInbound({ ...groupMsg, reply: { messageId: 199 } }, { botId: 99999 })
check('reply numeric positive id canonicalized', replyPos.ok && replyPos.value.signals.reply_to === '199')
const replyNeg = normalizeInbound({ ...groupMsg, reply: { messageId: -1479118554 } }, { botId: 99999 })
check('reply numeric negative id canonicalized', replyNeg.ok && replyNeg.value.signals.reply_to === '-1479118554')
const replyEq = normalizeInbound({ ...groupMsg, reply: { messageId: '-1479118554' } }, { botId: 99999 })
check('reply string/numeric forms share canonical value', replyEq.ok && replyEq.value.signals.reply_to === replyNeg.value.signals.reply_to)
const replyBadObj = normalizeInbound({ ...groupMsg, reply: { messageId: { x: 1 } } }, { botId: 99999 })
check('reply malformed id degrades to null, message still routed', replyBadObj.ok && replyBadObj.value.signals.reply_to === null)
const replyBadType = normalizeInbound({ ...groupMsg, reply: { messageId: Number.NaN } }, { botId: 99999 })
check('reply NaN id degrades to null, message still routed', replyBadType.ok && replyBadType.value.signals.reply_to === null)
const replyEmpty = normalizeInbound({ ...groupMsg, reply: { messageId: '' } }, { botId: 99999 })
check('reply empty id degrades to null, message still routed', replyEmpty.ok && replyEmpty.value.signals.reply_to === null)
const replyJunk = normalizeInbound({ ...groupMsg, reply: 'not-an-object' }, { botId: 99999 })
check('junk reply object degrades to null, message still routed', replyJunk.ok && replyJunk.value.signals.reply_to === null)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
