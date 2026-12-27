// config.test.mjs —— 设置页存储与设置接口离线自检（不访问阿里云）
// 用法：node test/config.test.mjs        （使用临时 DSH_HOME，不碰真实配置）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-config-test-'))
process.env.DSH_HOME = tmp
delete process.env.ALIYUN_ACCESS_KEY_ID
delete process.env.ALIYUN_ACCESS_KEY_SECRET

const store = await import('../lib/store.js')
const { attachSettingsApi } = await import('../lib/settings-api.js')

const assert = (cond, msg) => { if (!cond) { console.error('FAIL: ' + msg); process.exitCode = 1 } else console.log('ok: ' + msg) }

store.saveUserConfig({ accessKeyId: 'LTAI5tTESTID1234', accessKeySecret: 'secret-xyz-9876', regionId: 'cn-shanghai', readonly: true, debug: true })
const raw = fs.readFileSync(store.configPath(), 'utf8')
assert(!raw.includes('secret-xyz-9876'), 'Secret is not stored in plaintext')
const cfg = store.loadConfig()
assert(cfg.secret && ['dpapi', 'base64'].includes(cfg.secret.enc), 'Secret is encrypted with dpapi/base64')
const eff = store.effectiveConfig({ ALIYUN_ACCESS_KEY_ID: 'ENV_ID', ALIYUN_ACCESS_KEY_SECRET: 'ENV_SK', ALIYUN_REGION_ID: 'cn-hangzhou' })
assert(eff.source === 'file' && eff.accessKeyId === 'LTAI5tTESTID1234' && eff.accessKeySecret === 'secret-xyz-9876', 'config.json takes precedence over env')
assert(eff.regionId === 'cn-shanghai' && eff.readonly === true && eff.debug === true, 'region/readonly/debug read from config')
const st = store.statusForUi({})
assert(st.configured && st.accessKeyIdMasked === 'LTAI****1234' && !JSON.stringify(st).includes('secret-xyz'), 'UI status masks AccessKey and omits Secret')

store.appendLog({ kind: 'test.entry', tool: 'debug_status' })
assert(store.readLogTail(10).includes('test.entry'), 'debug log append/read works')

let handler = null
const ctx = {
  inject(_deps, cb) { cb({ webServer: { register(route) { handler = route.handler; return () => {} } } }) },
  effect(fn) { fn() },
  logger: { warn() {} },
}
attachSettingsApi(ctx)
assert(typeof handler === 'function', 'settings api registers route handler')

const server = http.createServer((req, res) => handler(req, res))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
async function api(action, payload = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/aliyun-ram-connector/api`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
  })
  return res.json()
}
const r1 = await api('status')
assert(r1.ok && r1.status.configured && r1.status.source === 'file' && r1.secretConfigured === true, 'POST status returns configured status')
const r2 = await api('savePrefs', { readonly: false, debug: false, regionId: 'cn-beijing' })
assert(r2.ok && r2.status.readonly === false && r2.status.debug === false && r2.status.regionId === 'cn-beijing', 'POST savePrefs updates switches without touching credentials')
const r3 = await api('getLog', { lines: 50 })
assert(r3.ok && r3.log.includes('test.entry'), 'POST getLog returns log tail')
const r4 = await api('clearLog')
assert(r4.ok && store.readLogTail(5) === '', 'POST clearLog empties log')
const r5 = await api('clearCredentials')
assert(r5.ok && r5.status.fileConfigured === false && r5.status.configured === false, 'POST clearCredentials clears file credentials')
const bad = await fetch(`http://127.0.0.1:${port}/aliyun-ram-connector/api?action=status`, { headers: { 'sec-fetch-site': 'cross-site' } })
assert(bad.status === 403, 'cross-site request is rejected with 403')

server.close()
fs.rmSync(tmp, { recursive: true, force: true })
console.log(process.exitCode ? 'CONFIG TEST FAILED' : 'CONFIG TEST OK')
