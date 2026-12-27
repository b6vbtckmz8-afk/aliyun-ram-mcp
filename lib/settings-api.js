// 设置页（设置 → 阿里云连接器）的宿主侧接口：/aliyun-ram-connector/api
// 仅本机回环可访问；供 client.js 读取状态、保存/清除 AccessKey、测试连接、开关调试日志、读取日志。
import { createHmac, randomUUID } from 'node:crypto'
import {
  REGIONS, VERSION, statusForUi, effectiveConfig, loadConfig, saveUserConfig,
  clearUserCredentials, readLogTail, clearLog, appendLog,
} from './store.js'

const API_PATH = '/aliyun-ram-connector/api'

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  try { return JSON.parse(raw) } catch { return {} }
}

function rejectRequest(req) {
  let authority
  try { authority = new URL('http://' + String(req.headers.host || '')) } catch { return true }
  const host = authority.hostname.toLowerCase()
  const loop = host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  if (!loop) return true
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin && origin !== 'null') {
    try {
      const ou = new URL(origin)
      if (ou.protocol === 'http:' || ou.protocol === 'https:') {
        if (ou.host.toLowerCase() !== authority.host.toLowerCase()) return true
      }
    } catch { return true }
  }
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return true
  return false
}

function pct(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

/** 用 STS GetCallerIdentity 验证 AccessKey 是否可用；返回 { ok, message, identity? }。 */
async function testCredentials(creds) {
  if (!creds.accessKeyId || !creds.accessKeySecret) {
    return { ok: false, message: '未配置 AccessKey ID / Secret' }
  }
  const common = {
    Format: 'JSON',
    Version: '2015-04-01',
    AccessKeyId: creds.accessKeyId,
    SignatureMethod: 'HMAC-SHA1',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    SignatureVersion: '1.0',
    SignatureNonce: randomUUID(),
    Action: 'GetCallerIdentity',
  }
  const canonical = Object.keys(common).sort().map((k) => pct(k) + '=' + pct(common[k])).join('&')
  const stringToSign = 'GET&' + pct('/') + '&' + pct(canonical)
  const sig = createHmac('sha1', creds.accessKeySecret + '&').update(stringToSign).digest('base64')
  const url = `https://sts.aliyuncs.com/?${canonical}&Signature=${pct(sig)}`
  let res
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20000) })
  } catch (e) {
    return { ok: false, message: '网络请求失败：' + (e?.message || e) }
  }
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch {
    return { ok: false, message: `返回非 JSON（HTTP ${res.status}）：${text.slice(0, 160)}` }
  }
  if (!res.ok || (data.Code && String(data.Code).trim() !== '' && String(data.Code).trim() !== '200')) {
    const code = data.Code || String(res.status)
    const hint = /InvalidAccessKeyId|SignatureDoesNotMatch/i.test(String(code))
      ? '（AccessKey ID/Secret 不正确）'
      : /Forbidden|NoPermission/i.test(String(code)) ? '（该 AccessKey 没有调用 STS 的权限）' : ''
    return { ok: false, message: `${code}: ${data.Message || '调用失败'}${hint}` }
  }
  return {
    ok: true,
    message: `连接成功：RAM ${data.Arn || data.UserId || '-'}（账号 ${data.AccountId || '-'}）`,
    identity: { accountId: data.AccountId, userId: data.UserId, arn: data.Arn, identityType: data.IdentityType },
  }
}

export function attachSettingsApi(ctx) {
  if (!ctx || typeof ctx.inject !== 'function') return
  ctx.inject(['webServer'], (c) => {
    const server = c.webServer
    const handler = async (req, res) => {
      if (rejectRequest(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
      const body = String(req.method || 'GET').toUpperCase() === 'POST' ? await readBody(req) : {}
      const action = String(body.action || new URL(req.url || '/', 'http://x').searchParams.get('action') || 'status')
      try {
        switch (action) {
          case 'status': {
            const eff = effectiveConfig()
            return sendJson(res, 200, {
              ok: true,
              version: VERSION,
              regions: REGIONS,
              status: statusForUi(),
              secretConfigured: Boolean(eff.accessKeySecret),
            })
          }
          case 'save': {
            const before = effectiveConfig()
            const regionId = REGIONS.some(([id]) => id === String(body.regionId)) ? String(body.regionId) : (body.regionId || 'cn-beijing')
            const saved = saveUserConfig({
              accessKeyId: typeof body.accessKeyId === 'string' ? body.accessKeyId : undefined,
              accessKeySecret: typeof body.accessKeySecret === 'string' ? body.accessKeySecret : undefined,
              regionId,
              readonly: typeof body.readonly === 'boolean' ? body.readonly : undefined,
              debug: typeof body.debug === 'boolean' ? body.debug : undefined,
            })
            const eff = effectiveConfig()
            let test = { ok: false, message: '未配置 AccessKey' }
            if (eff.accessKeyId && eff.accessKeySecret) test = await testCredentials(eff)
            appendLog({ kind: 'settings.save', keyChanged: before.accessKeyId !== eff.accessKeyId, source: eff.source, regionId: eff.regionId, readonly: eff.readonly, debug: eff.debug, testOk: test.ok })
            return sendJson(res, 200, { ok: true, saved: true, test, status: statusForUi(), secretConfigured: Boolean(eff.accessKeySecret), configuredAt: saved.configuredAt })
          }
          case 'savePrefs': {
            saveUserConfig({
              regionId: typeof body.regionId === 'string' ? body.regionId : undefined,
              readonly: typeof body.readonly === 'boolean' ? body.readonly : undefined,
              debug: typeof body.debug === 'boolean' ? body.debug : undefined,
            })
            return sendJson(res, 200, { ok: true, status: statusForUi() })
          }
          case 'testConnection': {
            const eff = effectiveConfig()
            const test = await testCredentials(eff)
            appendLog({ kind: 'settings.test', ok: test.ok, message: test.message })
            return sendJson(res, 200, { ok: true, test, status: statusForUi() })
          }
          case 'clearCredentials': {
            clearUserCredentials()
            appendLog({ kind: 'settings.clearCredentials' })
            return sendJson(res, 200, { ok: true, status: statusForUi() })
          }
          case 'getLog': {
            const lines = Math.min(Math.max(Number(body.lines) || 200, 20), 1000)
            return sendJson(res, 200, { ok: true, log: readLogTail(lines), debug: loadConfig().debug === true, path: statusForUi().logPath })
          }
          case 'clearLog': {
            clearLog()
            return sendJson(res, 200, { ok: true })
          }
          default:
            return sendJson(res, 400, { ok: false, error: 'unknown-action:' + action })
        }
      } catch (e) {
        ctx.logger?.warn?.('aliyun-ram-connector settings: %s', String(e?.message || e))
        return sendJson(res, 500, { ok: false, error: String(e?.message || e) })
      }
    }
    const registerRoute = () => {
      let ret
      try {
        ret = server.register({ kind: 'exact', path: API_PATH, handler: (req, res) => void handler(req, res) })
      } catch (e) {
        ctx.logger?.warn?.('aliyun-ram-connector settings route: %s', String(e?.message || e))
        return () => {}
      }
      return () => {
        try {
          if (typeof ret === 'function') ret()
          else if (ret && typeof ret.dispose === 'function') ret.dispose()
          else if (ret && typeof ret.then === 'function') {
            ret.then((d) => { try { if (typeof d === 'function') d(); else if (d && typeof d.dispose === 'function') d.dispose() } catch {} }, () => {})
          }
        } catch {}
      }
    }
    if (typeof ctx.effect === 'function') ctx.effect(registerRoute, 'aliyun-ram-connector: settings api route')
    else registerRoute()
  })
}
