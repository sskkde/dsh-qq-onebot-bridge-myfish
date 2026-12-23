/**
 * T03（Issue #24）：`/qqai/*` Owner 鉴权加固 + `ctx.qqBridge` 面板聚合端口。
 *
 * 证据层：MOCK。
 * 证明：
 *   1. 9 条 `/qqai/*` 路由全部先过 `admitOwner`：
 *      - 没有 connection 服务 → 503（fail-closed，不是"没鉴权就放行"）；
 *      - `admit()` 返回 401 → 401；非 owner Peer → 403；
 *      - 合法 owner → 200（且跨站/非 HTTPS 反代形状被 sameSiteGuard 严格拒绝）。
 *   2. `ctx.qqBridge` 的面板聚合端口：
 *      - `panelSnapshot()` 只返回白名单键的生效值，绝不包含 accessToken / routerAuthToken /
 *        hostCapability / NapCat WebUI token；
 *      - `applyPanelPatch()` 复用同一份白名单校验与原子写回，只放行高频安全键，密钥类键拒写；
 *      - `napcatStatus()` / `napcatQr()` / `napcatRelogin()` 可读/可触发且不泄露本机路径。
 *
 * 真实 QQ 身份 / 真实 NapCat / 真实 HTTPS 反代 NOT_RUN（由 CI 的纯单测覆盖契约）。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'
import { Config, configDefaults, numberMetaOf } from '../lib/index.js'
import { PANEL_CONTROL_KEYS, PANEL_KEYS } from '../lib/panel.js'
import { admitOwner, getPanelControl, mountQqAiPanel, sameSiteGuard } from '../lib/settings-routes.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed += 1; console.log('PASS', name, extra) }
  else { failed += 1; console.log('FAIL', name, extra) }
}
const brief = (value) => {
  try { return JSON.stringify(value ?? null).slice(0, 220) } catch { return String(value) }
}

const OWNER_PEER = Object.freeze({ id: 'peer-owner', principal: Object.freeze({ kind: 'owner' }) })
const API_PEER = Object.freeze({ id: 'peer-api', principal: Object.freeze({ kind: 'api' }) })
const ownerAdmission = Object.freeze({ peer: OWNER_PEER })

function makeResponse() {
  const out = { status: 0, headers: null, body: '' }
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers },
    end(body) { out.body = body ?? '' },
  }
}

function fakeRequest(method, body, headers = {}, url = '/') {
  return {
    method,
    url,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) },
  }
}

function makeHost(admission) {
  const routes = []
  const host = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => { const at = routes.indexOf(route); if (at >= 0) routes.splice(at, 1) }
      },
    },
  }
  if (admission !== 'missing-get') {
    host.get = (name) => (name === 'connection'
      ? (admission === undefined ? undefined : { admit: () => admission })
      : undefined)
  }
  return { host, routes }
}

function makePluginRoot(root) {
  mkdirSync(root, { recursive: true })
  const launcher = join(root, 'bootmain', 'launcher.bat')
  mkdirSync(join(root, 'bootmain'), { recursive: true })
  writeFileSync(launcher, '', 'utf8')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-qq-onebot-bridge', version: '0.0.0' }), 'utf8')
  writeFileSync(join(root, 'qq-control.json'), JSON.stringify({
    ports: { control: 18799, napcat: 16099 },
    cwd: root,
    napcatBat: launcher,
  }), 'utf8')
  return root
}

const tempDirs = []
function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'qq-panel-auth-'))
  tempDirs.push(dir)
  const profileDir = join(dir, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  const patchFile = join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchFile, [
    '# T03 测试夹具（不含任何真实账号/路径）',
    '- id: dsh-qq-onebot-bridge',
    '  name: dsh-qq-onebot-bridge',
    '  config:',
    '    ttsEnabled: false',
    '',
  ].join('\n'), 'utf8')
  const pluginRoot = makePluginRoot(join(dir, 'plugin-root'))
  return { dir, patchFile, pluginRoot }
}

function mountPanel(admission, workspace, overrides = {}) {
  const { host, routes } = makeHost(admission)
  const dispose = mountQqAiPanel(host, {
    profile: 'web',
    config: { ttsEnabled: true, cwd: workspace.dir, botQq: 10001 },
    defaults: configDefaults(),
    numberMeta: numberMetaOf(),
    readFile: readFileSync,
    writeFile: writeFileSync,
    copy: copyFileSync,
    exists: existsSync,
    ensureDir: (target) => mkdirSync(target, { recursive: true }),
    env: { DSH_HOME: workspace.dir },
    linkSources: { root: workspace.pluginRoot },
    probe: async () => false,
    exec: (command, args, options, callback) => callback(new Error('tasklist unavailable in unit test'), '', ''),
    ...overrides,
  })
  return { host, routes, dispose }
}

const routeOf = (routes, path) => routes.find((route) => route.path === path)
const ROUTES = [
  ['/qqai/napcat/qr', 'GET', undefined],
  ['/qqai/panel', 'GET', undefined],
  ['/qqai/account', 'GET', undefined],
  ['/qqai/console', 'GET', undefined],
  ['/qqai/accounts', 'GET', undefined],
  ['/qqai/napcat/start', 'POST', {}],
  ['/qqai/napcat/relogin', 'POST', {}],
  ['/qqai/panel/set', 'POST', { key: 'ttsEnabled', value: true }],
  ['/qqai/panel/set-batch', 'POST', { entries: [{ key: 'ttsEnabled', value: true }] }],
]

// ── 1. admitOwner 纯函数：503 / 401 / 403 / owner ────────────────────────────
check('admitOwner：没有 connection 服务 → 503（fail-closed）',
  admitOwner({ get: () => undefined }, { headers: {} })?.status === 503)
check('admitOwner：admit 返回 401 → 401',
  admitOwner({ get: () => ({ admit: () => ({ rejection: 401 }) }) }, { headers: {} })?.status === 401)
check('admitOwner：admit 返回 403 → 403',
  admitOwner({ get: () => ({ admit: () => ({ rejection: 403 }) }) }, { headers: {} })?.status === 403)
check('admitOwner：非 owner Peer → 403',
  admitOwner({ get: () => ({ admit: () => ({ peer: API_PEER }) }) }, { headers: {} })?.status === 403)
check('admitOwner：owner Peer → ok',
  admitOwner({ get: () => ({ admit: () => ({ peer: OWNER_PEER }) }) }, { headers: {} })?.ok === true)
check('admitOwner：admit 抛错 → 503（不把异常变成放行）',
  admitOwner({ get: () => ({ admit: () => { throw new Error('boom') } }) }, { headers: {} })?.status === 503)

// ── 2. 9 条路由统一门禁：无 connection / 未登录 / 非 owner ────────────────────
{
  const workspace = makeWorkspace()
  const { routes, dispose } = mountPanel(undefined, workspace)
  check('9 条 /qqai/* 路由全部注册', routes.length === 9, routes.map((route) => route.path).join(','))
  const results = []
  for (const [path, method, body] of ROUTES) {
    const response = makeResponse()
    await routeOf(routes, path).handler(fakeRequest(method, body, method === 'POST' ? { 'content-type': 'application/json' } : {}), response)
    results.push([path, response.out.status])
  }
  check('无 connection 服务时 9 条路由全部 503（没有任何一条放行）',
    results.every(([, status]) => status === 503), JSON.stringify(results))
  dispose()
}
{
  const workspace = makeWorkspace()
  const { routes, dispose } = mountPanel({ rejection: 401 }, workspace)
  const results = []
  for (const [path, method, body] of ROUTES) {
    const response = makeResponse()
    await routeOf(routes, path).handler(fakeRequest(method, body, method === 'POST' ? { 'content-type': 'application/json' } : {}), response)
    results.push([path, response.out.status])
  }
  check('未登录（admit 401）时 9 条路由全部 401',
    results.every(([, status]) => status === 401), JSON.stringify(results))
  dispose()
}
{
  const workspace = makeWorkspace()
  const { routes, dispose } = mountPanel({ peer: API_PEER }, workspace)
  const results = []
  for (const [path, method, body] of ROUTES) {
    const response = makeResponse()
    await routeOf(routes, path).handler(fakeRequest(method, body, method === 'POST' ? { 'content-type': 'application/json' } : {}), response)
    results.push([path, response.out.status])
  }
  check('非 owner Peer 时 9 条路由全部 403',
    results.every(([, status]) => status === 403), JSON.stringify(results))
  dispose()
}

// ── 3. 合法 owner + HTTPS 反代 / dsh-*:// 放行；跨站严格拒绝 ─────────────────
{
  const workspace = makeWorkspace()
  const { routes, dispose } = mountPanel(ownerAdmission, workspace)
  const panel = routeOf(routes, '/qqai/panel')

  const plain = makeResponse()
  await panel.handler(fakeRequest('GET'), plain)
  const plainBody = plain.out.body
  check('合法 owner：GET /qqai/panel 200 且返回分组快照',
    plain.out.status === 200 && JSON.parse(plainBody).ok === true && Array.isArray(JSON.parse(plainBody).groups),
    brief({ status: plain.out.status }))

  const proxy = makeResponse()
  await panel.handler(fakeRequest('GET', undefined, { host: 'qq.example.com', origin: 'https://qq.example.com' }), proxy)
  check('HTTPS 反向代理形状（Host/Origin 一致）放行',
    proxy.out.status === 200, String(proxy.out.status))

  const proxyPort = makeResponse()
  await panel.handler(fakeRequest('GET', undefined, { host: 'qq.example.com:443', origin: 'https://qq.example.com' }), proxyPort)
  check('HTTPS 反代（Host 带 :443、Origin 默认端口）也放行',
    proxyPort.out.status === 200, String(proxyPort.out.status))

  const desktop = makeResponse()
  await panel.handler(fakeRequest('GET', undefined, { origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site' }), desktop)
  check('桌面端 dsh-*:// 来源（即使协议不同被判 cross-site）放行',
    desktop.out.status === 200, String(desktop.out.status))

  const cross = makeResponse()
  await panel.handler(fakeRequest('GET', undefined, { host: 'qq.example.com', origin: 'https://evil.example' }), cross)
  check('真实跨站形状（Origin 与 Host 不一致）403',
    cross.out.status === 403, String(cross.out.status))

  const crossSite = makeResponse()
  await panel.handler(fakeRequest('GET', undefined, { 'sec-fetch-site': 'cross-site' }), crossSite)
  check('sec-fetch-site: cross-site 严格 403',
    crossSite.out.status === 403, String(crossSite.out.status))

  check('sameSiteGuard：HTTPS 反代 Host/Origin 一致通过',
    sameSiteGuard({ headers: { host: 'qq.example.com', origin: 'https://qq.example.com' } }, { requireJson: false }).ok === true)
  check('sameSiteGuard：dsh-*:// 通过',
    sameSiteGuard({ headers: { origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site' } }, { requireJson: false }).ok === true)
  check('sameSiteGuard：evil.example 跨站拒绝',
    sameSiteGuard({ headers: { host: 'qq.example.com', origin: 'https://evil.example' } }, { requireJson: false }).ok === false)
  dispose()
}

// ── 4. 写入路由：owner 合法写回（只写白名单键） ─────────────────────────────
{
  const workspace = makeWorkspace()
  const { routes, dispose } = mountPanel(ownerAdmission, workspace)
  const setRoute = routeOf(routes, '/qqai/panel/set')
  const response = makeResponse()
  await setRoute.handler(fakeRequest('POST', { key: 'ttsEnabled', value: true }, { 'content-type': 'application/json' }), response)
  const body = JSON.parse(response.out.body)
  check('合法 owner：POST /qqai/panel/set 写回成功',
    response.out.status === 200 && body.ok === true && body.key === 'ttsEnabled' && body.value === true,
    brief({ status: response.out.status, ok: body.ok }))
  check('写回后 cordis.patch.yml 真的更新了（原子写 + .bak 备份）',
    readFileSync(workspace.patchFile, 'utf8').includes('ttsEnabled: true')
    && existsSync(`${workspace.patchFile}.bak-qqai`))
  const rejected = makeResponse()
  await setRoute.handler(fakeRequest('POST', { key: 'accessToken', value: 'x' }, { 'content-type': 'application/json' }), rejected)
  check('HTTP 写入路由同样拒绝非面板白名单键（accessToken）',
    rejected.out.status === 400, String(rejected.out.status))
  dispose()
}

// ── 5. ctx.qqBridge 面板聚合端口 ─────────────────────────────────────────────
{
  const workspace = makeWorkspace()
  const { host, dispose } = mountPanel(ownerAdmission, workspace)
  const logger = { info() {}, warn() {}, error() {} }
  const bridge = new QQBridge(
    { logger },
    {
      cwd: workspace.dir,
      botQq: 10001,
      allowUsers: [10001],
      allowGroups: [20001],
      ttsEnabled: false,
      accessToken: 'access-secret-placeholder',
      routerAuthToken: 'router-secret-placeholder',
      hostCapability: 'hostcap-secret-placeholder',
    },
    { currentSocket: () => null, sendSegments: async () => ({}) },
    logger,
  )
  const control = getPanelControl(host)
  bridge.attachPanelControl(control)
  const api = bridge.createHostApi()

  check('ctx.qqBridge（host API）暴露五个面板聚合方法',
    ['panelSnapshot', 'applyPanelPatch', 'napcatStatus', 'napcatQr', 'napcatRelogin'].every((name) => typeof api[name] === 'function'))
  check('通用 extension API 不包含面板聚合方法（host-only）',
    ['panelSnapshot', 'applyPanelPatch', 'napcatStatus', 'napcatQr', 'napcatRelogin']
      .every((name) => !(name in bridge.createExtensionApi())))

  const snap = await api.panelSnapshot()
  const snapText = JSON.stringify(snap)
  check('panelSnapshot：连接/账号/NapCat/访问控制/高频开关都在',
    snap?.ok === true && snap.connection && typeof snap.connection.connected === 'boolean'
    && snap.account?.botQq === 10001 && snap.napcat && typeof snap.napcat.running === 'boolean'
    && Array.isArray(snap.access?.allowUsers) && snap.switches && typeof snap.switches.ttsEnabled === 'boolean',
    brief({ ok: snap?.ok, account: snap?.account, napcat: snap?.napcat }))
  check('panelSnapshot：严格脱敏（不含 accessToken/routerAuthToken/hostCapability/NapCat token）',
    !snapText.includes('access-secret-placeholder')
    && !snapText.includes('router-secret-placeholder')
    && !snapText.includes('hostcap-secret-placeholder')
    && !snapText.includes('napcat-webui-token-placeholder'),
    snapText.slice(0, 180))

  const secretWrite = await api.applyPanelPatch([{ key: 'accessToken', value: 'x' }])
  check('applyPanelPatch：拒写 accessToken（明确点名密钥类）',
    secretWrite?.ok === false && /密钥/.test(secretWrite.reason), brief(secretWrite))
  const routerWrite = await api.applyPanelPatch([{ key: 'routerAuthToken', value: 'x' }])
  check('applyPanelPatch：拒写 routerAuthToken',
    routerWrite?.ok === false && /密钥/.test(routerWrite.reason), brief(routerWrite))
  const capabilityWrite = await api.applyPanelPatch([{ key: 'hostCapability', value: 'x' }])
  check('applyPanelPatch：拒写 hostCapability',
    capabilityWrite?.ok === false && /密钥/.test(capabilityWrite.reason), brief(capabilityWrite))
  const offList = await api.applyPanelPatch([{ key: 'port', value: 9999 }])
  check('applyPanelPatch：白名单外的普通键也拒写（port）',
    offList?.ok === false && /白名单/.test(offList.reason), brief(offList))

  const allowed = await api.applyPanelPatch([{ key: 'ttsEnabled', value: true }])
  check('applyPanelPatch：高频安全键写入成功且复用原子写回',
    allowed?.ok === true && allowed.changed === true
    && readFileSync(workspace.patchFile, 'utf8').includes('ttsEnabled: true'), brief(allowed))

  const status = await api.napcatStatus()
  check('napcatStatus：返回 ok/running/port（测试端口探测为 false）',
    status?.ok === true && status.running === false && status.port === 16099, brief(status))
  const qr = await api.napcatQr()
  check('napcatQr：没有二维码文件时如实返回 ok:false（不编数据、不带本机路径）',
    qr?.ok === false && qr.dataUrl === '' && typeof qr.reason === 'string'
    && !String(qr.reason).includes(workspace.dir), brief(qr))
  const relogin = await api.napcatRelogin()
  check('napcatRelogin：没有检测到加载器时拒绝（不按进程名杀 QQ）',
    relogin?.ok === false && /没有检测到 NapCat 加载器/.test(relogin.reason), brief(relogin))
  dispose()
}

// ── 6. 端口未挂载时 fail-closed（不是抛错、不是放行）─────────────────────────
{
  const workspace = makeWorkspace()
  const logger = { info() {}, warn() {}, error() {} }
  const bridge = new QQBridge(
    { logger },
    { cwd: workspace.dir, botQq: 10001, allowUsers: [], allowGroups: [] },
    { currentSocket: () => null, sendSegments: async () => ({}) },
    logger,
  )
  const api = bridge.createHostApi()
  const snap = await api.panelSnapshot()
  const write = await api.applyPanelPatch([{ key: 'ttsEnabled', value: true }])
  check('未挂载面板端口：panelSnapshot 降级为配置侧只读快照（NapCat 标 available:false）',
    snap?.ok === true && snap.napcat?.available === false && snap.access && snap.switches,
    brief({ ok: snap?.ok, napcat: snap?.napcat }))
  check('未挂载面板端口：applyPanelPatch 返回 ok:false 而不是抛错或放行',
    write?.ok === false, brief(write))
}

// ── 7. 控制白名单是面板白名单的子集 + 密钥类键不在其中 ───────────────────────
check('PANEL_CONTROL_KEYS 全部落在 PANEL_KEYS 内（否则是假开关）',
  PANEL_CONTROL_KEYS.every((key) => PANEL_KEYS.includes(key)),
  PANEL_CONTROL_KEYS.filter((key) => !PANEL_KEYS.includes(key)).join(','))
check('控制白名单不包含任何密钥类键',
  ['accessToken', 'routerAuthToken', 'hostCapability'].every((key) => !PANEL_CONTROL_KEYS.includes(key)))
check('schema 里确有这些高频键（避免白名单写错名字）',
  Object.keys(Config({})).length > 0 && PANEL_CONTROL_KEYS.every((key) => key in (Config?.dict ?? {})),
  PANEL_CONTROL_KEYS.filter((key) => !(key in (Config?.dict ?? {}))).join(','))

for (const dir of tempDirs) {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不影响断言 */ }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
