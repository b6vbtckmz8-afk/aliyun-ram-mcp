/*
 * Client half of aliyun-ram-connector.
 * 在 DS Bot「设置」里注册「阿里云连接器」分区：手动修改 AccessKey、地域、只读模式、调试日志，
 * 并可测试连接、查看调试日志与连接器进程状态。数据通过宿主路由 /aliyun-ram-connector/api 读写。
 */
window.__ModuleLoader__.load({
  id: 'aliyun-ram-connector',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const API = '/aliyun-ram-connector/api'
    const STYLE_ID = 'aliyun-ram-connector-style'
    const CSS = `
.arc-wrap{display:flex;flex-direction:column;gap:14px;font-size:13px;color:var(--dsw-alias-label-primary);max-width:760px}
.arc-head{display:flex;flex-direction:column;gap:6px}
.arc-title{font-size:15px;font-weight:600;margin:0}
.arc-desc{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.arc-card{display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.arc-card-h{font-size:13px;font-weight:600;margin:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.arc-tag{font-size:11px;font-weight:500;padding:2px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.arc-tag.ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}
.arc-tag.bad{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent)}
.arc-status{font-size:12px;line-height:1.6;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.arc-status.ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}
.arc-status.bad{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent)}
.arc-field{display:flex;flex-direction:column;gap:4px}
.arc-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.arc-input{width:100%;box-sizing:border-box;font:inherit;font-size:13px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);outline:none}
.arc-input:focus{border-color:var(--dsw-alias-brand-primary)}
.arc-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.arc-check{display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer}
.arc-check input{accent-color:var(--dsw-alias-brand-primary)}
.arc-spacer{flex:1}
.arc-btn{appearance:none;font:inherit;font-size:12px;line-height:1;padding:8px 14px;border-radius:7px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.arc-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.arc-btn:disabled{opacity:.45;cursor:default}
.arc-btn.primary{background:#2f6fed;border-color:#2f6fed;color:#fff;font-weight:600}
.arc-btn.primary:hover:not(:disabled){background:#3d7bf5;border-color:#3d7bf5}
.arc-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.arc-btn.danger:hover:not(:disabled){background:var(--dsw-alias-state-error-primary);color:#fff}
.arc-msg{padding:8px 12px;border-radius:8px;font-size:12px;line-height:1.5;word-break:break-all}
.arc-msg.ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);color:var(--dsw-alias-state-success-primary)}
.arc-msg.err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary)}
.arc-msg.warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);color:var(--dsw-alias-state-warn-primary)}
.arc-hint{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);margin:0;word-break:break-all}
.arc-log{margin:0;padding:10px;max-height:220px;overflow:auto;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);font:11px/1.55 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all;color:var(--dsw-alias-label-secondary)}
`

    function ensureStyle() {
      if (typeof document === 'undefined') return () => {}
      if (document.getElementById(STYLE_ID)) return () => {}
      const el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = CSS
      document.head.appendChild(el)
      return () => { try { el.remove() } catch {} }
    }

    async function callApi(action, payload) {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({ action }, payload || {})),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status))
      return data
    }

    function fmtTime(s) {
      if (!s) return '-'
      return String(s).replace('T', ' ').slice(0, 19)
    }

    function AliCloudConnectorPanel() {
      const [status, setStatus] = useState('loading')
      const [data, setData] = useState(null)
      const [akId, setAkId] = useState('')
      const [akSecret, setAkSecret] = useState('')
      const [region, setRegion] = useState('cn-beijing')
      const [readonly, setReadonly] = useState(false)
      const [debug, setDebug] = useState(false)
      const [busy, setBusy] = useState('')
      const [confirmClear, setConfirmClear] = useState(false)
      const [notice, setNotice] = useState(null)
      const [log, setLog] = useState('')
      const [logPath, setLogPath] = useState('')

      useEffect(() => ensureStyle(), [])

      const applyStatus = (st) => {
        if (!st) return
        setData((prev) => Object.assign({}, prev || {}, { status: st }))
        setRegion(st.regionId || 'cn-beijing')
        setReadonly(Boolean(st.readonly))
        setDebug(Boolean(st.debug))
        setLogPath(st.logPath || '')
      }

      const load = useCallback(async () => {
        setStatus('loading')
        try {
          const d = await callApi('status')
          setData(d)
          applyStatus(d.status)
          setStatus('ready')
          try {
            const l = await callApi('getLog', { lines: 200 })
            setLog(l.log || '')
          } catch { /* ignore */ }
        } catch (e) {
          setStatus('error')
          setNotice({ kind: 'err', text: '读取配置失败：' + String(e && e.message || e) })
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const st = (data && data.status) || { configured: false, sourceLabel: '未配置' }
      const regions = (data && data.regions) || [['cn-beijing', '华北2（北京）']]

      const saveAndTest = async () => {
        setBusy('save'); setNotice(null)
        try {
          const payload = { regionId: region, readonly, debug }
          if (akId.trim()) payload.accessKeyId = akId.trim()
          if (akSecret.trim()) payload.accessKeySecret = akSecret.trim()
          const d = await callApi('save', payload)
          applyStatus(d.status)
          setAkId(''); setAkSecret(''); setConfirmClear(false)
          const t = d.test || {}
          if (t.ok) setNotice({ kind: 'ok', text: '已保存。' + t.message })
          else if (st.configured || d.status.configured) setNotice({ kind: 'warn', text: '已保存，但连接测试失败：' + (t.message || '未知错误') })
          else setNotice({ kind: 'ok', text: '已保存设置（尚未配置 AccessKey）' })
        } catch (e) {
          setNotice({ kind: 'err', text: '保存失败：' + String(e && e.message || e) })
        } finally { setBusy('') }
      }

      const testConn = async () => {
        setBusy('test'); setNotice(null)
        try {
          const d = await callApi('testConnection')
          const t = d.test || {}
          applyStatus(d.status)
          setNotice({ kind: t.ok ? 'ok' : 'err', text: t.ok ? t.message : '连接失败：' + (t.message || '未知错误') })
        } catch (e) {
          setNotice({ kind: 'err', text: '测试失败：' + String(e && e.message || e) })
        } finally { setBusy('') }
      }

      const clearCreds = async () => {
        setBusy('clear'); setNotice(null)
        try {
          const d = await callApi('clearCredentials')
          applyStatus(d.status)
          setAkId(''); setAkSecret(''); setConfirmClear(false)
          setNotice({ kind: 'ok', text: '已清除设置页保存的阿里云密钥（环境变量/凭据注入不受影响）' })
        } catch (e) {
          setNotice({ kind: 'err', text: '清除失败：' + String(e && e.message || e) })
        } finally { setBusy('') }
      }

      const loadLog = async () => {
        setBusy('log'); setNotice(null)
        try {
          const d = await callApi('getLog', { lines: 200 })
          setLog(d.log || '')
          if (!d.log) setNotice({ kind: 'warn', text: '暂无调试日志：请先勾选「调试日志」并保存，然后调用一次工具或点测试连接。' })
        } catch (e) {
          setNotice({ kind: 'err', text: '读取日志失败：' + String(e && e.message || e) })
        } finally { setBusy('') }
      }

      const clearLog = async () => {
        setBusy('log'); setNotice(null)
        try {
          await callApi('clearLog')
          setLog('')
          setNotice({ kind: 'ok', text: '调试日志已清空' })
        } catch (e) {
          setNotice({ kind: 'err', text: '清空日志失败：' + String(e && e.message || e) })
        } finally { setBusy('') }
      }

      if (status === 'loading' && !data) {
        return h('div', { className: 'arc-wrap' }, h('div', { className: 'arc-desc' }, '正在读取阿里云连接器配置…'))
      }

      const rt = st.runtime || {}
      const lastCall = rt.lastToolCall

      return h('div', { className: 'arc-wrap' },
        h('div', { className: 'arc-head' },
          h('h3', { className: 'arc-title' }, '阿里云 RAM 连接器 · 设置与调试'),
          h('p', { className: 'arc-desc' }, '在这里手动修改 AccessKey、默认地域、只读开关和调试日志，无需编辑 YAML。保存后下一次工具调用立即生效，无需重启 DS Bot。Secret 仅保存在本机（%DSH_HOME%\\aliyun-ram-connector\\config.json，Windows 下用 DPAPI 加密）。')
        ),
        notice ? h('div', { className: 'arc-msg ' + notice.kind }, notice.text) : null,

        h('section', { className: 'arc-card' },
          h('div', { className: 'arc-card-h' },
            '1. 当前状态',
            h('span', { className: 'arc-tag ' + (st.configured ? 'ok' : 'bad') }, st.configured ? '已配置' : '未配置'),
            h('span', { className: 'arc-tag ' + (st.running ? 'ok' : 'bad') }, st.running ? ('MCP 运行中 · PID ' + (rt.pid || '-')) : 'MCP 未运行'),
            h('span', { className: 'arc-tag' }, 'v' + (data.version || st.version || '-'))
          ),
          h('div', { className: 'arc-status ' + (st.configured ? 'ok' : 'bad') },
            st.configured
              ? '当前生效：' + st.sourceLabel + ' · AccessKey ' + (st.accessKeyIdMasked || '-') + ' · 地域 ' + st.regionId + ' · ' + (st.readonly ? '只读模式' : '可写模式') + ' · ' + (st.debug ? '调试日志开' : '调试日志关')
              : '尚未配置 AccessKey：请在下方填写并保存，或在环境变量/凭据中注入'
          ),
          h('p', { className: 'arc-hint' },
            '配置文件：' + (st.configPath || '-') + (st.configuredAt ? ' · 保存时间 ' + fmtTime(st.configuredAt) : '')
          ),
          lastCall ? h('p', { className: 'arc-hint' },
            '最近工具调用：' + (lastCall.name || '-') + ' · ' + (lastCall.ok ? '成功' : '失败') + ' · ' + (lastCall.ms || 0) + 'ms · ' + fmtTime(lastCall.at)
          ) : null
        ),

        h('section', { className: 'arc-card' },
          h('div', { className: 'arc-card-h' }, '2. 手动修改连接配置'),
          h('div', { className: 'arc-field' },
            h('label', { className: 'arc-label' }, 'AccessKey ID'),
            h('input', { className: 'arc-input', value: akId, placeholder: st.configured ? ('已配置 ' + (st.accessKeyIdMasked || '') + '，留空不修改') : 'LTAI****************', spellCheck: false, autoComplete: 'off', onChange: (e) => setAkId(e.target.value) })
          ),
          h('div', { className: 'arc-field' },
            h('label', { className: 'arc-label' }, 'AccessKey Secret'),
            h('input', { className: 'arc-input', type: 'password', value: akSecret, placeholder: st.configured ? '已保存（留空表示不修改）' : '请输入 Secret', autoComplete: 'new-password', onChange: (e) => setAkSecret(e.target.value) })
          ),
          h('div', { className: 'arc-field' },
            h('label', { className: 'arc-label' }, '默认地域（服务器 / 数据库 / 监控查询用）'),
            h('select', { className: 'arc-input', value: region, onChange: (e) => setRegion(e.target.value) },
              regions.map(([v, n]) => h('option', { key: v, value: v }, v + ' · ' + n))
            )
          ),
          h('label', { className: 'arc-check' },
            h('input', { type: 'checkbox', checked: readonly, onChange: (e) => setReadonly(e.target.checked) }),
            '只读模式（ALIYUN_CONNECTOR_READONLY=1）：拒绝全部写操作'
          ),
          h('label', { className: 'arc-check' },
            h('input', { type: 'checkbox', checked: debug, onChange: (e) => setDebug(e.target.checked) }),
            '调试日志（ALIYUN_CONNECTOR_DEBUG=1）：把每次工具调用与阿里云请求/响应脱敏写入 debug.log'
          ),
          h('div', { className: 'arc-row' },
            h('button', { className: 'arc-btn primary', disabled: !!busy, onClick: saveAndTest }, busy === 'save' ? '保存并测试中…' : '保存并测试连接'),
            h('button', { className: 'arc-btn', disabled: !!busy, onClick: testConn }, busy === 'test' ? '测试中…' : '测试连接'),
            h('span', { className: 'arc-spacer' }),
            confirmClear
              ? h('button', { className: 'arc-btn danger', disabled: !!busy, onClick: clearCreds }, '再点一次确认清除')
              : h('button', { className: 'arc-btn danger', disabled: !!busy || !st.fileConfigured, onClick: () => setConfirmClear(true) }, '清除设置页密钥')
          ),
          h('p', { className: 'arc-hint' }, '修改 AccessKey 时请同时填写 ID 和 Secret；只改地域/只读/调试开关时留空即可。保存后由 mcp-server-aliyun-ram 进程在下一次调用自动读取新配置。')
        ),

        h('section', { className: 'arc-card' },
          h('div', { className: 'arc-card-h' }, '3. 调试日志'),
          h('div', { className: 'arc-row' },
            h('button', { className: 'arc-btn', disabled: !!busy, onClick: loadLog }, busy === 'log' ? '读取中…' : '刷新日志'),
            h('button', { className: 'arc-btn', disabled: !!busy || !log, onClick: clearLog }, '清空日志'),
            h('span', { className: 'arc-spacer' }),
            h('span', { className: 'arc-hint' }, '日志：' + (logPath || st.logPath || '-'))
          ),
          log
            ? h('pre', { className: 'arc-log' }, log)
            : h('div', { className: 'arc-status' }, '暂无日志。勾选「调试日志」并保存后，调用任意阿里云工具或点「测试连接」即可产生记录。'),
          h('p', { className: 'arc-hint' }, '调试日志只记录脱敏后的动作、地域、工具名、耗时、HTTP 状态与错误码，不记录 AccessKey Secret、签名和请求原文。')
        )
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => ensureStyle(), 'aliyun-ram-connector: client style')
        const slots = ctx.slots
        slots.inject('settings.section', () =>
          slots.register(
            {
              name: 'settings.section',
              id: 'aliyun-ram-connector',
              order: 46,
              label: () => '阿里云连接器',
            },
            AliCloudConnectorPanel,
          ),
        )
      },
    }
  },
})