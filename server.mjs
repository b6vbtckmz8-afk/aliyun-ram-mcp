#!/usr/bin/env node
// aliyun-ram-connector —— 阿里云 RAM 连接器（DSH 本地 stdio MCP 服务器）
//
// 设计：用 RAM 用户的 AccessKey 对阿里云 OpenAPI 做 RPC 签名调用。
// 「能不能做」完全由该 RAM 身份被授予的 RAM 策略决定 —— 工具本身不做二次鉴权，
// 阿里云返回的 Forbidden / NoPermission 就是答案，并在返回里给出提示。
//
// 配置来源（优先级）：设置页保存的 %DSH_HOME%\aliyun-ram-connector\config.json
//   > 环境变量（DSH 连接器行通过 ${credential:...} 注入）
//   ALIYUN_ACCESS_KEY_ID      RAM AccessKey ID
//   ALIYUN_ACCESS_KEY_SECRET  RAM AccessKey Secret
//   ALIYUN_REGION_ID          默认地域（默认 cn-beijing）
//   ALIYUN_CONNECTOR_READONLY 设为 1 时只读（写工具直接拒绝）
//   ALIYUN_CONNECTOR_DEBUG    设为 1 时把调试日志写入 %DSH_HOME%\aliyun-ram-connector\debug.log
//
// server.mjs 每次工具调用前按 config.json 的 mtime 自动重读配置，所以在设置页点保存后无需重启。

import { createHmac, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import fs from 'node:fs'
import {
  VERSION, configPath, effectiveConfig, appendLog, writeRuntime,
  readLogTail, runtimePath,
} from './lib/store.js'

const SERVER_NAME = 'aliyun-ram-connector'
const SERVER_VERSION = VERSION
const STARTED_AT = new Date().toISOString()

let AK = ''
let SK = ''
let DEFAULT_REGION = 'cn-beijing'
let READONLY = false
let DEBUG = false
let CONFIG_SOURCE = 'none'
let lastConfigMtime = -1
let lastConfigCheck = 0

function refreshConfig(force = false) {
  const now = Date.now()
  if (!force && now - lastConfigCheck < 1000) return
  lastConfigCheck = now
  let mtime = 0
  try { mtime = fs.statSync(configPath()).mtimeMs } catch { /* no config file */ }
  if (!force && mtime === lastConfigMtime && AK !== undefined) return
  lastConfigMtime = mtime
  const eff = effectiveConfig(process.env)
  AK = eff.accessKeyId
  SK = eff.accessKeySecret
  DEFAULT_REGION = eff.regionId
  READONLY = eff.readonly
  DEBUG = eff.debug
  CONFIG_SOURCE = eff.source
}

refreshConfig(true)

let runtimeInfo = {
  pid: process.pid,
  version: SERVER_VERSION,
  startedAt: STARTED_AT,
  tools: 0,
  configSource: CONFIG_SOURCE,
  regionId: DEFAULT_REGION,
  readonly: READONLY,
  debug: DEBUG,
  lastToolCall: null,
  heartbeatAt: STARTED_AT,
}

function writeHeartbeat(patch = {}) {
  runtimeInfo = { ...runtimeInfo, configSource: CONFIG_SOURCE, regionId: DEFAULT_REGION, readonly: READONLY, debug: DEBUG, heartbeatAt: new Date().toISOString(), ...patch }
  writeRuntime(runtimeInfo)
}

function debugEvent(kind, data) {
  if (!DEBUG) return
  appendLog({ kind, ...data })
}

// ---------------------------------------------------------------------------
// 阿里云 RPC 风格 OpenAPI 签名（HMAC-SHA1，SignatureVersion 1.0）
// ---------------------------------------------------------------------------

function pct(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function rpcUrl({ endpoint, version, action, params }) {
  const common = {
    Format: 'JSON',
    Version: version,
    AccessKeyId: AK,
    SignatureMethod: 'HMAC-SHA1',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    SignatureVersion: '1.0',
    SignatureNonce: randomUUID(),
    Action: action,
    ...params,
  }
  const canonical = Object.keys(common)
    .filter((k) => common[k] !== undefined && common[k] !== null && common[k] !== '')
    .sort()
    .map((k) => pct(k) + '=' + pct(common[k]))
    .join('&')
  const stringToSign = 'GET&' + pct('/') + '&' + pct(canonical)
  const signature = createHmac('sha1', SK + '&').update(stringToSign).digest('base64')
  return `https://${endpoint}/?${canonical}&Signature=${pct(signature)}`
}

class CloudError extends Error {
  constructor(error) {
    super(error.message || error.code || 'Aliyun API error')
    this.code = error.code || 'CloudError'
    this.requestId = error.requestId
    this.httpStatus = error.httpStatus
    this.permission = error.permission === true
  }
}

function isPermissionError(code, message) {
  return /Forbidden|NoPermission|Unauthorized|NotAuthorized|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch/i.test(
    String(code || '') + ' ' + String(message || ''),
  )
}

async function rpc(opts) {
  refreshConfig()
  const { endpoint, version, action, params = {} } = opts
  if (!AK || !SK) {
    debugEvent('rpc.not_configured', { endpoint, action })
    throw new CloudError({ code: 'NotConfigured', message: '未配置阿里云 AccessKey：请打开 DS Bot 设置 → 阿里云连接器 填写并保存，或在连接器行的 ${credential:...} 中注入' })
  }
  const url = rpcUrl({ endpoint, version, action, params })
  const started = Date.now()
  debugEvent('rpc.request', { endpoint, version, action, regionId: params.RegionId || DEFAULT_REGION, params: Object.keys(params) })
  let res
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30000) })
  } catch (e) {
    debugEvent('rpc.network_error', { action, ms: Date.now() - started, error: String(e?.message || e) })
    throw new CloudError({ code: 'NetworkError', message: '网络请求失败：' + (e?.message || e) })
  }
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    debugEvent('rpc.bad_response', { action, status: res.status, ms: Date.now() - started })
    throw new CloudError({ code: 'BadResponse', message: `返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`, httpStatus: res.status })
  }
  const code = data.Code === undefined || data.Code === null ? '' : String(data.Code).trim()
  const okCode = code === '' || code === '200' || code === '0' || /^success$/i.test(code)
  const failed = !res.ok || data.Success === false || !okCode
  if (failed) {
    debugEvent('rpc.error', { action, status: res.status, code: code || String(res.status), requestId: data.RequestId || '', ms: Date.now() - started, message: String(data.Message || '').slice(0, 200) })
    throw new CloudError({
      code: code || String(res.status),
      message: data.Message || data.RequestId || text.slice(0, 200),
      requestId: data.RequestId,
      httpStatus: res.status,
      permission: isPermissionError(code, data.Message),
    })
  }
  debugEvent('rpc.ok', { action, status: res.status, requestId: data.RequestId || '', ms: Date.now() - started })
  return data
}

const ecsEndpoint = (region) => `ecs.${region || DEFAULT_REGION}.aliyuncs.com`
const swasEndpoint = (region) => `swas.${region || DEFAULT_REGION}.aliyuncs.com`
const vpcEndpoint = (region) => `vpc.${region || DEFAULT_REGION}.aliyuncs.com`
const cmsEndpoint = (region) => `cms.${region || DEFAULT_REGION}.aliyuncs.com`

async function ecs(action, params = {}, region) {
  return rpc({ endpoint: ecsEndpoint(region), version: '2014-05-26', action, params })
}
async function swas(action, params = {}, region) {
  return rpc({ endpoint: swasEndpoint(region), version: '2020-06-01', action, params })
}
async function alidns(action, params = {}) {
  return rpc({ endpoint: 'alidns.aliyuncs.com', version: '2015-01-09', action, params })
}
async function sts(action, params = {}) {
  return rpc({ endpoint: 'sts.aliyuncs.com', version: '2015-04-01', action, params })
}
async function ram(action, params = {}) {
  return rpc({ endpoint: 'ram.aliyuncs.com', version: '2015-05-01', action, params })
}
async function bss(action, params = {}) {
  return rpc({ endpoint: 'business.aliyuncs.com', version: '2017-12-14', action, params })
}
async function rds(action, params = {}, region) {
  return rpc({ endpoint: `rds.${region || DEFAULT_REGION}.aliyuncs.com`, version: '2014-08-15', action, params })
}

// OSS 用一套不同的签名（V1 header 签名）
async function ossListBuckets() {
  refreshConfig()
  if (!AK || !SK) throw new CloudError({ code: 'NotConfigured', message: '未配置阿里云 AccessKey：请打开 DS Bot 设置 → 阿里云连接器 填写并保存' })
  const started = Date.now()
  debugEvent('oss.request', { action: 'ListBuckets' })
  const date = new Date().toUTCString()
  const stringToSign = `GET\n\n\n${date}\n/`
  const signature = createHmac('sha1', SK).update(stringToSign).digest('base64')
  const res = await fetch('https://oss-cn-beijing.aliyuncs.com/?max-keys=100', {
    headers: { Date: date, Authorization: `OSS ${AK}:${signature}` },
    signal: AbortSignal.timeout(30000),
  })
  const xml = await res.text()
  if (!res.ok) {
    debugEvent('oss.error', { status: res.status, ms: Date.now() - started })
    throw new CloudError({ code: 'OSS' + res.status, message: xml.slice(0, 300), httpStatus: res.status })
  }
  debugEvent('oss.ok', { status: res.status, ms: Date.now() - started })
  const buckets = [...xml.matchAll(/<Bucket>([\s\S]*?)<\/Bucket>/g)].map((m) => {
    const block = m[1]
    const pick = (t) => (block.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)) || [])[1] || ''
    return { name: pick('Name'), location: pick('Location'), creationDate: pick('CreationDate') }
  })
  return { ok: true, count: buckets.length, buckets }
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

function asText(obj) {
  return typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)
}

function shortSwas(i) {
  return {
    instanceId: i.InstanceId,
    name: i.InstanceName,
    status: i.Status,
    publicIp: i.PublicIpAddress || '',
    innerIp: i.InnerIpAddress || '',
    spec: i.ResourceSpec ? `${i.ResourceSpec.Cpu}C ${i.ResourceSpec.Memory}G / ${i.ResourceSpec.DiskSize}G / ${i.ResourceSpec.Bandwidth}Mbps` : '',
    image: i.Image ? `${i.Image.ImageName} ${i.Image.ImageVersion}` : '',
    regionId: i.RegionId,
    chargeType: i.ChargeType,
    creationTime: i.CreationTime,
    expiredTime: i.ExpiredTime,
  }
}

function shortEcs(i) {
  return {
    instanceId: i.InstanceId,
    name: i.InstanceName,
    status: i.Status,
    instanceType: i.InstanceType,
    cpu: i.Cpu,
    memory: i.Memory,
    osName: i.OSName,
    publicIps: (i.PublicIpAddress?.IpAddress || []).join(', '),
    innerIps: (i.InnerIpAddress?.IpAddress || []).join(', '),
    regionId: i.RegionId,
    creationTime: i.CreationTime,
    expiredTime: i.ExpiredTime,
  }
}

function needConfirm(args, what) {
  if (args?.confirm === true) return
  throw new CloudError({
    code: 'ConfirmationRequired',
    message: `这是一个写操作（${what}）。确认要执行请带上 confirm: true 重试。`,
  })
}

function assertWritable() {
  refreshConfig()
  if (READONLY) {
    throw new CloudError({ code: 'ReadOnly', message: '当前连接器为只读模式（设置页「只读模式」或 ALIYUN_CONNECTOR_READONLY=1），拒绝写操作。' })
  }
}

const TOOLS = []

function tool(name, description, inputSchema, handler, opts = {}) {
  TOOLS.push({
    name,
    description,
    inputSchema,
    annotations: {
      readOnlyHint: opts.readOnly === true,
      destructiveHint: opts.destructive === true,
      idempotentHint: opts.idempotent === true,
      openWorldHint: true,
    },
    handler,
  })
}

// --- 调试 / 诊断 -----------------------------------------------------------

tool(
  'debug_status',
  '查看连接器自身运行与配置状态（不访问阿里云）：版本、配置来源（设置页 config.json / 环境变量）、AccessKey 掩码、默认地域、只读/调试开关、配置文件与日志路径、最近一次工具调用、最近若干条调试日志。只读。',
  {
    type: 'object',
    properties: { logLines: { type: 'number', description: '附带最近多少条调试日志，默认 20，最大 200' } },
    additionalProperties: false,
  },
  async (a) => {
    refreshConfig(true)
    const tail = DEBUG ? readLogTail(Math.min(Math.max(Number(a.logLines) || 20, 0), 200)) : ''
    return {
      version: SERVER_VERSION,
      pid: process.pid,
      startedAt: STARTED_AT,
      configSource: CONFIG_SOURCE,
      configPath: configPath(),
      runtimePath: runtimePath(),
      accessKeyIdMasked: AK ? AK.slice(0, 4) + '****' + AK.slice(-4) : '',
      configured: Boolean(AK && SK),
      regionId: DEFAULT_REGION,
      readonly: READONLY,
      debug: DEBUG,
      toolsCount: TOOLS.length,
      lastToolCall: runtimeInfo.lastToolCall,
      debugLogTail: tail || undefined,
    }
  },
  { readOnly: true },
)

// --- 身份 & 权限 -----------------------------------------------------------

tool(
  'whoami',
  '查看当前连接器用哪个阿里云 RAM 身份登录（STS GetCallerIdentity：账号 ID、RAM 用户、ARN）。只读。',
  { type: 'object', properties: {}, additionalProperties: false },
  async () => {
    const d = await sts('GetCallerIdentity')
    return {
      accountId: d.AccountId,
      userId: d.UserId,
      principalId: d.PrincipalId,
      arn: d.Arn,
      identityType: d.IdentityType,
      defaultRegion: DEFAULT_REGION,
    }
  },
  { readOnly: true },
)

tool(
  'permissions',
  '查看这个 RAM 身份的实际权限：用户直挂的 RAM 策略 + 所属用户组的策略（含策略名与描述）。只读。',
  { type: 'object', properties: {}, additionalProperties: false },
  async () => {
    const who = await sts('GetCallerIdentity')
    const userName = String(who.Arn || '').split('/').pop()
    const out = { userName, accountId: who.AccountId, userPolicies: [], groups: [], isAdministrator: false }
    const up = await ram('ListPoliciesForUser', { UserName: userName })
    out.userPolicies = (up.Policies?.Policy || []).map((p) => ({
      name: p.PolicyName, type: p.PolicyType, description: p.Description || '',
    }))
    const gr = await ram('ListGroupsForUser', { UserName: userName })
    for (const g of gr.Groups?.Group || []) {
      const gp = await ram('ListPoliciesForGroup', { GroupName: g.GroupName })
      out.groups.push({
        groupName: g.GroupName,
        policies: (gp.Policies?.Policy || []).map((p) => ({
          name: p.PolicyName, type: p.PolicyType, description: p.Description || '',
        })),
      })
    }
    out.isAdministrator = [out.userPolicies, ...out.groups.map((g) => g.policies)]
      .flat().some((p) => p.name === 'AdministratorAccess')
    out.note = out.isAdministrator
      ? '这个 RAM 身份通过策略/用户组拥有 AdministratorAccess（管理员）——连接器可以按账号权限操作全部资源。'
      : '连接器能做什么由上面这些策略决定；越权时阿里云会返回 Forbidden。'
    return out
  },
  { readOnly: true },
)

tool(
  'balance',
  '查询阿里云账号账户余额（BSS QueryAccountBalance：可用金额/现金/信用）。只读。',
  { type: 'object', properties: {}, additionalProperties: false },
  async () => {
    const d = await bss('QueryAccountBalance')
    return d.Data || d
  },
  { readOnly: true },
)

tool(
  'regions',
  '列出 ECS 可用地域（RegionId 与本地名称）。只读。',
  { type: 'object', properties: {}, additionalProperties: false },
  async () => {
    const d = await ecs('DescribeRegions')
    return (d.Regions?.Region || []).map((r) => ({ regionId: r.RegionId, localName: r.LocalName }))
  },
  { readOnly: true },
)

// --- 服务器（轻量应用服务器 SWAS） -----------------------------------------

tool(
  'swas_list',
  '列出轻量应用服务器（SWAS ListInstances）：实例 ID、名称、状态、公网/内网 IP、规格、到期时间。只读。',
  {
    type: 'object',
    properties: { regionId: { type: 'string', description: '地域，默认取 ALIYUN_REGION_ID (cn-beijing)' } },
    additionalProperties: false,
  },
  async (a) => {
    const region = a.regionId || DEFAULT_REGION
    const d = await swas('ListInstances', { RegionId: region }, region)
    return (d.Instances || []).map(shortSwas)
  },
  { readOnly: true },
)

tool(
  'swas_firewall_list',
  '查看一台轻量应用服务器的防火墙规则（SWAS ListFirewallRules）。只读。',
  {
    type: 'object',
    properties: {
      instanceId: { type: 'string', description: '轻量应用服务器实例 ID' },
      regionId: { type: 'string' },
    },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    const d = await swas('ListFirewallRules', { InstanceId: a.instanceId, RegionId: a.regionId || DEFAULT_REGION, PageSize: '50' }, a.regionId)
    return (d.FirewallRules || []).map((r) => ({
      ruleId: r.RuleId, port: r.Port, protocol: r.RuleProtocol, sourceCidrIp: r.SourceCidrIp,
      policy: r.Policy, remark: r.Remark || '',
    }))
  },
  { readOnly: true },
)

tool(
  'swas_start',
  '启动一台轻量应用服务器（SWAS StartInstance）。写操作。',
  {
    type: 'object',
    properties: { instanceId: { type: 'string' }, regionId: { type: 'string' } },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    await swas('StartInstance', { InstanceId: a.instanceId, RegionId: a.regionId || DEFAULT_REGION }, a.regionId)
    return { ok: true, action: 'StartInstance', instanceId: a.instanceId }
  },
  { idempotent: true },
)

tool(
  'swas_stop',
  '停止一台轻量应用服务器（SWAS StopInstance）。写操作 — 会中断该机上的服务，须带 confirm: true。',
  {
    type: 'object',
    properties: { instanceId: { type: 'string' }, confirm: { type: 'boolean' }, regionId: { type: 'string' } },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '停止实例')
    await swas('StopInstance', { InstanceId: a.instanceId, RegionId: a.regionId || DEFAULT_REGION }, a.regionId)
    return { ok: true, action: 'StopInstance', instanceId: a.instanceId }
  },
  { destructive: true },
)

tool(
  'swas_reboot',
  '重启一台轻量应用服务器（SWAS RebootInstance）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: { instanceId: { type: 'string' }, confirm: { type: 'boolean' }, regionId: { type: 'string' } },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '重启实例')
    await swas('RebootInstance', { InstanceId: a.instanceId, RegionId: a.regionId || DEFAULT_REGION }, a.regionId)
    return { ok: true, action: 'RebootInstance', instanceId: a.instanceId }
  },
  { destructive: true },
)

tool(
  'swas_run_command',
  '在轻量应用服务器里执行一条 Shell 命令（SWAS RunCommand 云助手）；返回 InvokeId。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: {
      instanceId: { type: 'string' },
      command: { type: 'string', description: '要执行的 Shell 命令内容' },
      name: { type: 'string', description: '命令名称（默认 aliyun-ram-connector）' },
      type: { type: 'string', enum: ['RunShellScript', 'RunPowerShellScript', 'RunBatScript'], description: '命令语言类型，默认 RunShellScript' },
      timeout: { type: 'number', description: '超时秒数，默认 60' },
      confirm: { type: 'boolean' },
      regionId: { type: 'string' },
    },
    required: ['instanceId', 'command'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '在实例中执行 Shell 命令')
    const d = await swas('RunCommand', {
      InstanceId: a.instanceId,
      RegionId: a.regionId || DEFAULT_REGION,
      Name: a.name || 'aliyun-ram-connector',
      CommandContent: a.command,
      Type: a.type || 'RunShellScript',
      Timeout: String(a.timeout || 60),
    }, a.regionId)
    return { ok: true, ...d }
  },
)

tool(
  'swas_firewall_add',
  '给轻量应用服务器加一条防火墙（入站）规则（SWAS CreateFirewallRule）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: {
      instanceId: { type: 'string' },
      port: { type: 'string', description: '端口或端口段，如 "80" 或 "1/200"' },
      protocol: { type: 'string', enum: ['TCP', 'UDP', 'ICMP', 'all'] },
      sourceCidrIp: { type: 'string', description: '来源网段，默认 0.0.0.0/0' },
      remark: { type: 'string' },
      confirm: { type: 'boolean' },
      regionId: { type: 'string' },
    },
    required: ['instanceId', 'port'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '新增防火墙规则')
    const d = await swas('CreateFirewallRule', {
      InstanceId: a.instanceId,
      RegionId: a.regionId || DEFAULT_REGION,
      Port: a.port,
      RuleProtocol: (a.protocol || 'TCP'),
      SourceCidrIp: a.sourceCidrIp || '0.0.0.0/0',
      Remark: a.remark || '',
    }, a.regionId)
    return { ok: true, ...d }
  },
)

tool(
  'swas_firewall_delete',
  '删除轻量应用服务器的一条防火墙规则（SWAS DeleteFirewallRule）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: {
      instanceId: { type: 'string' },
      ruleId: { type: 'string' },
      confirm: { type: 'boolean' },
      regionId: { type: 'string' },
    },
    required: ['instanceId', 'ruleId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '删除防火墙规则')
    const d = await swas('DeleteFirewallRule', {
      InstanceId: a.instanceId, RegionId: a.regionId || DEFAULT_REGION, RuleId: a.ruleId,
    }, a.regionId)
    return { ok: true, ...d }
  },
  { destructive: true },
)

// --- 服务器（ECS） ---------------------------------------------------------

tool(
  'ecs_list',
  '列出 ECS 实例（DescribeInstances）：实例 ID、名称、状态、规格、公网/内网 IP。只读。',
  {
    type: 'object',
    properties: { regionId: { type: 'string' }, pageSize: { type: 'number' } },
    additionalProperties: false,
  },
  async (a) => {
    const region = a.regionId || DEFAULT_REGION
    const d = await ecs('DescribeInstances', { RegionId: region, PageSize: String(a.pageSize || 100) }, region)
    const list = d.Instances?.Instance || []
    return { total: d.TotalCount ?? list.length, regionId: region, instances: list.map(shortEcs) }
  },
  { readOnly: true },
)

tool(
  'ecs_start',
  '启动一台 ECS 实例（ECS StartInstances）。写操作。',
  {
    type: 'object',
    properties: { instanceId: { type: 'string' }, regionId: { type: 'string' } },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    const region = a.regionId || DEFAULT_REGION
    await ecs('StartInstances', { RegionId: region, 'InstanceId.1': a.instanceId }, region)
    return { ok: true, action: 'StartInstances', instanceId: a.instanceId }
  },
  { idempotent: true },
)

tool(
  'ecs_stop',
  '停止一台 ECS 实例（ECS StopInstances）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: { instanceId: { type: 'string' }, confirm: { type: 'boolean' }, regionId: { type: 'string' } },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '停止 ECS 实例')
    const region = a.regionId || DEFAULT_REGION
    await ecs('StopInstances', { RegionId: region, 'InstanceId.1': a.instanceId }, region)
    return { ok: true, action: 'StopInstances', instanceId: a.instanceId }
  },
  { destructive: true },
)

tool(
  'ecs_reboot',
  '重启一台 ECS 实例（ECS RebootInstances）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: { instanceId: { type: 'string' }, confirm: { type: 'boolean' }, regionId: { type: 'string' } },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '重启 ECS 实例')
    const region = a.regionId || DEFAULT_REGION
    await ecs('RebootInstances', { RegionId: region, 'InstanceId.1': a.instanceId }, region)
    return { ok: true, action: 'RebootInstances', instanceId: a.instanceId }
  },
  { destructive: true },
)

tool(
  'ecs_run_command',
  '在一台 ECS 实例里用云助手执行 Shell 命令（ECS RunCommand，Type=RunShellScript）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: {
      instanceId: { type: 'string' },
      command: { type: 'string' },
      timeout: { type: 'number' },
      confirm: { type: 'boolean' },
      regionId: { type: 'string' },
    },
    required: ['instanceId', 'command'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '在 ECS 实例中执行 Shell 命令')
    const region = a.regionId || DEFAULT_REGION
    const d = await ecs('RunCommand', {
      RegionId: region,
      'InstanceId.1': a.instanceId,
      Type: 'RunShellScript',
      CommandContent: a.command,
      ContentEncoding: 'PlainText',
      Timeout: a.timeout || 60,
    }, region)
    return { ok: true, ...d }
  },
)

// --- 域名 / 云解析 DNS ------------------------------------------------------

tool(
  'dns_list_domains',
  '列出云解析 DNS 的域名（DescribeDomains）：域名、ID、记录数、DNS 服务器。只读。',
  {
    type: 'object',
    properties: { pageSize: { type: 'number' } },
    additionalProperties: false,
  },
  async (a) => {
    const d = await alidns('DescribeDomains', { PageSize: String(a.pageSize || 50) })
    return (d.Domains?.Domain || []).map((x) => ({
      domainName: x.DomainName, domainId: x.DomainId, recordCount: x.RecordCount,
      dnsServers: (x.DnsServers?.DnsServer || []).join(', '), versionName: x.VersionName,
    }))
  },
  { readOnly: true },
)

tool(
  'dns_list_records',
  '查一个域名下的解析记录（DescribeDomainRecords）：RR、类型、值、TTL、RecordId。只读。',
  {
    type: 'object',
    properties: {
      domainName: { type: 'string' },
      rrKeyword: { type: 'string', description: '可选：按主机记录过滤' },
      type: { type: 'string', description: '可选：记录类型如 A / AAAA / CNAME / TXT' },
      pageSize: { type: 'number' },
    },
    required: ['domainName'],
    additionalProperties: false,
  },
  async (a) => {
    const p = { DomainName: a.domainName, PageSize: String(a.pageSize || 100) }
    if (a.rrKeyword) p.RRKeyWord = a.rrKeyword
    if (a.type) p.Type = a.type
    const d = await alidns('DescribeDomainRecords', p)
    return (d.DomainRecords?.Record || []).map((r) => ({
      recordId: r.RecordId, rr: r.RR, type: r.Type, value: r.Value,
      ttl: r.TTL, status: r.Status, line: r.Line, locked: r.Locked,
    }))
  },
  { readOnly: true },
)

tool(
  'dns_add_record',
  '给域名新增一条解析记录（AddDomainRecord）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: {
      domainName: { type: 'string' },
      rr: { type: 'string', description: '主机记录，如 www / @' },
      type: { type: 'string', enum: ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA'] },
      value: { type: 'string' },
      ttl: { type: 'number', description: '默认 600' },
      priority: { type: 'number' },
      confirm: { type: 'boolean' },
    },
    required: ['domainName', 'rr', 'type', 'value'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '新增 DNS 解析记录')
    const p = { DomainName: a.domainName, RR: a.rr, Type: a.type, Value: a.value, TTL: String(a.ttl || 600) }
    if (a.priority !== undefined) p.Priority = String(a.priority)
    const d = await alidns('AddDomainRecord', p)
    return { ok: true, recordId: d.RecordId, requestId: d.RequestId }
  },
)

tool(
  'dns_update_record',
  '修改一条 DNS 解析记录（UpdateDomainRecord）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: {
      recordId: { type: 'string' },
      rr: { type: 'string' },
      type: { type: 'string' },
      value: { type: 'string' },
      ttl: { type: 'number' },
      confirm: { type: 'boolean' },
    },
    required: ['recordId', 'rr', 'type', 'value'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '修改 DNS 解析记录')
    const p = { RecordId: a.recordId, RR: a.rr, Type: a.type, Value: a.value }
    if (a.ttl !== undefined) p.TTL = String(a.ttl)
    const d = await alidns('UpdateDomainRecord', p)
    return { ok: true, recordId: d.RecordId, requestId: d.RequestId }
  },
)

tool(
  'dns_delete_record',
  '删除一条 DNS 解析记录（DeleteDomainRecord）。写操作 — 须带 confirm: true。',
  {
    type: 'object',
    properties: { recordId: { type: 'string' }, confirm: { type: 'boolean' } },
    required: ['recordId'],
    additionalProperties: false,
  },
  async (a) => {
    assertWritable()
    needConfirm(a, '删除 DNS 解析记录')
    const d = await alidns('DeleteDomainRecord', { RecordId: a.recordId })
    return { ok: true, recordId: d.RecordId, requestId: d.RequestId }
  },
  { destructive: true },
)

// --- 其他只读 ---------------------------------------------------------------

tool(
  'rds_list',
  '列出 RDS 实例（DescribeDBInstances）。只读。',
  { type: 'object', properties: { regionId: { type: 'string' } }, additionalProperties: false },
  async (a) => {
    const region = a.regionId || DEFAULT_REGION
    const d = await rds('DescribeDBInstances', { RegionId: region, PageSize: 50 }, region)
    return (d.Items?.DBInstance || []).map((x) => ({
      dbInstanceId: x.DBInstanceId, description: x.DBInstanceDescription, status: x.DBInstanceStatus,
      engine: x.Engine, engineVersion: x.EngineVersion, class: x.DBInstanceClass,
    }))
  },
  { readOnly: true },
)

tool(
  'vpc_list',
  '列出 VPC（DescribeVpcs）。只读。',
  { type: 'object', properties: { regionId: { type: 'string' } }, additionalProperties: false },
  async (a) => {
    const region = a.regionId || DEFAULT_REGION
    const d = await rpc({ endpoint: vpcEndpoint(region), version: '2016-04-28', action: 'DescribeVpcs', params: { RegionId: region, PageSize: '50' } })
    return (d.Vpcs?.Vpc || []).map((v) => ({ vpcId: v.VpcId, vpcName: v.VpcName, cidrBlock: v.CidrBlock, status: v.Status }))
  },
  { readOnly: true },
)

tool(
  'oss_list_buckets',
  '列出 OSS 存储桶（ListBuckets）。只读。',
  { type: 'object', properties: {}, additionalProperties: false },
  async () => ossListBuckets(),
  { readOnly: true },
)

tool(
  'cms_cpu',
  '查 ECS 的 CPU 使用率时序（CloudMonitor DescribeMetricList，Namespace=acs_ecs_dashboard）。只读。',
  {
    type: 'object',
    properties: {
      instanceId: { type: 'string' },
      minutes: { type: 'number', description: '回看多少分钟，默认 60' },
    },
    required: ['instanceId'],
    additionalProperties: false,
  },
  async (a) => {
    const end = Date.now()
    const start = end - (a.minutes || 60) * 60000
    const d = await rpc({
      endpoint: cmsEndpoint(DEFAULT_REGION), version: '2019-01-01', action: 'DescribeMetricList',
      params: {
        Namespace: 'acs_ecs_dashboard', MetricName: 'CPUUtilization',
        Dimensions: JSON.stringify([{ instanceId: a.instanceId }]),
        StartTime: String(start), EndTime: String(end), Period: '60',
      },
    })
    return { datapoints: typeof d.Datapoints === 'string' ? d.Datapoints.slice(0, 4000) : d.Datapoints, success: d.Success }
  },
  { readOnly: true },
)

// ---------------------------------------------------------------------------
// JSON-RPC over stdio (MCP)
// ---------------------------------------------------------------------------

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

function schemaOf(t) {
  return { name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function err(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function runTool(name, args) {
  refreshConfig()
  const t = TOOL_BY_NAME.get(name)
  if (!t) throw new Error(`未知工具：${name}`)
  const started = Date.now()
  try {
    const out = await t.handler(args || {})
    const ms = Date.now() - started
    debugEvent('tool.call', { tool: name, ok: true, ms, args: Object.keys(args || {}) })
    writeHeartbeat({ lastToolCall: { name, ok: true, ms, at: new Date().toISOString() } })
    return { content: [{ type: 'text', text: asText(out) }], isError: false }
  } catch (e) {
    const ms = Date.now() - started
    debugEvent('tool.call', { tool: name, ok: false, ms, error: String(e?.code || e?.message || e).slice(0, 200) })
    writeHeartbeat({ lastToolCall: { name, ok: false, ms, at: new Date().toISOString(), error: String(e?.code || e?.message || e).slice(0, 160) } })
    const isCloud = e instanceof CloudError
    const bits = [isCloud ? `[${e.code}] ${e.message}` : String(e?.stack || e)]
    if (isCloud && e.permission) {
      bits.push('', '⛔ 权限不足：当前 RAM 身份没有这个操作的权限。',
        '可到阿里云 RAM 控制台给这个 RAM 用户（或它所在的用户组）授予对应策略后重试。',
        '（可先调用 aliyun_permissions 看当前权限）')
    }
    return { content: [{ type: 'text', text: bits.join('\n') }], isError: true }
  }
}

async function handle(msg) {
  if (msg === null || typeof msg !== 'object') return
  const { id, method, params } = msg
  // notifications have no id → no response
  if (method === undefined) return
  if (id === undefined) return // notification

  switch (method) {
    case 'initialize': {
      const pv = params?.protocolVersion || '2025-06-18'
      return ok(id, {
        protocolVersion: pv,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          '阿里云 RAM 连接器：用当前 RAM 身份的 AccessKey 调阿里云 OpenAPI。' +
          '先用 whoami / permissions 看身份与权限；' +
          '服务器用 swas_list / ecs_list，域名用 dns_list_domains / dns_list_records；' +
          '排查配置与日志用 debug_status（或让用户在 设置 → 阿里云连接器 里手动修改并开调试日志）。' +
          '写操作需要显式传 confirm: true。操作是否允许由该 RAM 用户的 RAM 策略决定。',
      })
    }
    case 'ping':
      return ok(id, {})
    case 'tools/list':
      return ok(id, { tools: TOOLS.map(schemaOf) })
    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments || {}
      try {
        const r = await runTool(name, args)
        return ok(id, r)
      } catch (e) {
        return ok(id, { content: [{ type: 'text', text: String(e?.message || e) }], isError: true })
      }
    }
    case 'server/discover':
      // 我们只支持 legacy MCP 握手：回 Method not found，客户端会自动回退到 initialize。
      return err(id, -32601, 'Method not found')
    default:
      if (method.startsWith('notifications/')) return
      return err(id, -32601, `Method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const pending = []
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const p = handle(msg).catch((e) => process.stderr.write(`[aliyun-ram-connector] ${e?.stack || e}\n`))
  pending.push(p)
})
rl.on('close', () => {
  Promise.allSettled(pending).then(() => process.exit(0))
})

writeHeartbeat({ tools: TOOLS.length })
const heartbeatTimer = setInterval(() => writeHeartbeat(), 15000)
heartbeatTimer.unref?.()
process.on('exit', () => { try { clearInterval(heartbeatTimer) } catch {} })

process.stderr.write(`[aliyun-ram-connector] v${SERVER_VERSION} ready (${TOOLS.length} tools, region=${DEFAULT_REGION}, readonly=${READONLY}, debug=${DEBUG}, source=${CONFIG_SOURCE}, pid=${process.pid})\n`)
