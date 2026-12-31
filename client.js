/**
 * dsh-context-baton 客户端半边（纯 JS React，无构建步骤）。
 * 注册两块官方 UI 插槽：
 *   1. settings.section            → 「长期记忆管理」全局设置、新建记忆目录、摘要接口配置、日志查看
 *   2. conversation.input.left     → 输入栏工具排原生胶囊「记忆」开关 + 开启后「选择记忆文件夹」下拉选择器
 */

const MODULE_SPEC = {
  id: 'dsh-context-baton',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef, useLayoutEffect } = React
    const BRIDGE = '/api/dsh-context-baton'
    const HEAVY = new Set(['flushNow', 'handoffNow', 'testSummary', 'save', 'probeWindow'])

    async function call(name, body = {}) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), HEAVY.has(name) ? 10 * 60 * 1000 : 30000)
      try {
        const res = await fetch(BRIDGE + '/' + name, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
          signal: ctrl.signal,
        })
        const data = await res.json()
        if (!data) throw new Error('空响应')
        return data
      } finally {
        clearTimeout(timer)
      }
    }

    let clientCtx = null

    async function pickNativeDirectory() {
      try {
        const desktop = typeof globalThis !== 'undefined' ? globalThis.__DSH_DIRECTORY_PICKER__ : undefined
        if (desktop && typeof desktop.pick === 'function') {
          const p = await desktop.pick()
          if (typeof p === 'string' && p.trim()) return p.trim()
          return null
        }
        const uiWorkspace = clientCtx && typeof clientCtx.get === 'function' ? clientCtx.get('uiWorkspace') : null
        if (uiWorkspace && typeof uiWorkspace.pickDirectory === 'function') {
          const p = await uiWorkspace.pickDirectory()
          if (typeof p === 'string' && p.trim()) return p.trim()
        }
      } catch {}
      return null
    }

    function defaultFolderFullPath(parentDir) {
      const base = String(parentDir || '').replace(/[\\/]+$/, '')
      if (!base) return '记忆文件夹（默认创建）'
      const sep = base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/'
      return base + sep + '记忆文件夹（默认创建）'
    }

    async function copyTextSafe(text) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {}
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        return !!ok
      } catch { return false }
    }

    const C = {
      card: { border: '1px solid rgba(128,128,128,0.28)', borderRadius: 8, padding: 12, marginBottom: 10, background: 'rgba(128,128,128,0.04)' },
      row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 8 },
      label: { fontSize: 12.5, fontWeight: 600, marginBottom: 4, display: 'block', opacity: 0.9 },
      input: { padding: '5px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit', fontSize: 13, boxSizing: 'border-box' },
      btn: { padding: '5px 10px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', cursor: 'pointer', fontSize: 12, background: 'rgba(128,128,128,0.1)', color: 'inherit' },
      btnPrimary: { padding: '5px 12px', borderRadius: 6, border: '1px solid rgba(60,120,220,0.6)', cursor: 'pointer', fontSize: 12, background: 'rgba(60,120,220,0.16)', color: 'inherit', fontWeight: 600 },
      btnGood: { padding: '5px 12px', borderRadius: 6, border: '1px solid rgba(40,160,90,0.65)', cursor: 'pointer', fontSize: 12, background: 'rgba(40,160,90,0.2)', color: 'inherit', fontWeight: 600 },
      btnWarn: { padding: '5px 12px', borderRadius: 6, border: '1px solid rgba(210,130,20,0.65)', cursor: 'pointer', fontSize: 12, background: 'rgba(210,130,20,0.16)', color: 'inherit', fontWeight: 600 },
      muted: { fontSize: 11, opacity: 0.72, lineHeight: 1.5 },
      pre: { fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'rgba(0,0,0,0.12)', padding: 8, borderRadius: 6, maxHeight: 240, overflow: 'auto', margin: '6px 0 0' },
    }

    function Field({ label, hint, full, children }) {
      return h('div', { style: { marginBottom: 8, flex: full ? '1 1 100%' : '1 1 200px' } }, h('div', { style: C.label }, label), children, hint ? h('div', { style: C.muted }, hint) : null)
    }

    function fmtTokens(n) {
      const v = Number(n || 0)
      if (v >= 10000) return (v / 1000).toFixed(1) + 'K'
      return String(Math.round(v))
    }

    function basename(p) {
      if (!p) return ''
      const parts = String(p).split(/[\\/]/).filter(Boolean)
      return parts[parts.length - 1] || p
    }

    // ── 设置页表单（精简主区 + 折叠高级区） ──────────────────────────────
    const NUM_KEYS = [
      'minRemainingTokens', 'minNewMessages', 'minNewTokens', 'targetChars', 'logRetentionCount',
      'summaryMaxTokens', 'summaryTimeoutMs', 'summaryTemperature', 'maxSummaryImages',
      'contextWindowOverride', 'handoffMinIntervalMs', 'handoffMinNewMessages',
    ]

    function ConfigEditor({ cfg, onSave, sessionId, busy }) {
      const [draft, setDraft] = useState(() => ({ ...cfg }))
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [testMsg, setTestMsg] = useState(null)
      const [testing, setTesting] = useState(false)
      const [fbBusy, setFbBusy] = useState(false)
      const [fbMsg, setFbMsg] = useState('')
      const [fbManualText, setFbManualText] = useState('')

      const set = (k, v) => setDraft((prev) => ({ ...prev, [k]: v }))

      const buildPatch = () => {
        const patch = { ...draft }
        for (const k of NUM_KEYS) patch[k] = Number(patch[k]) || 0
        patch.checkOnStepEnd = !!patch.checkOnStepEnd
        return patch
      }

      const save = () => onSave(buildPatch())

      const runTest = async () => {
        setTesting(true)
        setTestMsg('正在测试摘要接口连通…')
        try {
          const r = await call('testSummary', { sessionId: sessionId || '', draft: buildPatch() })
          setTestMsg(r.ok ? `连通成功（${r.latencyMs}ms，模型 ${r.testedModel}）：${r.reply}` : `测试失败：${r.error}`)
        } catch (e) {
          setTestMsg('测试异常：' + String(e?.message || e))
        } finally {
          setTesting(false)
        }
      }

      return h(
        'div',
        null,
        // 主区只保留普通用户常用的四项
        h('div', { style: C.row },
          h(Field, { label: '上下文还剩多少 token 时自动记一次', hint: '默认 16384（16K）。剩余空间小于该值时自动把记忆写入文件夹；未获取到真实窗口时不自动触发。' },
            h('input', { style: C.input, type: 'number', value: draft.minRemainingTokens, onChange: (e) => set('minRemainingTokens', e.target.value) })),
          h(Field, { label: '触发后怎么做（交接方式）', hint: '手动点输入栏浮层里的「一键交接」不受此项限制。' },
            h('select', { style: C.input, value: draft.handoffMode, onChange: (e) => set('handoffMode', e.target.value) },
              h('option', { value: 'confirm' }, '先自动记忆并提醒我，由我决定要不要开新会话（推荐）'),
              h('option', { value: 'auto' }, '全自动交接：记忆后自动封存旧会话、开新会话接着干'),
              h('option', { value: 'off' }, '只做记忆，从不自动交接'))),
        ),
        h('div', { style: C.row },
          h(Field, { label: '记忆风格' },
            h('select', { style: C.input, value: draft.stylePreset, onChange: (e) => set('stylePreset', e.target.value) },
              h('option', { value: 'auto' }, 'AI 自主判断（默认，适合各种场景）'),
              h('option', { value: 'task' }, '偏工作任务（目标、决定、待办与文件）'),
              h('option', { value: 'companion' }, '偏情感陪伴（情绪、喜好雷点、角色口吻与共同回忆）'),
              h('option', { value: 'custom' }, '我自己写规则'))),
          h(Field, { full: true, label: '默认记忆文件夹放在哪里', hint: '点「更改位置…」选个目录即可，插件会自动在里面使用「记忆文件夹（默认创建）」。选好或改完后点下方「保存设置」生效。' },
            h('div', { style: { ...C.row, alignItems: 'center', marginBottom: 4 } },
              h('div', { style: { ...C.input, flex: '1 1 260px', background: 'rgba(128,128,128,0.08)', wordBreak: 'break-all' } }, defaultFolderFullPath(draft.defaultParentDir)),
              h('button', {
                type: 'button', style: C.btn, disabled: busy,
                onClick: async () => {
                  const dir = await pickNativeDirectory()
                  if (dir) set('defaultParentDir', dir)
                },
              }, '更改位置…'),
            )),
        ),
        draft.stylePreset === 'custom' ? h(Field, { label: '你的自定义记忆规则（追加给摘要模型）' },
          h('textarea', { style: { ...C.input, width: '100%', minHeight: 60 }, value: draft.customPrompt, onChange: (e) => set('customPrompt', e.target.value) })) : null,

        h('div', { style: { ...C.row, marginTop: 6 } },
          h('button', { style: C.btnPrimary, disabled: busy, onClick: save }, '保存设置'),
          h('button', {
            type: 'button', style: { ...C.btn, marginLeft: 'auto' }, disabled: fbBusy,
            title: '复制版本、当前配置与最近 40 行脱敏日志，方便发给作者排查（不含 API Key 和你的电脑用户名）',
            onClick: async () => {
              setFbBusy(true); setFbMsg(''); setFbManualText('')
              try {
                const r = await call('feedbackInfo')
                if (!r?.ok || !r.text) { setFbMsg('获取反馈信息失败，请重试'); return }
                const copied = await copyTextSafe(r.text)
                if (copied) {
                  setFbMsg('✓ 已复制！直接粘贴到群里或意见区发给作者即可')
                  setTimeout(() => setFbMsg(''), 6000)
                } else {
                  setFbManualText(r.text)
                  setFbMsg('浏览器限制了自动复制，请在下方框里 Ctrl+A 全选后 Ctrl+C 复制')
                }
              } catch (e) { setFbMsg('获取失败：' + String(e?.message || e)) } finally { setFbBusy(false) }
            },
          }, fbBusy ? '正在整理…' : '📋 复制反馈信息'),
          h('button', { type: 'button', style: C.linkBtn || { ...C.btn, border: 'none', background: 'transparent' }, onClick: () => setShowAdvanced(!showAdvanced) },
            showAdvanced ? '▾ 收起高级设置' : '▸ 高级设置（接口、写入模式、多会话等，一般不用改）'),
        ),
        fbMsg ? h('div', { style: { ...C.muted, margin: '2px 0 6px' } }, fbMsg) : null,
        fbManualText ? h('textarea', { style: { ...C.input, width: '100%', minHeight: 120, marginBottom: 8 }, readOnly: true, value: fbManualText, onFocus: (e) => e.target.select() }) : null,

        showAdvanced ? h('div', { style: { marginTop: 10, borderTop: '1px solid rgba(128,128,128,0.2)', paddingTop: 8 } },
          h('div', { style: C.row },
            h(Field, { label: '写入模式' },
              h('select', { style: C.input, value: draft.writeMode, onChange: (e) => set('writeMode', e.target.value) },
                h('option', { value: 'snapshot' }, '滚动快照 HANDOFF.md + 归档日志（推荐）'),
                h('option', { value: 'append' }, '纯追加 summary.md（不改旧内容）'))),
            h(Field, { label: '多个会话写同一目录时' },
              h('select', { style: C.input, value: draft.multiSessionMode, onChange: (e) => set('multiSessionMode', e.target.value) },
                h('option', { value: 'separate' }, '各写各的快照文件（推荐）'),
                h('option', { value: 'sharedSection' }, '共享 HANDOFF.md，各写各的段落'))),
          ),
          h('div', { style: C.row },
            h(Field, { label: '摘要接口地址 baseURL（留空跟随当前模型）' },
              h('input', { style: { ...C.input, width: '100%' }, placeholder: '留空自动跟随当前会话后端', value: draft.summaryBaseURL, onChange: (e) => set('summaryBaseURL', e.target.value) })),
            h(Field, { label: '摘要模型名（留空跟随当前模型）' },
              h('input', { style: { ...C.input, width: '100%' }, placeholder: '留空自动跟随当前模型', value: draft.summaryModel, onChange: (e) => set('summaryModel', e.target.value) })),
          ),
          h('div', { style: C.row },
            h(Field, { label: '摘要 API Key（留空自动继承宿主 provider 认证）', hint: '当前认证：' + (cfg.summaryAuthMode || '继承 provider 认证') + (cfg.hasSummaryApiKey ? '（已保存手动 Key，不回显）' : '') },
              h('input', { style: { ...C.input, width: '100%' }, type: 'password', placeholder: cfg.hasSummaryApiKey ? '已保存（留空保持不变）' : '留空自动继承认证', value: draft.summaryApiKey || '', onChange: (e) => set('summaryApiKey', e.target.value) })),
            h(Field, { label: '图片策略' },
              h('select', { style: C.input, value: draft.summaryVision, onChange: (e) => set('summaryVision', e.target.value) },
                h('option', { value: 'auto' }, '优先带图理解，失败自动转纯文字'),
                h('option', { value: 'on' }, '强制带图'),
                h('option', { value: 'off' }, '不带图，只记路径'))),
          ),
          h('div', { style: C.row },
            h(Field, { label: '防抖动：最少新增消息条数' },
              h('input', { style: C.input, type: 'number', value: draft.minNewMessages, onChange: (e) => set('minNewMessages', e.target.value) })),
            h(Field, { label: '防抖动：最少新增 token 数' },
              h('input', { style: C.input, type: 'number', value: draft.minNewTokens, onChange: (e) => set('minNewTokens', e.target.value) })),
          ),
          h('div', { style: C.row },
            h(Field, { label: '归档日志保留份数（0 = 永久保留）' },
              h('input', { style: C.input, type: 'number', value: draft.logRetentionCount, onChange: (e) => set('logRetentionCount', e.target.value) })),
            h(Field, { label: '快照目标篇幅（字）' },
              h('input', { style: C.input, type: 'number', value: draft.targetChars, onChange: (e) => set('targetChars', e.target.value) })),
            h(Field, { label: '手动指定上下文窗口（0 = 自动探测真实值）' },
              h('input', { style: C.input, type: 'number', value: draft.contextWindowOverride, onChange: (e) => set('contextWindowOverride', e.target.value) })),
          ),
          h('div', { style: C.row },
            h(Field, { label: '摘要最大输出 token' },
              h('input', { style: C.input, type: 'number', value: draft.summaryMaxTokens, onChange: (e) => set('summaryMaxTokens', e.target.value) })),
            h(Field, { label: '摘要超时（毫秒）' },
              h('input', { style: C.input, type: 'number', value: draft.summaryTimeoutMs, onChange: (e) => set('summaryTimeoutMs', e.target.value) })),
          ),
          h('div', { style: C.row },
            h(Field, { label: '思考档位（如 low / none，留空不传）' },
              h('input', { style: C.input, value: draft.summaryReasoningEffort, onChange: (e) => set('summaryReasoningEffort', e.target.value) })),
            h(Field, { label: '单轮内提前检查（防一轮暴涨）' },
              h('select', { style: C.input, value: String(draft.checkOnStepEnd), onChange: (e) => set('checkOnStepEnd', e.target.value === 'true') },
                h('option', { value: 'true' }, '开启（推荐）'),
                h('option', { value: 'false' }, '只在整轮结束时检查'))),
          ),
          h('div', { style: C.row },
            h('button', { style: C.btnPrimary, disabled: busy, onClick: save }, '保存设置（含高级项）'),
            h('button', { style: C.btn, disabled: busy || testing, onClick: runTest }, '测试摘要接口连通'),
            testMsg ? h('span', { style: { ...C.muted, flex: '1 1 100%' } }, testMsg) : null,
          ),
        ) : null,
      )
    }

    // ── 设置页面板（settings.section） ──────────────────────────────────────
    function SettingsPanel(props) {
      const [data, setData] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      const [addPath, setAddPath] = useState('')
      const [showFolders, setShowFolders] = useState(false)
      const [logText, setLogText] = useState('')

      const refresh = useCallback(async () => {
        try {
          const r = await call('describe')
          if (r.ok) setData(r)
        } catch (e) {
          setMsg('读取状态失败（请确认 DSH 已重启加载本插件）：' + String(e?.message || e))
        }
      }, [])

      // 只在打开页面时拉取一次，不做定时覆盖，避免冲掉正在输入的表单
      useEffect(() => { void refresh() }, [refresh])

      const run = async (label, fn) => {
        setBusy(true)
        setMsg(label + '中…')
        try {
          const r = await fn()
          setMsg(r && r.ok === false ? ('失败：' + (r.error || '操作未完成')) : (r?.message || '操作完成'))
          await refresh()
        } catch (e) {
          setMsg('异常：' + String(e?.message || e))
        } finally {
          setBusy(false)
        }
      }


      return h(
        'div',
        { style: { maxWidth: 900, padding: '8px 4px' } },
        h('h2', { style: { margin: '0 0 6px', fontSize: 18 } }, '长期记忆管理'),
        h('div', { style: { ...C.muted, marginBottom: 10 } },
          '日常开关和选文件夹都在「输入框左下工具排的记忆胶囊」里完成；这里只调全局默认规则。未开启的会话完全不监控、不写文件。'),
        msg ? h('div', { style: { ...C.card, fontSize: 12 } }, msg) : null,

        h('div', { style: { ...C.card, padding: 14, overflow: 'hidden' } },
          h('div', { style: { fontSize: 14, fontWeight: 700, lineHeight: 1.5, marginBottom: 8 } },
            '专为解决本地模型上下文长度不够长，自动开启新对话并自动回忆'),
          h('div', { style: { fontSize: 13, lineHeight: 1.75, display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', null, h('b', null, '第 1 步 · 开开关：'), '回到聊天窗口，点亮输入框左下角的「🧠 记忆」胶囊。不选目录会自动用默认文件夹，也可以点旁边「目录 ▾」自己选。'),
            h('div', null, h('b', null, '第 2 步 · 正常聊：'), '插件在后台只读真实剩余 token（不往对话里塞提示词），快装满时自动把重要内容写进记忆文件夹。'),
            h('div', null, h('b', null, '第 3 步 · 自动接力：'), '下方「触发后怎么做」选「全自动交接」，快满时它会自动封存旧会话、开启新对话并自动回忆记忆接着干；等不及也可以手动点「一键交接」。'),
          ),
        ),

        h('div', { style: C.card },
          data?.config ? h(ConfigEditor, {
            key: JSON.stringify(data.config), // 保存/刷新后用已保存配置重建，平时不打扰输入
            cfg: data.config,
            sessionId: props?.sessionId,
            busy,
            onSave: (patch) => run('保存设置', () => call('save', { patch })),
          }) : h('div', null, '加载中…'),
        ),

        h('div', { style: C.card },
          h('div', { style: { ...C.row, alignItems: 'center' } },
            h('button', { type: 'button', style: { ...C.btn, border: 'none', background: 'transparent' }, onClick: () => setShowFolders(!showFolders) },
              (showFolders ? '▾ ' : '▸ ') + '已登记的文件夹与运行日志（共 ' + (data?.folders || []).length + ' 个目录）'),
          ),
          showFolders ? h('div', { style: { marginTop: 6 } },
            h('div', { style: C.row },
              h('input', { style: { ...C.input, flex: '1 1 300px' }, placeholder: '输入已有文件夹的完整路径', value: addPath, onChange: (e) => setAddPath(e.target.value) }),
              h('button', { style: C.btn, disabled: busy || !addPath.trim(), onClick: () => run('添加', () => call('addFolder', { dir: addPath })).then(() => setAddPath('')) }, '添加已有目录'),
              h('button', {
                style: C.btn, disabled: busy,
                onClick: async () => { const dir = await pickNativeDirectory(); if (dir) await run('添加', () => call('addFolder', { dir })) },
              }, '从电脑里选目录添加'),
            ),
            (data?.folders || []).map((f) =>
              h('div', { key: f.dir, style: { ...C.row, fontSize: 12, borderTop: '1px solid rgba(128,128,128,0.15)', paddingTop: 6, marginBottom: 4 } },
                h('span', { style: { flex: 1, wordBreak: 'break-all' } }, f.dir + (f.exists ? '' : '（目录不存在）')),
                h('span', { style: C.muted }, (f.snapshots || []).length + ' 个快照'),
                h('button', { style: C.btn, disabled: busy, title: '只从本列表移除，不删除硬盘文件', onClick: () => run('移除登记', () => call('removeFolder', { dir: f.dir })) }, '从列表移除'),
              )),
            h('div', { style: { marginTop: 8 } },
              h('button', {
                style: C.btn,
                onClick: async () => { const r = await call('logTail'); setLogText(r.text || '') },
              }, '加载最近运行日志'),
              h('pre', { style: C.pre }, logText || '点击上方按钮查看插件运行日志'),
            ),
          ) : null,
        ),
      )
    }

    // ── 原生风格胶囊开关 + 工作区式目录选择（conversation.input.left） ──────────
    const pillCss = [
      '.dmm-wrap{display:inline-flex;align-items:center;gap:4px;flex-shrink:0;font-family:inherit}',
      '.dmm-pill{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);',
      'background-color:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:13px;font-weight:500;line-height:20px;',
      'cursor:pointer;white-space:nowrap;user-select:none;transition:background-color .1s ease,opacity .14s ease}',
      '@media (hover:hover){.dmm-pill:hover:not([disabled]){background-color:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}}',
      '.dmm-pill:active{transform:translateY(.5px)}',
      '.dmm-pill:focus-visible,.dmm-folder-pill:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 45%,transparent);outline-offset:1px}',
      '.dmm-pill[data-state="on"]{color:var(--dsw-alias-label-primary,#1f2937)}',
      '.dmm-pill[data-busy="1"]{opacity:.65;cursor:progress}',
      '.dmm-pill[disabled]{cursor:not-allowed;opacity:.5}',
      '.dmm-dot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-state-idle-primary,#9ca3af);transition:background-color .18s ease,box-shadow .18s ease}',
      '.dmm-pill[data-state="on"] .dmm-dot{background:var(--dsw-alias-state-success-primary,#16a34a);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 22%,transparent)}',
      '.dmm-pill[data-state="warn"] .dmm-dot{background:var(--dsw-alias-state-warn-primary,#d97706);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 20%,transparent)}',
      '.dmm-icon{width:14px;height:14px;flex:none;display:block}',
      '.dmm-folder-pill{display:inline-flex;align-items:center;gap:5px;max-width:210px;height:28px;padding:0 10px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,transparent);',
      'color:var(--dsw-alias-label-primary,#1f2937);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .1s ease}',
      '@media (hover:hover){.dmm-folder-pill:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}}',
      '.dmm-folder-label{overflow:hidden;text-overflow:ellipsis;max-width:145px}',
      '.dmm-gate-badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;background:#fff7ed;color:#c2410c;font-size:11px;font-weight:600;line-height:1;white-space:nowrap;flex-shrink:0;border:1px solid rgba(234,88,12,.35)}',
      '.dmm-saved-badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;background:#ecfdf5;color:#15803d;font-size:11px;font-weight:600;line-height:1;white-space:nowrap;flex-shrink:0;border:1px solid rgba(22,163,74,.28);transition:opacity .2s ease}',
      '.dmm-pop{box-sizing:border-box;width:348px;max-width:calc(100vw - 16px);max-height:min(480px,calc(100vh - 110px));overflow-y:auto;',
      '--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#f8fafc;--dsw-alias-bg-layer-2:#ffffff;',
      '--dsw-alias-label-primary:#1e293b;--dsw-alias-label-secondary:#475569;--dsw-alias-interactive-bg-hover:#f1f5f9;',
      '--dsw-alias-border-l1:#e2e8f0;--dsw-alias-border-l2:#cbd5e1;--dsw-alias-brand-primary:#2563eb;--dsw-alias-button-primary-fill:#2563eb;--dsw-alias-label-on-color:#ffffff;',
      'background-color:#ffffff;background-image:linear-gradient(var(--dsw-alias-bg-layer-2),var(--dsw-alias-bg-layer-2));color:#1e293b;',
      'border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.2);padding:10px;font-size:12px;line-height:1.5;text-align:left}',
      '.dmm-pop .dmm-input::placeholder{color:#64748b}',
      '.dmm-pop-title{display:flex;align-items:center;justify-content:space-between;font-weight:600;font-size:13px;margin:2px 2px 8px}',
      '.dmm-list{max-height:190px;overflow-y:auto;display:flex;flex-direction:column;gap:2px;margin-bottom:6px}',
      '.dmm-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:none;border-radius:7px;background:transparent;',
      'color:var(--dsw-alias-label-primary,#1f2937);font:inherit;font-size:12px;text-align:left;cursor:pointer;box-sizing:border-box}',
      '@media (hover:hover){.dmm-item:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}}',
      '.dmm-item[data-active="1"]{background-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 10%,transparent)}',
      '.dmm-name{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}',
      '.dmm-sub{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dmm-input{box-sizing:border-box;width:100%;height:30px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));',
      'background:var(--dsw-alias-bg-base,#ffffff);color:var(--dsw-alias-label-primary,#1f2937);font:inherit;font-size:12px;outline:none}',
      '.dmm-input:focus{border-color:var(--dsw-alias-brand-primary,#3b82f6)}',
      '.dmm-btn{display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 10px;border-radius:6px;font:inherit;font-size:12px;font-weight:500;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,#1f2937);cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dmm-btn:hover:not([disabled]){background-color:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}}',
      '.dmm-btn[disabled]{opacity:.5;cursor:not-allowed}',
      '.dmm-btn-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#3b82f6));color:var(--dsw-alias-label-on-color,#ffffff)}',
      '.dmm-row{display:flex;align-items:center;gap:6px;margin-bottom:6px}',
      '.dmm-divider{height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.18));margin:8px 0}',
      '.dmm-link-btn{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;cursor:pointer;padding:4px 2px;text-align:left;width:100%}',
      '.dmm-muted{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);word-break:break-all}',
    ].join('')

    function ensurePillStyle() {
      try {
        if (typeof document === 'undefined' || document.getElementById('dmm-pill-style')) return
        const st = document.createElement('style')
        st.id = 'dmm-pill-style'
        st.textContent = pillCss
        document.head.appendChild(st)
      } catch {
        // ignore
      }
    }

    function brainSvg() {
      return h('svg', { className: 'dmm-icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z' }),
        h('path', { d: 'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z' }),
        h('path', { d: 'M12 5v13' }),
      )
    }

    function folderSvg() {
      return h('svg', { style: { width: 13, height: 13, flex: 'none' }, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }),
      )
    }

    function MemoryPill(props) {
      const sessionId = String(props?.sessionId || props?.session?.sessionId || props?.session?.id || '')
      const [data, setData] = useState(null)
      const [open, setOpen] = useState(false)
      const [pos, setPos] = useState({ top: 100, left: 100 })
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [customDir, setCustomDir] = useState('')
      const [showManualPath, setShowManualPath] = useState(false)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [confirmHandoff, setConfirmHandoff] = useState(false)
      const [savedFlash, setSavedFlash] = useState(false)
      const seenFlushRef = useRef(null)
      const flashTimerRef = useRef(null)
      const anchorRef = useRef(null)
      const popRef = useRef(null)
      const enabled = !!(data?.session?.binding && data.session.binding.enabled && !data.session.binding.handedOff)

      const refresh = useCallback(async () => {
        if (!sessionId) return null
        try {
          const r = await call('describe', { sessionId })
          if (r && r.ok) {
            setData(r)
            const fat = Number(r?.session?.binding?.lastFlushAt || 0)
            if (seenFlushRef.current === null) seenFlushRef.current = fat
            else if (fat > seenFlushRef.current) {
              seenFlushRef.current = fat
              setSavedFlash(true)
              if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
              flashTimerRef.current = setTimeout(() => setSavedFlash(false), 9000)
            }
          }
          return r
        } catch {
          return null
        }
      }, [sessionId])

      useEffect(() => {
        ensurePillStyle()
        seenFlushRef.current = null
        setSavedFlash(false)
        if (sessionId) void refresh()
      }, [sessionId, refresh])

      // 仅在开关开启且浮层未展开时低频轮询，用于后台自动落盘后亮出「刚记好」提示；关闭开关零轮询
      useEffect(() => {
        if (!enabled || open) return undefined
        const t = setInterval(() => { void refresh() }, 8000)
        return () => clearInterval(t)
      }, [enabled, open, refresh])

      useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current) }, [])

      useEffect(() => {
        if (!open) return undefined
        void refresh()
        const t = setInterval(() => void refresh(), 10000)
        return () => clearInterval(t)
      }, [open, refresh])

      useEffect(() => {
        if (!open) return undefined
        const onDocDown = (e) => {
          const t = e.target
          if (popRef.current && popRef.current.contains(t)) return
          if (anchorRef.current && anchorRef.current.contains(t)) return
          setOpen(false)
        }
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
        const onResize = () => setOpen(false)
        document.addEventListener('mousedown', onDocDown, true)
        document.addEventListener('keydown', onKey)
        window.addEventListener('resize', onResize)
        return () => {
          document.removeEventListener('mousedown', onDocDown, true)
          document.removeEventListener('keydown', onKey)
          window.removeEventListener('resize', onResize)
        }
      }, [open])

      useLayoutEffect(() => {
        if (!open || !anchorRef.current) return
        const r = anchorRef.current.getBoundingClientRect()
        const hPop = (popRef.current && popRef.current.offsetHeight) || 340
        const width = 348
        const left = Math.min(Math.max(8, r.left), Math.max(8, (window.innerWidth || 1280) - width - 12))
        const topAbove = r.top - hPop - 8
        const top = topAbove >= 8 ? topAbove : Math.min((window.innerHeight || 800) - hPop - 12, r.bottom + 6)
        setPos({ top: Math.max(8, top), left })
      }, [open, data?.session?.binding?.folderDir, showAdvanced])

      if (!sessionId) return null

      const s = data?.session
      const b = s?.binding
      const handedOff = !!(b && b.handedOff)
      const activeList = (data?.folders || []).filter((f) => f.exists !== false)

      const act = async (label, fn, closeAfter = false) => {
        if (busy) return null
        setBusy(true)
        setMsg(label + '中…')
        try {
          const r = await fn()
          if (r?.error) setMsg('⚠ ' + r.error)
          else setMsg(r?.message || (label === '落盘' ? `落盘完成：${r?.writtenPath || ''}` : label + '成功'))
          await refresh()
          if (closeAfter && !r?.error) setOpen(false)
          return r
        } catch (e) {
          setMsg('操作失败：' + String(e?.message || e))
          return null
        } finally {
          setBusy(false)
          setConfirmHandoff(false)
        }
      }

      const toggleSwitch = async () => {
        if (busy) return
        if (enabled) {
          await act('关闭记忆保护', () => call('bind', { sessionId, enabled: false }), true)
          return
        }
        const cachedDir = typeof localStorage !== 'undefined' ? localStorage.getItem('dcb:lastFolder') : ''
        const lastDir = b?.folderDir || cachedDir || ''
        const stillExists = lastDir && activeList.some((f) => String(f.dir).toLowerCase() === String(lastDir).toLowerCase())
        // 未选过目录或上次目录已被删除时，自动创建并绑定默认「记忆文件夹（默认创建）」
        const r = await act('开启记忆保护', () => call('bind', { sessionId, enabled: true, ...(stillExists ? { folderDir: lastDir } : {}) }), true)
        if (r && !r.error) {
          const used = r?.session?.binding?.folderDir || r?.folderDir || ''
          if (used) { try { localStorage.setItem('dcb:lastFolder', used) } catch {} }
        }
        if (r?.error) setOpen(true)
      }

      const chooseFolder = (dir) => act('绑定文件夹', () => call('bind', { sessionId, enabled: true, folderDir: dir }), true).then((r) => {
        if (r && !r.error) { try { localStorage.setItem('dcb:lastFolder', dir) } catch {} }
      })

      const state = handedOff ? 'warn' : enabled ? 'on' : 'off'
      const folderLabel = enabled && b?.folderDir ? basename(b.folderDir) : '选择记忆文件夹'

      const popoverEl = open ? (
        h('div', { ref: popRef, className: 'dmm-pop', style: { position: 'fixed', top: pos.top + 'px', left: pos.left + 'px', zIndex: 2000 }, onMouseDown: (e) => e.stopPropagation() },
          h('div', { className: 'dmm-pop-title' },
            h('span', null, '长期记忆保护'),
            h('button', { type: 'button', className: 'dmm-link-btn', style: { width: 'auto', padding: '0 4px' }, onClick: () => setOpen(false) }, '✕'),
          ),

          b?.handedOff
            ? h('div', { className: 'dmm-muted', style: { marginBottom: 8 } }, '本会话已交接封存' + (b.handoffToSessionId ? '（新会话已自动续接）' : '') + '。如需继续保护本会话可重新开启。')
            : null,

          h('div', { className: 'dmm-muted', style: { margin: '0 2px 5px' } }, enabled ? '当前绑定目录（点击列表可切换）' : '选择本次会话要用的记忆目录'),
          h('div', { className: 'dmm-muted', style: { margin: '0 2px 5px' } }, '不手动选目录直接开开关时，会自动使用「记忆文件夹（默认创建）」。'),
          h('div', { className: 'dmm-list' },
            activeList.length === 0 ? h('div', { className: 'dmm-muted', style: { padding: '6px 4px' } }, '暂无已登记的记忆目录，点下方「从电脑里选文件夹…」即可添加。') : null,
            activeList.map((f) => h('button', {
              key: f.dir, type: 'button', className: 'dmm-item', 'data-active': b?.folderDir === f.dir ? '1' : '0',
              disabled: busy, title: f.dir, onClick: () => chooseFolder(f.dir),
            },
              h('span', { style: { width: 14, flex: 'none' } }, b?.folderDir === f.dir ? '✓' : ''),
              h('span', { style: { flex: 1, minWidth: 0 } },
                h('div', { className: 'dmm-name' }, basename(f.dir)),
                h('div', { className: 'dmm-sub' }, f.dir),
              ),
            )),
          ),

          b?.lastHardGateBlockAt
            ? h('div', { style: { margin: '6px 2px', padding: '7px 9px', borderRadius: 6, background: '#fff7ed', color: '#c2410c', fontSize: 12, lineHeight: 1.5 } },
                '⚠ 已保护拦停：上下文剩余约 ' + fmtTokens(b.lastHardGateRemaining) + '，插件已在请求前保存记忆并拦截超窗请求（避免 400 报错）。请在下方「状态与手动操作」里点「一键交接」换新会话继续。')
            : null,
          b?.lastFlushAt ? h('div', { className: 'dmm-muted', style: { margin: '4px 2px 0' } }, '上次落盘成功：' + new Date(b.lastFlushAt).toLocaleString('zh-CN', { hour12: false })) : null,
          h('div', { className: 'dmm-divider' }),
          h('button', {
            type: 'button', className: 'dmm-btn dmm-btn-primary', style: { width: '100%', height: 30, marginBottom: 4 }, disabled: busy,
            onClick: async () => {
              const dir = await pickNativeDirectory()
              if (dir) { setMsg(''); await chooseFolder(dir) }
              else setMsg('未选择目录（如果窗口没弹出，可展开下方「手动输入路径」）')
            },
          }, '从电脑里选文件夹…'),
          h('div', { className: 'dmm-muted', style: { margin: '0 2px 4px' } }, '会弹出 Windows 选文件夹窗口，里面也能直接点“新建文件夹”。'),
          h('button', { type: 'button', className: 'dmm-link-btn', onClick: () => setShowManualPath(!showManualPath) },
            showManualPath ? '▾ 收起手动输入路径' : '▸ 手动输入路径（一般不用）'),
          showManualPath ? h('div', { className: 'dmm-row', style: { marginTop: 4 } },
            h('input', { className: 'dmm-input', placeholder: '粘贴文件夹完整路径', value: customDir, disabled: busy, onChange: (e) => setCustomDir(e.target.value) }),
            h('button', { type: 'button', className: 'dmm-btn', disabled: busy, onClick: () => { if (customDir.trim()) chooseFolder(customDir.trim()); else setMsg('请填写文件夹路径') } }, '选择'),
          ) : null,

          h('div', { className: 'dmm-divider' }),
          h('button', { type: 'button', className: 'dmm-link-btn', onClick: () => setShowAdvanced(!showAdvanced) },
            showAdvanced ? '▾ 收起状态与操作' : '▸ 状态与手动操作'),

          showAdvanced ? h('div', { style: { marginTop: 4 } },
            s ? h('div', { className: 'dmm-muted', style: { marginBottom: 6 } },
              (s.contextWindow > 0 ? `窗口 ${fmtTokens(s.contextWindow)}（${s.windowSource || '自动探测'}）` : '窗口 未获取到真实值（不自动触发）') + ` · 已用 ${fmtTokens(s.inputTokens)} · 余量阈值 ${fmtTokens(s.threshold)}`) : null,
            h('div', { className: 'dmm-row' },
              h('button', { type: 'button', className: 'dmm-btn', disabled: busy || handedOff, onClick: () => act('封存记忆', () => call('flushNow', { sessionId })) }, '立马封存记忆'),
              (b?.targetSnapshots || []).length > 0
                ? h('button', { type: 'button', className: 'dmm-btn', disabled: busy, onClick: () => act('发送读取指令', () => call('resume', { sessionId, snapshotPath: b.targetSnapshots[0] })) }, '读取记忆')
                : null,
              enabled ? h('button', {
                type: 'button', className: 'dmm-btn', disabled: busy,
                style: confirmHandoff ? { color: '#d97706', borderColor: '#d97706' } : undefined,
                onClick: () => {
                  if (!confirmHandoff) { setConfirmHandoff(true); setMsg('再次点击「确认交接」将封存本会话并自动开新会话续接'); return }
                  void act('一键交接', () => call('handoffNow', { sessionId }))
                },
              }, confirmHandoff ? '确认交接' : '一键交接') : null,
            ),
            enabled ? h('button', { type: 'button', className: 'dmm-btn', disabled: busy, style: { width: '100%' }, onClick: () => act('关闭记忆保护', () => call('bind', { sessionId, enabled: false }), true) }, '关闭本会话记忆保护') : null,
          ) : null,

          msg ? h('div', { className: 'dmm-muted', style: { marginTop: 6 } }, msg) : null,
        )
      ) : null

      let portal = popoverEl
      if (popoverEl && typeof document !== 'undefined') {
        try {
          const rd = require('react-dom')
          if (rd && typeof rd.createPortal === 'function') portal = rd.createPortal(popoverEl, document.body)
        } catch {
          // fallback to inline render (position fixed still works)
        }
      }

      return h(
        'span',
        { ref: anchorRef, className: 'dmm-wrap' },
        h('button', {
          type: 'button',
          className: 'dmm-pill',
          'data-state': state,
          'data-busy': busy ? '1' : '0',
          role: 'switch',
          'aria-checked': enabled ? 'true' : 'false',
          'aria-label': '记忆保护开关',
          title: handedOff ? '本会话已交接封存' : enabled ? '记忆保护已开启（点击关闭）' : '开启记忆保护：自动落盘长期记忆，上下文满了可交接新会话',
          disabled: busy,
          onClick: toggleSwitch,
        },
          h('span', { className: 'dmm-dot' }),
          brainSvg(),
          h('span', { className: 'dmm-label' }, '记忆'),
        ),
        enabled ? h('button', {
          type: 'button',
          className: 'dmm-folder-pill',
          'aria-label': '选择记忆文件夹',
          title: b?.folderDir ? ('当前记忆目录：' + b.folderDir + '（点击切换）') : '选择记忆文件夹',
          onClick: () => { if (!open && b?.lastHardGateBlockAt) setShowAdvanced(true); setOpen(!open) },
        },
          folderSvg(),
          h('span', { className: 'dmm-folder-label' }, folderLabel),
          h('span', { style: { fontSize: 10, opacity: 0.7 } }, '▾'),
        ) : null,
        enabled && b?.lastHardGateBlockAt ? h('span', {
          className: 'dmm-gate-badge',
          title: '上下文接近模型硬上限，插件已拦截超窗请求，记忆已保存。点目录胶囊→一键交接换新会话。',
        }, '⚠ 已保护拦停') : null,
        savedFlash ? h('span', {
          className: 'dmm-saved-badge',
          title: b?.lastFlushAt ? ('记忆已于 ' + new Date(b.lastFlushAt).toLocaleTimeString('zh-CN', { hour12: false }) + ' 写入磁盘') : '记忆已写入磁盘',
        }, '✓ 刚记好') : null,
        portal,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        clientCtx = ctx
        try {
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              { name: 'settings.section', id: 'dsh-context-baton', order: 90, label: '长期记忆管理' },
              SettingsPanel,
            ),
          )
        } catch (err) {
          if (typeof console !== 'undefined') console.warn('[dsh-context-baton] settings.section 注册失败', err)
        }
        try {
          ctx.slots.inject('conversation.input.left', () =>
            ctx.slots.register(
              { name: 'conversation.input.left', id: 'context-baton.pill', order: 26 },
              MemoryPill,
            ),
          )
        } catch (err) {
          if (typeof console !== 'undefined') console.warn('[dsh-context-baton] conversation.input.left 注册失败', err)
        }
      },
    }
  },
}

if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
  window.__ModuleLoader__.load(MODULE_SPEC)
} else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
  console.warn('[dsh-context-baton] window.__ModuleLoader__ 不可用，客户端面板未挂载')
}
