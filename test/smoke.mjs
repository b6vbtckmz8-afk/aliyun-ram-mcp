// smoke.mjs —— 冒烟自检：起 server.mjs 子进程，走 MCP 握手 + tools/list，并（可选）跑 whoami。
// 用法：node test/smoke.mjs
// 默认从环境变量读 ALIYUN_ACCESS_KEY_ID/SECRET；没有就只测离线握手（whoami 期望 isError）。

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const server = path.join(here, '..', 'server.mjs')

const child = spawn(process.execPath, [server], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env },
})
child.stderr.on('data', (d) => process.stderr.write('[stderr] ' + d))

let buf = ''
const waiters = new Map()
let nextId = 1
child.stdout.on('data', (d) => {
  buf += d.toString('utf8')
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    const w = waiters.get(msg.id)
    if (w) { waiters.delete(msg.id); w(msg) }
  }
})

function rpc(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    waiters.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => reject(new Error('timeout: ' + method)), 60000)
  })
}

const assert = (cond, msg) => { if (!cond) { console.error('FAIL: ' + msg); process.exitCode = 1 } else console.log('ok: ' + msg) }

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } })
assert(init.result?.serverInfo?.name === 'aliyun-ram-connector', 'initialize returns serverInfo')
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

const list = await rpc('tools/list', {})
const names = list.result.tools.map((t) => t.name)
console.log('tools:', names.length, names.join(', '))
assert(names.includes('whoami') && names.includes('swas_list') && names.includes('dns_list_records'), 'tools/list includes core tools')
assert(names.includes('debug_status'), 'tools/list includes debug_status')
assert(list.result.tools.filter((t) => t.annotations?.readOnlyHint).length > 0, 'readOnly hints present')

const dbg = await rpc('tools/call', { name: 'debug_status', arguments: {} })
const dbgText = dbg.result?.content?.[0]?.text || ''
console.log('debug_status =>', dbgText.slice(0, 400), 'isError=', dbg.result?.isError)
assert(dbg.result?.isError === false && /configPath/.test(dbgText) && /toolsCount/.test(dbgText), 'debug_status returns diagnostic info')

const w = await rpc('tools/call', { name: 'whoami', arguments: {} })
console.log('whoami =>', w.result?.content?.[0]?.text?.slice(0, 300), 'isError=', w.result?.isError)
if (process.env.ALIYUN_ACCESS_KEY_ID || JSON.parse(dbgText || '{}').configured) assert(w.result?.isError === true || /AccountId|accountId/.test(w.result?.content?.[0]?.text || ''), 'whoami call returns')
else assert(w.result?.isError === true, 'without keys whoami reports NotConfigured')

const s = await rpc('tools/call', { name: 'swas_list', arguments: {} })
console.log('swas_list =>', (s.result?.content?.[0]?.text || '').slice(0, 400), 'isError=', s.result?.isError)

child.kill()
console.log(process.exitCode ? 'SMOKE FAILED' : 'SMOKE OK')
