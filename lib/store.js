// 本机配置与调试日志：%DSH_HOME%\aliyun-ram-connector\
// - config.json  界面「设置 → 阿里云连接器」手动保存的配置（Secret 用 Windows DPAPI 加密，失败退化为 base64）
// - debug.log    调试模式下的 JSONL 请求/响应日志（已脱敏）
// - runtime.json 连接器进程心跳与最近一次工具调用，供设置页显示「运行中 / 调试信息」
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const VERSION = '1.1.0'

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function dataDir() {
  return path.join(dshHome(), 'aliyun-ram-connector')
}

export function configPath() {
  return path.join(dataDir(), 'config.json')
}

export function logPath() {
  return path.join(dataDir(), 'debug.log')
}

export function runtimePath() {
  return path.join(dataDir(), 'runtime.json')
}

const DEFAULT_CONFIG = {
  version: 1,
  accessKeyId: '',
  secret: null, // { enc: 'dpapi' | 'base64', data }
  regionId: 'cn-beijing',
  readonly: false,
  debug: false,
  configuredAt: null,
  updatedAt: null,
}

function ensureDir() {
  fs.mkdirSync(dataDir(), { recursive: true })
}

export function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8')
    const cfg = JSON.parse(raw)
    return { ...DEFAULT_CONFIG, ...cfg }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export function saveConfig(cfg) {
  ensureDir()
  const out = { ...DEFAULT_CONFIG, ...cfg, updatedAt: new Date().toISOString() }
  const tmp = configPath() + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
  fs.renameSync(tmp, configPath())
  return out
}

function psRun(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  }).trim()
}

/** DPAPI 加密（当前 Windows 用户）。失败时退回 base64。 */
export function encryptSecret(plain) {
  const b64 = Buffer.from(String(plain), 'utf8').toString('base64')
  if (process.platform === 'win32') {
    try {
      const out = psRun(
        "$ErrorActionPreference='Stop';" +
          "$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "'));" +
          '$sec=ConvertTo-SecureString -String $s -AsPlainText -Force;' +
          'ConvertFrom-SecureString $sec',
      )
      if (out) return { enc: 'dpapi', data: out }
    } catch {
      /* fallthrough */
    }
  }
  return { enc: 'base64', data: b64 }
}

export function decryptSecret(secret) {
  if (!secret || typeof secret !== 'object') return ''
  if (secret.enc === 'dpapi') {
    try {
      return psRun(
        "$ErrorActionPreference='Stop';" +
          "$sec=ConvertTo-SecureString '" + String(secret.data).replace(/'/g, '') + "';" +
          '$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec);' +
          '[Runtime.InteropServices.Marshal]::PtrToStringUni($b)',
      )
    } catch {
      return ''
    }
  }
  if (secret.enc === 'base64') return Buffer.from(String(secret.data), 'base64').toString('utf8')
  return ''
}

export function maskId(id) {
  const s = String(id || '')
  if (!s) return ''
  if (s.length <= 8) return s.slice(0, 2) + '****'
  return s.slice(0, 4) + '****' + s.slice(-4)
}

export const REGIONS = [
  ['cn-beijing', '华北2（北京）'],
  ['cn-hangzhou', '华东1（杭州）'],
  ['cn-shanghai', '华东2（上海）'],
  ['cn-shenzhen', '华南1（深圳）'],
  ['cn-chengdu', '西南1（成都）'],
  ['cn-hongkong', '中国香港'],
]

/** 合并「界面配置 > 环境变量」得到最终生效配置。 */
export function effectiveConfig(env = process.env) {
  const cfg = loadConfig()
  const fileSecret = cfg.accessKeyId ? decryptSecret(cfg.secret) : ''
  const fileHasCreds = Boolean(cfg.accessKeyId && fileSecret)
  const envId = String(env.ALIYUN_ACCESS_KEY_ID || '').trim()
  const envSecret = String(env.ALIYUN_ACCESS_KEY_SECRET || '').trim()
  const envHasCreds = Boolean(envId && envSecret)

  let accessKeyId = ''
  let accessKeySecret = ''
  let source = 'none'
  if (fileHasCreds) {
    accessKeyId = String(cfg.accessKeyId).trim()
    accessKeySecret = fileSecret
    source = 'file'
  } else if (envHasCreds) {
    accessKeyId = envId
    accessKeySecret = envSecret
    source = 'env'
  }

  const regionId = String(cfg.regionId || env.ALIYUN_REGION_ID || 'cn-beijing').trim() || 'cn-beijing'
  const readonly = typeof cfg.readonly === 'boolean' ? cfg.readonly : env.ALIYUN_CONNECTOR_READONLY === '1'
  const debug = typeof cfg.debug === 'boolean' ? cfg.debug : env.ALIYUN_CONNECTOR_DEBUG === '1'

  return { accessKeyId, accessKeySecret, regionId, readonly, debug, source, fileHasCreds, envHasCreds, configuredAt: cfg.configuredAt || null }
}

export function statusForUi(env = process.env) {
  const cfg = loadConfig()
  const eff = effectiveConfig(env)
  const rt = readRuntime()
  return {
    version: VERSION,
    configured: Boolean(eff.accessKeyId && eff.accessKeySecret),
    source: eff.source,
    sourceLabel: eff.source === 'file' ? '设置页配置（config.json）' : eff.source === 'env' ? '环境变量 / 凭据注入' : '未配置',
    accessKeyIdMasked: maskId(eff.accessKeyId),
    regionId: eff.regionId,
    readonly: eff.readonly,
    debug: eff.debug,
    configuredAt: eff.configuredAt,
    fileConfigured: Boolean(cfg.accessKeyId),
    envConfigured: eff.envHasCreds,
    configPath: configPath(),
    logPath: logPath(),
    dataDir: dataDir(),
    running: Boolean(rt && rt.pid && isAlive(rt.pid)),
    runtime: rt,
  }
}

export function saveUserConfig(input = {}) {
  const cfg = loadConfig()
  const next = { ...cfg }
  const id = input.accessKeyId === undefined ? cfg.accessKeyId : String(input.accessKeyId || '').trim()
  const secretInput = input.accessKeySecret === undefined ? '' : String(input.accessKeySecret || '').trim()
  if (id && id !== cfg.accessKeyId) {
    if (!secretInput) throw new Error('修改 AccessKey ID 时必须同时填写 AccessKey Secret')
    next.accessKeyId = id
    next.secret = encryptSecret(secretInput)
    next.configuredAt = new Date().toISOString()
  } else if (id && secretInput) {
    next.accessKeyId = id
    next.secret = encryptSecret(secretInput)
    next.configuredAt = new Date().toISOString()
  } else if (!id && input.clearCredentials) {
    next.accessKeyId = ''
    next.secret = null
    next.configuredAt = null
  } else if (id && !cfg.secret) {
    if (!secretInput) throw new Error('请填写 AccessKey Secret')
    next.accessKeyId = id
    next.secret = encryptSecret(secretInput)
    next.configuredAt = new Date().toISOString()
  }
  if (typeof input.regionId === 'string' && input.regionId.trim()) next.regionId = input.regionId.trim()
  if (typeof input.readonly === 'boolean') next.readonly = input.readonly
  if (typeof input.debug === 'boolean') next.debug = input.debug
  return saveConfig(next)
}

export function clearUserCredentials() {
  const cfg = loadConfig()
  cfg.accessKeyId = ''
  cfg.secret = null
  cfg.configuredAt = null
  return saveConfig(cfg)
}

// ---------------------------------------------------------------------------
// 调试日志 & 运行时心跳
// ---------------------------------------------------------------------------

const MAX_LOG_BYTES = 2 * 1024 * 1024

export function appendLog(entry) {
  try {
    ensureDir()
    const p = logPath()
    try {
      if (fs.statSync(p).size > MAX_LOG_BYTES) fs.renameSync(p, p + '.1')
    } catch { /* no existing log */ }
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
    fs.appendFileSync(p, line, 'utf8')
  } catch { /* 日志失败不影响主流程 */ }
}

export function readLogTail(maxLines = 200) {
  try {
    const raw = fs.readFileSync(logPath(), 'utf8')
    const lines = raw.split(/\r?\n/).filter(Boolean)
    return lines.slice(-maxLines).join('\n')
  } catch {
    return ''
  }
}

export function clearLog() {
  try {
    ensureDir()
    fs.writeFileSync(logPath(), '', 'utf8')
    return true
  } catch {
    return false
  }
}

export function writeRuntime(info) {
  try {
    ensureDir()
    const tmp = runtimePath() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(info, null, 2), 'utf8')
    fs.renameSync(tmp, runtimePath())
  } catch { /* ignore */ }
}

export function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(runtimePath(), 'utf8'))
  } catch {
    return null
  }
}

export function isAlive(pid) {
  try {
    process.kill(Number(pid), 0)
    return true
  } catch {
    return false
  }
}
