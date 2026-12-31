/**
 * dsh-context-baton — DSH 长期记忆管理器（宿主半边）
 *
 * 设计红线：
 *  - 绝不向主对话注入任何提示词或上下文（不挂 system-prompt/assemble、不改 messages）。
 *  - 未激活（未在输入栏开启并绑定文件夹）的会话完全不监控、不读写文件、不干预。
 *  - 监控水位只读会话事件里已有的 inputTokens；分母（窗口）优先直连 LM Studio / Basalt 查实际加载值。
 *  - 摘要独立短上下文调用 OpenAI 兼容接口，与主对话完全隔离；所有落盘异步执行，异常只记插件日志。
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { mergeConfig, getDefaults, DEFAULT_MEMORY_FOLDER_NAME } from './config.js'
import { createStore } from './store.js'
import { createWindowProber, listRemoteModels, toApiBase, isLocalHost, contextTokensOf } from './window-probe.js'
import { callMemorySummary, testSummaryConnection, callChatCompletionDetailed, redactSecrets } from './summary.js'
import { shouldAutoHandoff, executeHandoff } from './handoff.js'
import { createWriter, createMemoryFolder, addExistingFolder, listSnapshots, ensureMemoryStructure } from './writer.js'
import { shortIdOf, isRealUserEvent, extractMessageItems, maxSeqOf, fitTranscriptToBudget, formatTranscript } from './slice.js'
import { buildSummarySystemPrompt, buildSummaryUserPrompt, buildResumeMessage } from './prompts.js'

export const name = 'dsh-context-baton'

export function resolveStateDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir)
  const home = process.env.USERPROFILE || os.homedir()
  return path.join(home, '.dsh', 'storages', 'dsh-context-baton')
}

function extOfMedia(mediaType) {
  switch (String(mediaType || '').toLowerCase()) {
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    case 'image/gif':
      return '.gif'
    default:
      return '.png'
  }
}

function safeNum(n, fallback = 0) {
  const v = Number(n)
  return Number.isFinite(v) ? v : fallback
}

export function apply(ctx, ymlConfig = {}) {
  const stateDir = resolveStateDir(ymlConfig?.stateDir)
  const store = createStore(stateDir)
  const prober = createWindowProber()
  const writer = createWriter()

  let cfg = mergeConfig(ymlConfig, store.getSettingsOverrides())

  const recentLogs = []
  const logPath = path.join(stateDir, 'plugin.log')

  function report(level, message) {
    const line = `[${new Date().toISOString()}] [${level}] ${redactSecrets(message)}`
    recentLogs.push(line)
    if (recentLogs.length > 150) recentLogs.splice(0, recentLogs.length - 150)
    try {
      fsp.appendFile(logPath, line + '\n', 'utf8').catch(() => undefined)
    } catch {
      // ignore
    }
    try {
      const logger = ctx.get('logger')
      if (logger && typeof logger[level] === 'function') logger[level](`[dsh-context-baton] ${message}`)
      else if (typeof ctx.logger === 'function') ctx.logger(name)?.[level]?.(message)
    } catch {
      // ignore
    }
  }

  report('info', '插件启动，默认零介入；开启状态会话数：' + store.listBindings().filter((b) => b.enabled).length)

  function getConfig() {
    return cfg
  }

  function defaultMemoryFolderDir() {
    return path.join(cfg.defaultParentDir || getDefaults().defaultParentDir, DEFAULT_MEMORY_FOLDER_NAME)
  }

  async function ensureDefaultFolderRegistered() {
    const parent = cfg.defaultParentDir || getDefaults().defaultParentDir
    const res = await createMemoryFolder(parent, DEFAULT_MEMORY_FOLDER_NAME)
    await store.addFolder(res.dir)
    return res
  }

  // 启动时非阻塞确保默认记忆文件夹「记忆文件夹（默认创建）」已存在并登记到下拉候选
  if (ymlConfig?.autoCreateDefaultFolder !== false) {
    void ensureDefaultFolderRegistered()
      .then((res) => report('info', '默认记忆文件夹已就绪：' + res.dir))
      .catch((err) => report('warn', '自动创建默认记忆文件夹失败（不影响手动选择目录）：' + String(err?.message || err)))
  }

  async function updateSettings(patch) {
    const allowed = patch && typeof patch === 'object' ? patch : {}
    await store.saveSettingsOverrides(allowed)
    cfg = mergeConfig(ymlConfig, store.getSettingsOverrides())
    return cfg
  }

  // ── 宿主内鉴权继承（Key 只在进程内存里用，绝不返回前端、不写日志、不落盘） ──
  // 全局模型调用串行队列：保证本地 GPU 同一时刻最多只有 1 个插件发起的模型请求。
  let modelQueueTail = Promise.resolve()
  function withModelQueue(fn) {
    const next = modelQueueTail.catch(() => undefined).then(fn)
    modelQueueTail = next.catch(() => undefined)
    return next
  }

  let llmProviderCache = { at: 0, list: [], defaultProvider: '', defaultModel: '' }
  async function readLlmProviderProfiles(force = false) {
    const now = Date.now()
    if (!force && now - llmProviderCache.at < 20000) return llmProviderCache.list
    let list = []
    let defaultProvider = ''
    let defaultModel = ''
    try {
      const settings = ctx.get('settings')
      const rows = (await Promise.resolve(settings?.describe?.())) || []
      const defRow = Array.isArray(rows) ? (rows.find((r) => r?.ns === 'agent-default-model') || rows.find((r) => r?.value && typeof r.value.provider === 'string' && typeof r.value.model === 'string')) : null
      if (defRow?.value) { defaultProvider = String(defRow.value.provider || ''); defaultModel = String(defRow.value.model || '') }
      const row = Array.isArray(rows) ? rows.find((r) => r?.ns === 'llm-pi-ai') : null
      const providers = row?.value?.providers
      if (providers && typeof providers === 'object') {
        for (const [id, profile] of Object.entries(providers)) {
          if (!profile || typeof profile !== 'object') continue
          list.push({
            id,
            baseURL: String(profile.baseURL || '').trim(),
            headers: profile.headers && typeof profile.headers === 'object' ? { ...profile.headers } : {},
            apiKeyEnv: typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : '',
          })
        }
      }
    } catch {
      // settings 服务不可用时走空列表，不影响显式配置
    }
    llmProviderCache = { at: now, list, defaultProvider, defaultModel }
    return list
  }

  async function getDefaultModelRoute() {
    const list = await readLlmProviderProfiles()
    const prov = llmProviderCache.defaultProvider || ''
    const model = llmProviderCache.defaultModel || ''
    const baseURL = prov ? (list.find((p) => p.id === prov)?.baseURL || '') : ''
    return { provider: prov, model, baseURL }
  }

  function normApiUrl(u) {
    return String(u || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '').toLowerCase()
  }

  async function resolveAuthHeaders({ baseURL = '', providerId = '', explicitApiKey = '' } = {}) {
    const list = await readLlmProviderProfiles()
    const targetNorm = normApiUrl(baseURL)
    let matched =
      (providerId ? list.find((p) => p.id === providerId && (!targetNorm || !p.baseURL || normApiUrl(p.baseURL) === targetNorm)) : null) ||
      (targetNorm ? list.find((p) => p.baseURL && normApiUrl(p.baseURL) === targetNorm) : null) ||
      (providerId ? list.find((p) => p.id === providerId) : null) ||
      (!targetNorm ? list.find((p) => p.baseURL && /127\.0\.0\.1|localhost/i.test(p.baseURL)) : null)

    const headers = {}
    if (matched) {
      for (const [k, v] of Object.entries(matched.headers || {})) {
        if (typeof v !== 'string' || !v) continue
        if (/^(host|content-length)$/i.test(k)) continue
        headers[k] = v
      }
    }

    const hasAuthHeader = () => Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')

    if (explicitApiKey && String(explicitApiKey).trim()) {
      headers.Authorization = 'Bearer ' + String(explicitApiKey).trim()
    } else if (!hasAuthHeader() && matched?.apiKeyEnv) {
      const ref = matched.apiKeyEnv
      let value = ''
      try {
        const credSvc = ctx.get('credentials')
        if (credSvc && typeof credSvc.resolve === 'function') {
          const hit = await credSvc.resolve(ref)
          if (hit && typeof hit.value === 'string') value = hit.value.trim()
        }
      } catch {
        // fallback env below
      }
      if (!value) {
        try {
          const envVal = process.env[ref]
          if (typeof envVal === 'string') value = envVal.trim()
        } catch {
          // ignore
        }
      }
      if (value) headers.Authorization = 'Bearer ' + value
    }

    return { headers, providerId: matched?.id || '', hasAuth: hasAuthHeader() }
  }


  // ── 会话运行时观测缓存（纯内存，用于监控水位与窗口） ─────────────────────
  // sessionId -> { inputTokens, provider, model, contextWindow, baseURL, maxSeq, title, lastModelKey }
  const runtimeInfo = new Map()

  function infoOf(sessionId) {
    if (!runtimeInfo.has(sessionId)) {
      runtimeInfo.set(sessionId, { inputTokens: 0, provider: '', model: '', contextWindow: 0, baseURL: '', maxSeq: 0, title: '', lastModelKey: '' })
    }
    return runtimeInfo.get(sessionId)
  }

  // providerId -> baseURL 映射缓存（来自 DSH 的 llm 服务）
  let providerBaseCache = { at: 0, map: new Map() }

  function getProviderEntry(providerId) {
    const now = Date.now()
    if (now - providerBaseCache.at > 60000) {
      const map = new Map()
      try {
        const entries = ctx.get('llm')?.listConfigurableProviders?.() || []
        for (const e of entries) {
          const id = e?.provider || e?.id
          const url = e?.baseURL || e?.defaultBaseURL || e?.baseUrl
          if (id && typeof url === 'string' && url) {
            const rawHeaders = e?.headers && typeof e.headers === 'object' ? e.headers : {}
            const auth = rawHeaders.Authorization || rawHeaders.authorization
            map.set(id, { baseURL: url, headers: auth ? { Authorization: String(auth) } : {} })
          }
        }
      } catch {
        // ignore
      }
      providerBaseCache = { at: now, map }
    }
    return providerBaseCache.map.get(providerId) || null
  }

  function getProviderBaseURL(providerId) {
    return getProviderEntry(providerId)?.baseURL || ''
  }

  function findLiveSession(sessionId) {
    try {
      const s = ctx.get('sessions')?.get?.(sessionId)
      if (s) return s
    } catch {
      // ignore
    }
    try {
      return ctx.get('agents')?.get?.(sessionId)?.session || null
    } catch {
      return null
    }
  }

  function findLiveAgent(sessionId) {
    try {
      return ctx.get('agents')?.get?.(sessionId) || null
    } catch {
      return null
    }
  }

  function refreshSessionModelFromLive(sessionId) {
    const info = infoOf(sessionId)
    const agent = findLiveAgent(sessionId)
    const session = findLiveSession(sessionId)
    try {
      const cur = agent?.model?.current?.()
      if (cur?.provider || cur?.model) {
        info.provider = cur.provider || info.provider
        info.model = cur.model || info.model
      }
    } catch {
      // ignore
    }
    try {
      const cfgHdr = session?.requestHeader?.()?.config
      if (cfgHdr?.provider) info.provider = cfgHdr.provider
      if (cfgHdr?.model) info.model = cfgHdr.model
    } catch {
      // ignore
    }
    if (session?.header?.agentPreset) info.agentPreset = session.header.agentPreset
    if (session?.header?.cwd) info.cwd = session.header.cwd
    const providerBase = getProviderBaseURL(info.provider)
    if (providerBase) info.baseURL = providerBase
    // 刚重启或首次绑定时，从本地会话事件回放最近用量与窗口，避免显示“已用 0”（纯本地读取，不调用模型）
    if (!info.seededFromHistory && session && typeof session.readEvents === 'function') {
      info.seededFromHistory = true
      try {
        const seq = Number(session.seq) || 0
        const evs = session.readEvents(Math.max(0, seq - 80), seq) || []
        for (let i = evs.length - 1; i >= 0; i--) {
          const ev = evs[i]
          if (!ev) continue
          if (!info.inputTokens && ev.type === 'assistant/message') {
            const ct = contextTokensOf(ev.data?.usage)
            if (ct > 0) info.inputTokens = ct
          }
          if (!info.contextWindow && ev.type === 'request/context' && typeof ev.data?.contextWindow === 'number') {
            info.contextWindow = ev.data.contextWindow
          }
          if (!info.provider && ev.type === 'request/context' && ev.data?.provider) info.provider = String(ev.data.provider)
          if (!info.model && ev.type === 'request/context' && ev.data?.model) info.model = String(ev.data.model)
        }
      } catch {
        // ignore 回放失败不影响正常监控
      }
    }
    return info
  }

  async function resolveMainWindow(sessionId, force = false) {
    if (cfg.contextWindowOverride > 0) {
      return { contextWindow: cfg.contextWindowOverride, source: '设置手动覆盖', detail: 'contextWindowOverride' }
    }
    const info = refreshSessionModelFromLive(sessionId)
    const modelKey = `${info.provider}/${info.model}`
    if (force || (info.lastModelKey && info.lastModelKey !== modelKey)) {
      prober.clearCache()
    }
    info.lastModelKey = modelKey

    // 优先直连推理软件（LM Studio / Basalt / llama.cpp）
    // 当 llm.listConfigurableProviders 不含 baseURL 时，从 settings（llm-pi-ai）与默认模型路由补齐真实地址
    if (!info.provider || !info.baseURL) {
      const profiles = await readLlmProviderProfiles().catch(() => [])
      const hit = info.provider ? profiles.find((p) => p.id === info.provider && p.baseURL) : null
      if (hit) info.baseURL = hit.baseURL
      if (!info.baseURL) {
        const defRoute = await getDefaultModelRoute().catch(() => null)
        if (defRoute?.baseURL) {
          if (!info.provider) info.provider = defRoute.provider || ''
          if (!info.model) info.model = defRoute.model || ''
          info.baseURL = defRoute.baseURL
        }
      }
    }
    let baseURL = info.baseURL
    if (!baseURL && info.provider && /lmstudio/i.test(info.provider)) {
      baseURL = 'http://127.0.0.1:1234/v1'
    }
    if (baseURL) {
      const auth = await resolveAuthHeaders({ baseURL, providerId: info.provider }).catch(() => ({ headers: {} }))
      const probeHeaders = Object.keys(auth.headers).length ? auth.headers : (getProviderEntry(info.provider)?.headers || {})
      const probed = await prober.probeBackend({ baseURL, model: info.model, headers: probeHeaders })
      if (probed?.contextWindow > 0) {
        info.baseURL = baseURL
        return { ...probed, baseURL, model: info.model }
      }
    }
    // 回退到 DSH 自己解析的 request/context contextWindow
    if (info.contextWindow > 0) {
      return { contextWindow: info.contextWindow, source: 'DSH 路由配置 contextWindow', detail: 'request/context（可能与实载不一致）', baseURL, model: info.model }
    }
    // 不使用任何虚构默认窗口：未获取到真实值时返回 0，由上层跳过自动触发
    return { contextWindow: 0, source: '未获取到真实窗口', detail: '暂不自动落盘；请确认模型服务在线，或在设置页手动指定窗口', baseURL, model: info.model }
  }

  // ── 会话事件监听（监控与记录） ──────────────────────────────────────────
  const checkTimers = new Map()
  let lastRealMsgCount = new Map()

  function scheduleCheck(sessionId, delayMs = 800) {
    if (!cfg.enabled) return
    const b = store.getBinding(sessionId)
    if (!b || !b.enabled || b.handedOff) return
    if (checkTimers.has(sessionId)) return
    const t = setTimeout(() => {
      checkTimers.delete(sessionId)
      void tryAutoFlush(sessionId).catch((err) => report('warn', `自动检查异常 ${sessionId}: ${String(err?.message || err)}`))
    }, delayMs)
    t.unref?.()
    checkTimers.set(sessionId, t)
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (!event || !session?.id) return undefined
      const sid = String(session.id)
      const info = infoOf(sid)

      if (event.type === 'assistant/message') {
        const u = event.data?.usage
        if (u) { const ct = contextTokensOf(u); if (ct > 0) info.inputTokens = ct }
        const src = event.data?.message?.source
        if (src?.provider) info.provider = src.provider
        if (src?.model) info.model = src.model
      } else if (event.type === 'request/context') {
        if (typeof event.data?.contextWindow === 'number') info.contextWindow = event.data.contextWindow
        if (event.data?.provider) info.provider = event.data.provider
        if (event.data?.model) info.model = event.data.model
      } else if (event.type === 'request/header') {
        const c = event.data?.header?.config
        if (c?.provider) info.provider = c.provider
        if (c?.model) info.model = c.model
      } else if (event.type === 'session/title' && event.data?.title) {
        info.title = String(event.data.title)
      } else if (event.type === 'model/selection') {
        prober.clearCache()
      }

      if (typeof event.seq === 'number') info.maxSeq = Math.max(info.maxSeq, event.seq)
      if (isRealUserEvent(event)) lastRealMsgCount.set(sid, (lastRealMsgCount.get(sid) || 0) + 1)

      const b = store.getBinding(sid)
      if (!b || !b.enabled || b.handedOff || !cfg.enabled) return undefined

      if (event.type === 'turn/end' || (cfg.checkOnStepEnd && event.type === 'step/end')) {
        scheduleCheck(sid, event.type === 'turn/end' ? 600 : 1200)
      }
    } catch {
      // 监控监听器绝不影响会话主流程
    }
    return undefined
  })

  // 硬闸（模型请求发出前执行）：① 已交接旧会话一律拦截防双开；② 开启保护的会话剩余 token 低于阈值时先落盘，
  // auto 模式直接交接并拦停旧会话当前步；confirm / off 模式在极端临界余量（criticalRemaining）时拦截超窗请求防 400。
  // 除命中绑定且开启保护的会话外，其余所有会话只做一次内存字典查询后立即 next()，零模型调用、零 token 注入。
  const gateRunning = new Set()
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      let sid = ''
      try {
        const agent = payload?.agent
        sid = String(agent?.id || agent?.session?.id || '')
        if (!sid) return next()
        const b = store.getBinding(sid)
        if (b?.handedOff) {
          report('info', `已交接会话 ${sid} 的后续 step 已被插件拦截（保护新会话独立工作）`)
          return { kind: 'reject' }
        }
        if (!cfg.enabled || !b || !b.enabled) return next()
        if (gateRunning.has(sid)) return next()

        const win = await resolveMainWindow(sid).catch(() => ({ contextWindow: 0 }))
        if (!(win.contextWindow > 0)) return next()
        const used = infoOf(sid).inputTokens || refreshSessionModelFromLive(sid).inputTokens || 0
        if (!(used > 0)) return next()
        const remaining = win.contextWindow - used
        if (remaining > cfg.minRemainingTokens) return next()

        // 临界余量：默认阈值为 16K 时约为 6,144 tokens（封顶 6,144，下限 1,024）
        const criticalRemaining = Math.min(6144, Math.max(1024, Math.floor(cfg.minRemainingTokens * 0.4)))

        gateRunning.add(sid)
        try {
          if (cfg.handoffMode === 'auto') {
            // auto 模式：到阈值立即执行完整四步交接；performHandoff 内部自带最终落盘（无新内容时复用已有快照）
            await performHandoff(sid, { auto: true })
            if (store.getBinding(sid)?.handedOff) {
              report('warn', `硬闸触发自动交接：会话 ${sid} 剩余 ${remaining} tokens，已封存旧会话并拦停当前超窗 step`)
              return { kind: 'reject' }
            }
          } else {
            const cur = store.getBinding(sid) || {}
            const inCritical = remaining <= criticalRemaining
            // 未歇着锁定时正常到线落一次；锁定期间只在临界余量做最后一次强制补记，绝不许带着脏记忆撞墙
            if (!cur.handoffReady || inCritical) {
              const r = await performFlush(sid, { manual: false, force: true })
              if (r && r.ok && cfg.handoffMode === 'confirm') {
                await store.updateBinding(sid, { handoffReady: true, handoffReadyAt: Date.now() })
              }
              if (r && r.ok) report('info', `硬闸已在请求前完成落盘：会话 ${sid} 剩余 ${remaining} tokens（临界=${inCritical}）`)
            }
          }
        } catch (err) {
          report('warn', `硬闸执行异常（按兜底策略处理）：${String(err?.message || err)}`)
        } finally {
          gateRunning.delete(sid)
        }

        // 重新检查最新剩余：若仍低于临界余量（落盘不会压缩当前会话，剩余不会因此变小），拦停本次超窗 step
        const usedAfter = infoOf(sid).inputTokens || used
        const remainingAfter = win.contextWindow - usedAfter
        if (remainingAfter <= criticalRemaining) {
          await store.updateBinding(sid, { lastHardGateBlockAt: Date.now(), lastHardGateRemaining: remainingAfter }).catch(() => undefined)
          report('warn', `硬闸拦停超窗请求：会话 ${sid} 剩余仅 ${remainingAfter} tokens（临界线 ${criticalRemaining}），已阻止请求发往模型，等待手动交接`)
          return { kind: 'reject' }
        }
        return next()
      } catch (err) {
        try { report('warn', `pre-step 钩子异常已兜底放行：${String(err?.message || err)}`) } catch {}
        return next()
      }
    },
    { global: true },
  )

  // ── 图片落盘与视觉素材收集 ──────────────────────────────────────────────
  async function materializeImages(items, imagesDir, shortId) {
    await fsp.mkdir(imagesDir, { recursive: true })
    const imagePathNotes = new Map()
    const visionImages = []
    let idx = 0
    const attachments = ctx.get('attachments')

    for (const item of items) {
      for (const im of item.images || []) {
        const ref = im.attachment || {}
        const aid = ref.attachmentId || `img_${idx}`
        if (imagePathNotes.has(aid)) continue
        idx += 1
        const fname = `${shortId}_${item.seq}_${idx}${extOfMedia(ref.mediaType)}`
        const relPath = `images/${fname}`
        const absPath = path.join(imagesDir, fname)
        try {
          let copied = false
          // 优先直接复制宿主对象文件（零内存拷贝）
          try {
            const hostPath = attachments?.imageHostPath?.(ref)
            if (typeof hostPath === 'string' && fs.existsSync(hostPath)) {
              if (!fs.existsSync(absPath)) await fsp.copyFile(hostPath, absPath)
              copied = true
            }
          } catch {
            copied = false
          }
          if (!copied) {
            const stored = await attachments?.readImage?.(ref)
            if (stored?.data) {
              const tmp = `${absPath}.tmp-${process.pid}-${randomUUID().slice(0, 6)}`
              await fsp.writeFile(tmp, Buffer.from(stored.data))
              await fsp.rename(tmp, absPath).catch(async () => {
                await fsp.copyFile(tmp, absPath).catch(() => undefined)
                await fsp.unlink(tmp).catch(() => undefined)
              })
            }
          }
          imagePathNotes.set(aid, relPath)
          if (fs.existsSync(absPath) && visionImages.length < cfg.maxSummaryImages) {
            const buf = await fsp.readFile(absPath)
            visionImages.push({ mediaType: ref.mediaType || 'image/png', base64: buf.toString('base64'), relPath })
          }
        } catch (err) {
          report('warn', `图片复制失败 ${aid}: ${String(err?.message || err)}`)
          imagePathNotes.set(aid, `原图ID:${aid}（自动复制失败，请在原会话附件中查看）`)
        }
      }
    }
    return { imagePathNotes, visionImages, totalImages: imagePathNotes.size }
  }

  // ── 摘要落盘主流程 ──────────────────────────────────────────────────────
  const sessionLocks = new Map()

  function withSessionLock(sessionId, fn) {
    const prev = sessionLocks.get(sessionId) || Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    sessionLocks.set(sessionId, next)
    return next
  }

  async function resolveSummaryTarget(info) {
    const defRoute = await getDefaultModelRoute().catch(() => ({ baseURL: '', model: '' }))
    let baseURL = cfg.summaryBaseURL
    if (!baseURL) {
      const infoBase = info?.baseURL || getProviderBaseURL(info?.provider) || defRoute.baseURL
      if (infoBase) baseURL = infoBase
    }
    if (!baseURL) baseURL = 'http://127.0.0.1:1234/v1'
    const model = cfg.summaryModel || info?.model || defRoute.model || ''
    return { baseURL, model }
  }

  async function readPreviousSnapshot(dir, shortId) {
    const candidates = [path.join(dir, `HANDOFF_${shortId}.md`), path.join(dir, 'HANDOFF.md')]
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const t = await fsp.readFile(p, 'utf8')
          return t.slice(0, 12000)
        }
      } catch {
        // ignore
      }
    }
    return ''
  }

  async function performFlushUnlocked(sessionId, { manual = false, force = false } = {}) {
    const binding = store.getBinding(sessionId)
    if (!binding) return { ok: false, skipped: true, error: '该会话未绑定记忆开关' }
    if (!binding.enabled || binding.handedOff) return { ok: false, skipped: true, error: '该会话未启用或已交接' }

    const session = findLiveSession(sessionId)
    if (!session) return { ok: false, error: '找不到该会话的活跃实例（会话可能未打开），请先在 DSH 中打开该会话再试' }

    const fromSeq = safeNum(binding.lastFlushedSeq, 0)
    const toSeqExclusive = safeNum(session.seq, 0)
    if (toSeqExclusive <= fromSeq) return { ok: false, skipped: true, error: '没有新的对话内容可写入' }

    let events = []
    try {
      events = typeof session.readEvents === 'function' ? await session.readEvents(fromSeq, toSeqExclusive) : session.snapshotEvents(fromSeq, toSeqExclusive)
    } catch (err) {
      return { ok: false, error: `读取会话历史失败：${String(err?.message || err)}` }
    }
    const eventsArr = Array.from(events || [])
    const maxSeq = maxSeqOf(eventsArr)
    const items = extractMessageItems(eventsArr, { includeTools: true })

    if (items.length === 0) {
      if (!manual) return { ok: false, skipped: true }
      return { ok: false, skipped: true, error: '游标之后没有可记录的用户或助手对话（可能全是系统事件）' }
    }

    const win = await resolveMainWindow(sessionId)
    const info = refreshSessionModelFromLive(sessionId)
    const lastInputTokens = info.inputTokens || 0

    // 非手动触发才检查阈值与防抖动增量
    if (!manual) {
      if (!(win.contextWindow > 0)) {
        return { ok: false, skipped: true, reason: '未获取到真实上下文窗口，不触发自动落盘' }
      }
      const remaining = win.contextWindow - lastInputTokens
      if (remaining > cfg.minRemainingTokens) {
        return { ok: false, skipped: true, remaining, contextWindow: win.contextWindow }
      }
      const seqDelta = Math.max(0, maxSeq - fromSeq + 1)
      const tokDelta = Math.max(0, lastInputTokens - safeNum(binding.lastInputTokensAtFlush, 0))
      if (!force && seqDelta < cfg.minNewMessages && tokDelta < cfg.minNewTokens) {
        return { ok: false, skipped: true, reason: '防抖动增量未达标', remaining }
      }
    }

    const { dir, shortId } = (() => {
      const d = path.resolve(binding.folderDir)
      return { dir: d, shortId: shortIdOf(sessionId) }
    })()

    const { imagesDir } = await ensureMemoryStructure(dir)
    const { imagePathNotes, visionImages, totalImages } = await materializeImages(items, imagesDir, shortId)

    // 按摘要模型窗口计算输入预算，避免独立摘要请求自己爆窗口
    const summaryTarget = await resolveSummaryTarget(info)
    const summaryAuth = await resolveAuthHeaders({ baseURL: summaryTarget.baseURL, providerId: info.provider, explicitApiKey: cfg.summaryApiKey }).catch(() => ({ headers: {} }))
    if (!summaryTarget.model) {
      try {
        const models = await listRemoteModels({ baseURL: summaryTarget.baseURL, apiKey: cfg.summaryApiKey, headers: summaryAuth.headers, timeoutMs: 5000 })
        summaryTarget.model = models.find((m) => !/embed/i.test(m)) || models[0] || ''
      } catch (err) {
        return { ok: false, error: `未配置摘要模型且无法从 ${summaryTarget.baseURL} 获取模型列表：${String(err?.message || err)}` }
      }
    }

    const sumWinRes = await prober.probeBackend({ baseURL: summaryTarget.baseURL, model: summaryTarget.model, headers: summaryAuth.headers })
    const summaryWindow = sumWinRes?.contextWindow || 16384
    const previousSnapshot = cfg.writeMode === 'snapshot' ? await readPreviousSnapshot(dir, shortId) : ''
    const reserveTokens = cfg.summaryMaxTokens + Math.ceil(previousSnapshot.length / 1.5) + 1800
    const availTokens = Math.max(1200, summaryWindow - reserveTokens)
    const maxTranscriptChars = Math.min(cfg.maxTranscriptChars || 60000, Math.floor(availTokens * 1.5))
    const fit = fitTranscriptToBudget(items, maxTranscriptChars)
    const newTranscript = formatTranscript(fit.items, { imagePathNotes })

    const systemPrompt = buildSummarySystemPrompt({
      stylePreset: cfg.stylePreset,
      customPrompt: cfg.customPrompt,
      targetChars: cfg.targetChars,
      mode: cfg.writeMode === 'append' ? 'append' : 'snapshot',
    })
    const userPrompt = buildSummaryUserPrompt({
      newTranscript,
      previousSnapshot,
      omittedCount: fit.omittedCount,
      imageCount: totalImages,
    })

    const seqFrom = safeNum(fit.items[0]?.seq, fromSeq + 1)
    const seqTo = maxSeq
    const isoNow = new Date().toISOString()
    const frontmatter = {
      session_id: sessionId,
      updated: isoNow,
      seq_range: `${seqFrom}-${seqTo}`,
      context_window: win.contextWindow,
      last_input_tokens: lastInputTokens,
      summary_model: summaryTarget.model,
    }

    let summaryResult = null
    let summaryError = ''
    try {
      summaryResult = await withModelQueue(() => callMemorySummary({
        config: cfg,
        baseURL: summaryTarget.baseURL,
        apiKey: cfg.summaryApiKey,
        headers: summaryAuth.headers,
        model: summaryTarget.model,
        systemPrompt,
        userPrompt,
        images: visionImages,
      }))
    } catch (err) {
      summaryError = String(err?.message || err)
    }

    // 纯追加模式：即使摘要失败也写入原文备份并推进游标，数据永不丢失
    if (!summaryResult && cfg.writeMode === 'append') {
      const rawBody = `> [提示：本次摘要模型调用失败，以下为原始对话片段自动备份]\n> 失败原因：${summaryError}\n\n` + newTranscript
      const written = await writer.appendSummary({
        dir,
        shortId,
        sessionId,
        seqFrom,
        seqTo,
        contextWindow: win.contextWindow,
        lastInputTokens,
        content: rawBody,
        retentionCount: cfg.logRetentionCount,
      })
      await store.updateBinding(sessionId, { lastFlushedSeq: seqTo, lastInputTokensAtFlush: lastInputTokens, lastFlushAt: Date.now(), lastFlushError: summaryError })
      report('warn', `摘要失败已写入原文备份 ${written.writtenPath}（游标推进至 ${seqTo}）：${summaryError}`)
      return { ok: true, fallbackRaw: true, writtenPath: written.writtenPath, seqRange: `${seqFrom}-${seqTo}`, warning: summaryError }
    }

    // 快照模式且摘要失败：绝不覆盖好的 HANDOFF，写应急原始日志，不推进游标（下次摘要自动带上重试）
    if (!summaryResult) {
      const emergencyName = `${shortId}_emergency_${Date.now()}.md`
      const emergencyPath = path.join(imagesDir, '..', 'logs', emergencyName)
      const body = `---\ntype: emergency_raw\nsession_id: "${sessionId}"\nseq_range: ${seqFrom}-${seqTo}\ncreated: ${isoNow}\n---\n\n# 应急原始记录（摘要调用失败自动保全）\n\n> 原因：${summaryError}\n> 这些消息尚未写入快照（游标未推进），下次落盘会重试；本文件用于保底防丢。\n\n` + formatTranscript(items, { imagePathNotes }) + '\n'
      const tmp = `${emergencyPath}.tmp`
      await fsp.writeFile(tmp, body, 'utf8')
      await fsp.rename(tmp, emergencyPath)
      await store.updateBinding(sessionId, { lastFlushError: summaryError, lastFlushAttemptAt: Date.now() })
      report('error', `摘要失败（快照未覆盖、游标未推进），已写应急原文 ${emergencyPath}：${summaryError}`)
      return { ok: false, error: summaryError, emergencyLogPath: emergencyPath }
    }

    // 图片路径由插件强制附在快照/追加正文末尾，不依赖模型是否记得写路径，保证原图索引永不丢
    const imageFooter =
      totalImages > 0
        ? '\n\n---\n\n## 本区间图片附件（自动附路径）\n' +
          [...imagePathNotes.values()].map((p) => `- ${p}`).join('\n')
        : ''
    const finalContent = summaryResult.text + imageFooter

    let writtenPath = ''
    let snapshotPath = ''
    if (cfg.writeMode === 'append') {
      const w = await writer.appendSummary({
        dir,
        shortId,
        sessionId,
        seqFrom,
        seqTo,
        contextWindow: win.contextWindow,
        lastInputTokens,
        content: finalContent,
        retentionCount: cfg.logRetentionCount,
      })
      writtenPath = w.writtenPath
      snapshotPath = writtenPath
    } else {
      const activeShortIds = store
        .listBindings()
        .filter((b) => b.enabled && !b.handedOff && b.folderDir && path.resolve(b.folderDir).toLowerCase() === dir.toLowerCase())
        .map((b) => shortIdOf(b.sessionId))
      const uniqShortIds = [...new Set(activeShortIds.includes(shortId) ? activeShortIds : [...activeShortIds, shortId])]
      const logContent =
        `# 摘要归档（消息 ${seqFrom}-${seqTo}）\n\n## 本次模型摘要\n\n${finalContent}\n\n---\n\n## 本区间对话原文留档（备查）\n\n` +
        formatTranscript(fit.items, { imagePathNotes }) +
        '\n'
      const w = await writer.writeSnapshot({
        dir,
        shortId,
        content: finalContent,
        frontmatter,
        multiSessionMode: cfg.multiSessionMode,
        boundShortIds: uniqShortIds,
        logContent,
        retentionCount: cfg.logRetentionCount,
      })
      writtenPath = w.writtenPath
      snapshotPath = w.writtenPath
    }

    await store.updateBinding(sessionId, {
      // lastFlushedSeq 存排他游标（下一次 readEvents 的起点），避免重复包含最后一条事件
      lastFlushedSeq: toSeqExclusive,
      lastInputTokensAtFlush: lastInputTokens,
      lastFlushAt: Date.now(),
      lastFlushError: '',
      flushCount: safeNum(binding.flushCount, 0) + 1,
      lastSnapshotPath: snapshotPath,
      lastWindowSource: win.source,
      lastContextWindow: win.contextWindow,
    })
    report('info', `落盘成功 ${snapshotPath}（消息 ${seqFrom}-${seqTo}，模型 ${summaryTarget.model}，视觉=${summaryResult.usedVision}）`)

    return {
      ok: true,
      writtenPath,
      snapshotPath,
      seqRange: `${seqFrom}-${seqTo}`,
      contextWindow: win.contextWindow,
      windowSource: win.source,
      remaining: win.contextWindow - lastInputTokens,
      usedVision: summaryResult.usedVision,
      visionFallback: summaryResult.visionFallback,
    }
  }

  async function performFlush(sessionId, options = {}) {
    return withSessionLock(sessionId, () => performFlushUnlocked(sessionId, options))
  }

  async function tryAutoFlush(sessionId) {
    if (!cfg.enabled) return
    const b = store.getBinding(sessionId)
    if (!b || !b.enabled || b.handedOff) return

    // confirm 模式防连落：已自动落过一次后进入歇着状态，直到水位降回安全区以上（如手动压缩后）才自动解锁；
    // 用户手动封存或重新开启开关也会解锁（见 flushNow / bind）。
    if (cfg.handoffMode === 'confirm' && b.handoffReady) {
      const win = await resolveMainWindow(sessionId).catch(() => ({ contextWindow: 0 }))
      const used = refreshSessionModelFromLive(sessionId).inputTokens || infoOf(sessionId).inputTokens || 0
      if (win.contextWindow > 0 && win.contextWindow - used > cfg.minRemainingTokens) {
        await store.updateBinding(sessionId, { handoffReady: false, handoffReadyAt: 0 })
        report('info', `会话 ${sessionId} 水位已降回安全区，confirm 自动落盘重新解锁`)
      } else {
        return
      }
    }

    const res = await performFlush(sessionId, { manual: false })
    if (!res.ok) return

    if (cfg.handoffMode === 'confirm') {
      await store.updateBinding(sessionId, { handoffReady: true, handoffReadyAt: Date.now() })
      report('info', `会话 ${sessionId} 已自动落盘（confirm 模式，等待用户确认交接）`)
    } else if (cfg.handoffMode === 'auto') {
      const cur = store.getBinding(sessionId)
      const check = shouldAutoHandoff(
        { ...cur, currentMaxSeq: infoOf(sessionId).maxSeq },
        { minIntervalMs: cfg.handoffMinIntervalMs, minNewMessages: cfg.handoffMinNewMessages },
      )
      if (check) {
        await performHandoff(sessionId, { auto: true })
      } else {
        report('info', `会话 ${sessionId} 满足水位但自动交接处于防套娃冷却中，本次仅落盘保护`)
      }
    }
  }

  // ── 交接（开新会话并自动读记忆） ────────────────────────────────────────
  let handoffChain = Promise.resolve()

  function buildUserMessage(text) {
    const id = randomUUID()
    return {
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: id },
    }
  }

  async function deliverPrompt(sessionId, text) {
    const agent = findLiveAgent(sessionId)
    if (agent && typeof agent.followup === 'function') {
      agent.followup(buildUserMessage(text))
      return
    }
    const sc = ctx.get('sessionController')
    if (sc && typeof sc.prompt === 'function') {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
      await sc.prompt(
        { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone: tz },
        new AbortController().signal,
      )
      return
    }
    throw new Error('找不到可投递消息的 Agent 或 sessionController 服务')
  }

  function runHandoffInternal(sessionId, { force = false } = {}) {
    const task = handoffChain
      .catch(() => undefined)
      .then(async () => {
        const binding = store.getBinding(sessionId)
        if (!binding || !binding.folderDir) return { ok: false, error: '该会话未绑定记忆文件夹' }
        if (binding.handedOff) return { ok: false, error: '该会话已完成交接（如需再次交接请在新会话中操作）' }

        const info = refreshSessionModelFromLive(sessionId)
        const session = findLiveSession(sessionId)
        const oldAgent = findLiveAgent(sessionId)
        const folderDir = path.resolve(binding.folderDir)
        const oldTitle = info.title || ''

        // 收集创建新会话所需的工作区 / cwd / 模型 / preset 继承参数
        let workspaceId
        let cwd = info.cwd || session?.header?.cwd || ''
        try {
          const ws = ctx.get('workspaceRegistry')?.list?.() || []
          const match = ws.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(sessionId))
          if (match?.id) workspaceId = match.id
        } catch {
          // ignore
        }
        const agentPreset = session?.header?.agentPreset || info.agentPreset
        const modelSel = { provider: info.provider, model: info.model, reasoningEffort: undefined }
        try {
          const cur = oldAgent?.model?.current?.()
          if (cur?.provider) modelSel.provider = cur.provider
          if (cur?.model) modelSel.model = cur.model
        } catch {
          // ignore
        }

        const result = await executeHandoff(
          {
            flushFinal: async () => {
              const r = await performFlush(sessionId, { manual: true })
              // 刚落盘过或区间全是系统事件而无新增对话时，复用目录已有快照继续交接；只有真摘要失败才中止
              if (r && r.skipped && /没有新的对话内容|没有可记录/.test(String(r.error || ''))) {
                const snaps = await listSnapshots(folderDir).catch(() => [])
                const handoffSnap = snaps.find((p) => path.basename(p).startsWith('HANDOFF')) || ''
                const appendSnap = snaps.find((p) => path.basename(p) === 'summary.md') || ''
                const preferred = cfg.writeMode === 'snapshot'
                  ? (handoffSnap || (binding.lastSnapshotPath && fs.existsSync(binding.lastSnapshotPath) ? binding.lastSnapshotPath : '') || snaps[0] || '')
                  : (appendSnap || handoffSnap || snaps[0] || '')
                if (preferred) return { ok: true, writtenPath: preferred, snapshotPath: preferred, skipped: true }
              }
              return r
            },
            sealOld: async (p, flushRes) => {
              await store.updateBinding(sessionId, {
                enabled: false,
                handedOff: true,
                handoffReady: false,
                lastHandoffAt: Date.now(),
                lastHandoffSeq: info.maxSeq,
              })
              try {
                oldAgent?.cancel?.({ kind: 'user' })
              } catch (err) {
                report('warn', `封存旧会话 cancel 调用异常：${String(err?.message || err)}（pre-step 拦截仍会阻止后续模型请求）`)
              }
            },
            createNext: async () => {
              const sc = ctx.get('sessionController')
              if (!sc || typeof sc.create !== 'function') {
                throw new Error('当前 DSH 未提供 sessionController 会话创建服务（请在设置中检查或手动新建会话）')
              }
              const req = {}
              if (workspaceId) req.workspaceId = workspaceId
              else req.cwd = cwd || process.cwd()
              if (agentPreset) req.agentPreset = agentPreset
              const created = await sc.create(req)
              const newId = String(created?.sessionId || created || '')
              if (!newId) throw new Error('createSession 未返回 sessionId')

              // 继承模型（失败不阻断，仅记录警告）
              try {
                if (modelSel.provider && modelSel.model && typeof sc.selectModel === 'function') {
                  const selReq = { sessionId: newId, provider: modelSel.provider, model: modelSel.model }
                  if (modelSel.reasoningEffort) selReq.reasoningEffort = modelSel.reasoningEffort
                  await sc.selectModel(selReq)
                }
              } catch (err) {
                report('warn', `新会话继承模型失败（将使用 DSH 默认模型）：${String(err?.message || err)}`)
              }

              try {
                if (typeof sc.rename === 'function') {
                  const title = (oldTitle ? `${oldTitle}·记忆续接` : `记忆续接 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`).slice(0, 60)
                  await sc.rename({ sessionId: newId, title })
                }
              } catch {
                // ignore
              }

              await store.updateBinding(newId, {
                enabled: true,
                folderDir,
                lastFlushedSeq: 0,
                lastInputTokensAtFlush: 0,
                handedOff: false,
                handoffReady: false,
                lastHandoffAt: Date.now(),
                lastHandoffSeq: 0,
                createdFromSession: sessionId,
              })
              return { sessionId: newId }
            },
            promptNext: async (p, created, snapshotPath) => {
              const text = buildResumeMessage({ snapshotPath, memoryDir: folderDir, mode: cfg.writeMode })
              await deliverPrompt(String(created.sessionId), text)
            },
          },
          { sessionId, folderDir },
        )

        if (result.ok) {
          await store.updateBinding(sessionId, { handoffToSessionId: result.newSessionId, handoffCompletedAt: Date.now() })
          report('info', `交接成功：${sessionId} -> ${result.newSessionId}，启动记忆文件 ${result.snapshotPath}`)
        } else {
          report('error', `交接未完成（sessionId=${sessionId}）：${result.error || result.warning || ''}`)
        }
        return result
      })
    handoffChain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  function performHandoff(sessionId, options = {}) {
    return runHandoffInternal(sessionId, options)
  }

  // ── 供 bridge 调用的宿主能力面（面板的所有操作都走这里） ──────────────────
  async function describeState(body = {}) {
    const sessionId = body.sessionId ? String(body.sessionId) : ''
    const folders = []
    for (const f of store.getFolders()) {
      const snaps = await listSnapshots(f).catch(() => [])
      folders.push({ dir: f, exists: fs.existsSync(f), snapshots: snaps })
    }
    // 也把已有绑定里的目录补进候选列表（保证重启后下拉框不丢）
    for (const b of store.listBindings()) {
      if (b.folderDir && !folders.some((x) => x.dir.toLowerCase() === path.resolve(b.folderDir).toLowerCase())) {
        const snaps = await listSnapshots(b.folderDir).catch(() => [])
        folders.push({ dir: path.resolve(b.folderDir), exists: fs.existsSync(b.folderDir), snapshots: snaps })
      }
    }

    let sessionInfo = null
    if (sessionId) {
      const info = refreshSessionModelFromLive(sessionId)
      const win = await resolveMainWindow(sessionId).catch(() => ({ contextWindow: 0, source: '探测失败' }))
      const binding = store.getBinding(sessionId) || null
      const snaps = binding?.folderDir ? await listSnapshots(binding.folderDir).catch(() => []) : []
      sessionInfo = {
        sessionId,
        inputTokens: info.inputTokens || 0,
        contextWindow: win.contextWindow || 0,
        windowSource: win.source || '',
        windowDetail: win.detail || '',
        remaining: win.contextWindow > 0 ? Math.max(0, win.contextWindow - (info.inputTokens || 0)) : 0,
        model: info.model || '',
        provider: info.provider || '',
        threshold: cfg.minRemainingTokens,
        binding: binding
          ? {
              ...binding,
              shortId: shortIdOf(sessionId),
              targetSnapshots: snaps,
            }
          : null,
      }
    }
    return {
      ok: true,
      config: {
        ...cfg,
        summaryApiKey: '',
        hasSummaryApiKey: Boolean(cfg.summaryApiKey),
        summaryAuthMode: cfg.summaryApiKey
          ? '手动填写 Key'
          : (await resolveAuthHeaders({ baseURL: cfg.summaryBaseURL || '', providerId: sessionInfo?.provider || '' }).catch(() => ({ hasAuth: false }))).hasAuth
            ? '继承 provider 认证'
            : '无 Key（本地未鉴权服务可用）',
      },
      session: sessionInfo,
      folders,
      bindings: store.listBindings().map((b) => ({ ...b, shortId: shortIdOf(b.sessionId) })),
      logs: recentLogs.slice(-60),
      stateDir: store.stateDir,
    }
  }

  const bridgeHandlers = {
    describe: describeState,
    status: describeState,
    save: async (body) => {
      const rawPatch = body?.patch
      if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) throw new Error('patch 必须是对象')
      const patch = { ...rawPatch }
      if (patch.summaryApiKey === '' && body?.clearSummaryApiKey !== true) delete patch.summaryApiKey
      await updateSettings(patch)
      prober.clearCache()
      return describeState(body)
    },
    createFolder: async (body) => {
      const parentDir = typeof body?.parentDir === 'string' && body.parentDir.trim() ? body.parentDir.trim() : cfg.defaultParentDir
      const res = await createMemoryFolder(parentDir, String(body?.name || ''))
      await store.addFolder(res.dir)
      report('info', `新建/复用记忆文件夹：${res.dir}`)
      return { ...(await describeState(body)), ok: true, dir: res.dir, created: res.created }
    },
    addFolder: async (body) => {
      const dir = String(body?.dir || '').trim()
      if (!dir) throw new Error('请输入文件夹路径')
      const res = await addExistingFolder(dir)
      await store.addFolder(res.dir)
      report('info', `添加已有记忆文件夹：${res.dir}`)
      return { ...(await describeState(body)), ok: true, dir: res.dir }
    },
    removeFolder: async (body) => {
      // 只从下拉候选移除登记，绝不删除磁盘上的任何文件
      if (body?.dir) await store.removeFolderRegistration(String(body.dir))
      return describeState(body)
    },
    bind: async (body) => {
      const sessionId = String(body?.sessionId || '').trim()
      if (!sessionId) throw new Error('缺少 sessionId')
      const enabled = body?.enabled !== false
      let dirUsed = String(body?.folderDir || '').trim()
      if (enabled) {
        const targetDir = dirUsed || defaultMemoryFolderDir()
        dirUsed = targetDir
        await ensureMemoryStructure(targetDir)
        await store.addFolder(targetDir)
        const prevB = store.getBinding(sessionId) || {}
        await store.updateBinding(sessionId, {
          lastHandoffSeq: Number.isInteger(prevB.lastHandoffSeq) ? prevB.lastHandoffSeq : safeNum(body?.startFromSeq, 0),
          enabled: true,
          handoffReady: false,
          handoffReadyAt: 0,
          lastHardGateBlockAt: 0,
          folderDir: path.resolve(targetDir),
          handedOff: false,
          handoffToSessionId: '',
          lastFlushedSeq: Number.isInteger(body?.startFromSeq) ? body.startFromSeq : safeNum(store.getBinding(sessionId)?.lastFlushedSeq, 0),
          lastInputTokensAtFlush: infoOf(sessionId).inputTokens || 0,
        })
        report('info', `会话 ${sessionId} 已开启记忆管理，绑定目录 ${path.resolve(targetDir)}`)
      } else {
        await store.updateBinding(sessionId, { enabled: false, handoffReady: false })
        report('info', `会话 ${sessionId} 已关闭记忆开关`)
      }
      const st = await describeState(body)
      return { ...st, folderDir: enabled ? dirUsed : '' }
    },
    useDefaultFolder: async (body) => {
      const res = await ensureDefaultFolderRegistered()
      report('info', `默认记忆文件夹已就绪：${res.dir}`)
      return { ...(await describeState(body)), ok: true, dir: res.dir, created: res.created }
    },
    flushNow: async (body) => {
      const sessionId = String(body?.sessionId || '').trim()
      if (!sessionId) throw new Error('缺少 sessionId')
      const res = await performFlush(sessionId, { manual: true })
      if (res && (res.ok || res.skipped)) await store.updateBinding(sessionId, { ...(res.ok ? { handoffReady: false, handoffReadyAt: 0 } : {}), lastHardGateBlockAt: 0 })
      const state = await describeState(body)
      return { ...state, ...res, session: state.session, config: state.config, folders: state.folders }
    },
    handoffNow: async (body) => {
      const sessionId = String(body?.sessionId || '').trim()
      if (!sessionId) throw new Error('缺少 sessionId')
      const res = await performHandoff(sessionId, { force: true })
      const state = await describeState(body)
      return { ...state, ...res, session: state.session, config: state.config, folders: state.folders }
    },
    resume: async (body) => {
      const sessionId = String(body?.sessionId || '').trim()
      const snapshotPath = String(body?.snapshotPath || '').trim()
      if (!sessionId || !snapshotPath) throw new Error('缺少 sessionId 或 snapshotPath')
      const b = store.getBinding(sessionId)
      const memoryDir = b?.folderDir || path.dirname(snapshotPath)
      const text = buildResumeMessage({ snapshotPath, memoryDir, mode: cfg.writeMode })
      await deliverPrompt(sessionId, text)
      report('info', `已按用户点击向会话 ${sessionId} 投递续接读取指令：${snapshotPath}`)
      return { ok: true, message: '已向当前会话发送读取记忆的指令，模型将开始读取并接续工作。' }
    },
    testSummary: async (body) => {
      // 支持测试设置面板里尚未保存的草稿参数
      const draft = { ...cfg, ...(body?.draft || {}) }
      const sessionId = String(body?.sessionId || '').trim()
      const info = sessionId ? refreshSessionModelFromLive(sessionId) : {}
      const defRoute = await getDefaultModelRoute().catch(() => ({ baseURL: '', model: '' }))
      const baseURL = draft.summaryBaseURL || info.baseURL || getProviderBaseURL(info.provider) || defRoute.baseURL || 'http://127.0.0.1:1234/v1'
      const model = draft.summaryModel || info.model || defRoute.model || ''
      const auth = await resolveAuthHeaders({ baseURL, providerId: info.provider, explicitApiKey: draft.summaryApiKey || cfg.summaryApiKey })
      const res = await withModelQueue(() => testSummaryConnection({
        baseURL,
        apiKey: '',
        headers: auth.headers,
        model,
        timeoutMs: draft.summaryTimeoutMs,
        reasoningEffort: draft.summaryReasoningEffort || 'low',
      }))
      return {
        ...res,
        testedBaseURL: baseURL,
        testedModel: model,
        authMode: draft.summaryApiKey ? '手动 Key' : auth.hasAuth ? '继承 provider 认证' : '无 Key',
      }
    },

    previewSummary: async (body) => {
      const systemPrompt = String(body?.systemPrompt || '').trim()
      const userPrompt = String(body?.userPrompt || '').trim()
      if (!systemPrompt || !userPrompt) return { ok: false, error: 'systemPrompt 与 userPrompt 均不能为空' }
      if (systemPrompt.length > 60000 || userPrompt.length > 60000) return { ok: false, error: '预览输入长度超出上限（单段最大 60000 字符）' }
      const sessionId = String(body?.sessionId || '').trim()
      const info = sessionId ? refreshSessionModelFromLive(sessionId) : {}
      const defRoute = await getDefaultModelRoute().catch(() => ({ baseURL: '', model: '' }))
      const baseURL = String(body?.baseURL || '').trim() || cfg.summaryBaseURL || info.baseURL || getProviderBaseURL(info.provider) || defRoute.baseURL
      const model = String(body?.model || '').trim() || cfg.summaryModel || info.model || defRoute.model || ''
      const maxTokens = Math.min(8192, Math.max(16, Math.round(Number(body?.maxTokens || cfg.summaryMaxTokens || 2000))))
      const timeoutMs = Math.min(600000, Math.max(5000, Math.round(Number(body?.timeoutMs || cfg.summaryTimeoutMs || 120000))))
      try {
        const auth = await resolveAuthHeaders({ baseURL, providerId: info.provider, explicitApiKey: cfg.summaryApiKey })
        const r = await withModelQueue(() => callChatCompletionDetailed({
          baseURL,
          headers: auth.headers,
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          maxTokens,
          temperature: Number.isFinite(Number(body?.temperature)) ? Number(body.temperature) : cfg.summaryTemperature,
          reasoningEffort: typeof body?.reasoningEffort === 'string' ? body.reasoningEffort : (cfg.summaryReasoningEffort || 'low'),
          timeoutMs,
        }))
        return {
          ok: true,
          text: r.text,
          usage: r.usage,
          latencyMs: r.latencyMs,
          finishReason: r.finishReason,
          model,
          authMode: auth.hasAuth ? '宿主内鉴权' : '无 Key',
        }
      } catch (err) {
        return { ok: false, error: redactSecrets(err?.message || err), model }
      }
    },
    probeWindow: async (body) => {
      const sessionId = String(body?.sessionId || '').trim()
      if (!sessionId) throw new Error('缺少 sessionId')
      const win = await resolveMainWindow(sessionId, true)
      const state = await describeState(body)
      return { ...state, ok: true, windowResult: win }
    },
    feedbackInfo: async () => {
      const sanitizeFeedback = (str) => {
        let out = redactSecrets(String(str || ''))
        // 隐藏 Windows 用户名目录：C:\Users\xxx 或 C:/Users/xxx 统一替换为 <用户目录>
        out = out.replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>|]+/gi, '<用户目录>')
        const home = os.homedir()
        if (home) {
          for (const variant of [home, home.replace(/\\/g, '/')]) {
            if (variant) out = out.split(variant).join('<用户目录>')
          }
        }
        return out
      }
      let version = '0.1.0'
      try {
        const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
        if (pkg.version) version = String(pkg.version)
      } catch {}
      let logText = ''
      try {
        const stat = await fsp.stat(logPath)
        const size = Math.min(stat.size, 48 * 1024)
        const fd = await fsp.open(logPath, 'r')
        const buf = Buffer.alloc(size)
        await fd.read(buf, 0, size, Math.max(0, stat.size - size))
        await fd.close()
        logText = buf.toString('utf8')
      } catch {}
      const tailLines = (logText.trim() ? logText : recentLogs.join('\n'))
        .split(/\r?\n/).filter(Boolean).slice(-40).map(sanitizeFeedback)
      const cur = getConfig()
      const modeLabel = { confirm: 'confirm（自动落盘后提醒，手动交接）', auto: 'auto（自动落盘并交接新会话）', off: 'off（不自动触发）' }[cur.handoffMode] || cur.handoffMode
      const keyState = cur.summaryApiKey ? '已手动配置（值已隐藏）' : '未手动填 Key（宿主内继承 provider 认证）'
      const summaryLine = (cur.summaryBaseURL || cur.summaryModel)
        ? sanitizeFeedback(cur.summaryBaseURL || '(跟随默认地址)') + ' | 模型: ' + (cur.summaryModel || '(跟随默认)') + ' | ' + keyState
        : '跟随会话/默认模型（' + keyState + '）'
      const enabledCount = store.listBindings().filter((b) => b && b.enabled && !b.handedOff).length
      const lines = [
        '【dsh-context-baton 反馈信息】',
        '问题现象：（请在这里用一句话描述，最好再附一张截图）',
        '操作时机：（自动落盘 / 一键交接 / 读取记忆 / 开关绑定 / 其他）',
        '',
        '--- 环境与配置（已自动隐藏密钥和你的电脑用户名） ---',
        '插件版本: ' + version + ' | Node: ' + process.version + ' | 平台: ' + process.platform + '/' + process.arch,
        '触发模式: ' + modeLabel,
        '写入模式: ' + cur.writeMode + ' | 多会话: ' + cur.multiSessionMode + ' | 记忆风格: ' + cur.stylePreset,
        '余量阈值: ' + cur.minRemainingTokens + ' tokens | 手动窗口覆盖: ' + (cur.contextWindowOverride || '无（自动探测真实窗口）') + ' | 步末检查: ' + (cur.checkOnStepEnd ? '开' : '关'),
        '摘要接口: ' + summaryLine,
        '默认存放目录: ' + sanitizeFeedback(cur.defaultParentDir || getDefaults().defaultParentDir),
        '当前开启保护的会话数: ' + enabledCount,
        '',
        '--- 最近插件日志（最后 40 行，已脱敏） ---',
        ...(tailLines.length ? tailLines : ['（暂无插件日志）']),
      ]
      return { ok: true, text: lines.join('\n') }
    },
    logTail: async () => {
      try {
        const stat = await fsp.stat(logPath)
        const size = Math.min(stat.size, 48 * 1024)
        const fd = await fsp.open(logPath, 'r')
        const buf = Buffer.alloc(size)
        await fd.read(buf, 0, size, Math.max(0, stat.size - size))
        await fd.close()
        return { ok: true, text: buf.toString('utf8'), lines: recentLogs.slice(-60) }
      } catch {
        return { ok: true, text: recentLogs.join('\n'), lines: recentLogs.slice(-60) }
      }
    },
  }

  // 自动化联调专用测试钩子：仅当进程显式带 DMM_TEST_HOOKS=1 启动时才注册。
  // 面向普通用户正常启动时不存在该路由，无任何测试后门。
  if (process.env.DMM_TEST_HOOKS === '1') {
    bridgeHandlers._test = async (body) => {
      const action = String(body?.action || '')
      if (action === 'newSession') {
        const sc = ctx.get('sessionController')
        if (!sc || typeof sc.create !== 'function') throw new Error('sessionController.create 不可用')
        const req = {}
        if (body.cwd) req.cwd = String(body.cwd)
        else req.cwd = process.cwd()
        const created = await sc.create(req)
        const sessionId = String(created?.sessionId || created || '')
        if (!sessionId) throw new Error('sc.create 未返回 sessionId')
        try {
          if (body.title && typeof sc.rename === 'function') await sc.rename({ sessionId, title: String(body.title).slice(0, 60) })
        } catch {}
        return { ok: true, sessionId, found: !!findLiveSession(sessionId), hasAgent: !!findLiveAgent(sessionId) }
      }
      if (action === 'sendUser') {
        const sessionId = String(body.sessionId || '')
        const text = String(body.text || '')
        const imgs = Array.isArray(body.images) ? body.images : []
        if (!sessionId || (!text.trim() && imgs.length === 0)) throw new Error('sendUser 参数不完整')
        const content = []
        if (text.trim()) content.push({ type: 'text', text })
        for (const im of imgs) {
          content.push({ type: 'image', mediaType: im.mediaType || 'image/png', data: im.base64, ...(im.name ? { name: im.name } : {}) })
        }
        const sc = ctx.get('sessionController')
        if (sc && typeof sc.prompt === 'function') {
          await sc.prompt(
            { requestId: randomUUID(), sessionId, mode: 'queue', content, clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' },
            new AbortController().signal,
          )
          return { ok: true, via: 'sessionController.prompt' }
        }
        await deliverPrompt(sessionId, text)
        return { ok: true, via: 'followup-fallback' }
      }
      if (action === 'cancelTurn') {
        const sid = String(body.sessionId || '')
        const ag = findLiveAgent(sid)
        try { if (ag && typeof ag.cancel === 'function') ag.cancel({ kind: 'user' }) } catch {}
        return { ok: true, hadAgent: !!ag }
      }
      if (action === 'injectImageUser') {
        // 方案 B 专用：把官方存储的图片附件和真实 user/message 事件追加进测试会话历史（不触发模型推理），
        // 用于模拟“多模态时期发过的图”或跨模型历史中含图的场景，检验插件图片落盘链路。
        const sessionId = String(body.sessionId || '')
        const s = findLiveSession(sessionId)
        if (!s || typeof s.append !== 'function') throw new Error('目标测试会话未找到或不支持 append')
        const imgs = Array.isArray(body.images) ? body.images : []
        if (imgs.length === 0) throw new Error('images 不能为空')
        const attSvc = ctx.get('attachments')
        if (!attSvc || typeof attSvc.saveImages !== 'function') throw new Error('attachments.saveImages 不可用')
        const refs = await attSvc.saveImages(imgs.map((im) => ({
          data: new Uint8Array(Buffer.from(String(im.base64 || ''), 'base64')),
          mediaType: im.mediaType || 'image/png',
          name: im.name || 'image.png',
        })))
        const data = {
          id: randomUUID(),
          role: 'user',
          content: [
            ...(body.text ? [{ type: 'text', text: String(body.text) }] : []),
            ...refs.map((r) => ({ type: 'image', attachment: r })),
          ],
          source: { kind: 'user', rpcId: randomUUID() },
        }
        s.append([['user/message', data, { surfaceOp: 'append' }]])
        return { ok: true, seq: s.seq, savedRefs: refs.length, mediaTypes: refs.map((r) => r.mediaType) }
      }
      if (action === 'inspect') {
        const sessionId = String(body.sessionId || '')
        const s = findLiveSession(sessionId)
        const b = store.getBinding(sessionId) || null
        if (!s) return { ok: true, found: false, binding: b }
        const seq = Number(s.seq || 0)
        let evs = []
        try {
          evs = Array.from(typeof s.readEvents === 'function' ? await s.readEvents(0, seq) : s.snapshotEvents(0, seq))
        } catch (e) {
          return { ok: false, error: String(e?.message || e), binding: b }
        }
        let lastTurnStart = -1, lastTurnEnd = -1, inputTokens = 0, realUserCount = 0, assistantCount = 0
        const assistantTexts = []
        const readPaths = []
        const toolNames = []
        for (const e of evs) {
          if (e.type === 'turn/start') lastTurnStart = Number(e.seq || 0)
          if (e.type === 'turn/end') lastTurnEnd = Number(e.seq || 0)
          if (e.type === 'user/message' && isRealUserEvent(e)) realUserCount++
          if (e.type === 'assistant/message') {
            assistantCount++
            const u = e.data?.usage || e.data?.message?.usage
            if (u) { const ct = contextTokensOf(u); if (ct > 0) inputTokens = ct }
            for (const c of (e.data?.message?.content || [])) {
              if (c.type === 'text' && c.text) assistantTexts.push(c.text)
              if (c.type === 'tool-call') {
                toolNames.push(String(c.name || ''))
                try {
                  const args = typeof c.arguments === 'string' ? JSON.parse(c.arguments) : (c.arguments || {})
                  if (String(c.name) === 'read' && args.file_path) readPaths.push(String(args.file_path))
                } catch {}
              }
            }
          }
          // 兼容部分 DSH 版本工具调用记录在独立 tool/call 事件
          if (String(e.type).includes('tool') && e.data) {
            const nm = e.data.name || e.data.toolName
            if (nm) toolNames.push(String(nm))
            try {
              const rawArgs = e.data.arguments ?? e.data.args
              const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : (rawArgs || {})
              if (String(nm) === 'read' && (args.file_path || args.path)) readPaths.push(String(args.file_path || args.path))
            } catch {}
          }
        }
        return {
          ok: true,
          found: true,
          seq,
          inputTokens: inputTokens || infoOf(sessionId).inputTokens || 0,
          realUserCount,
          assistantCount,
          cwd: s.header?.cwd || '',
          model: (() => { try { return s.requestHeader()?.config?.model || '' } catch { return '' } })(),
          provider: (() => { try { return s.requestHeader()?.config?.provider || '' } catch { return '' } })(),
          turnRunning: lastTurnStart > lastTurnEnd,
          waitingUserQuestion: lastTurnStart > lastTurnEnd && toolNames.includes('ask_user_question'),
          lastEventTypes: evs.slice(-8).map((e) => e.type),
          lastAssistantText: (assistantTexts.slice(-3).join('\n---\n') || '').slice(0, 1500),
          toolNames: [...new Set(toolNames)],
          readPaths: readPaths.slice(-15),
          binding: b,
        }
      }
      throw new Error('未知测试动作: ' + action)
    }
  }

  // 挂载 HTTP bridge（loopback 校验 + 同源校验，参照 DSH 插件通行做法）
  try {
    ctx.inject(['webServer'], (sctx) => {
      const ws = sctx.webServer
      if (!ws || typeof ws.register !== 'function') return undefined
      const PREFIX = '/api/dsh-context-baton'
      const disposers = []

      for (const [routeName, fn] of Object.entries(bridgeHandlers)) {
        const route = {
          kind: 'exact',
          path: `${PREFIX}/${routeName}`,
          // 由 DSH 宿主在路由分发前强制校验登录会话与 Host/Origin 信任栅栏（避免市场上报“无访问准入”）
          auth: 'required',
          handler: async (req, res) => {
            const writeJson = (status, obj) => {
              try {
                res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                res.end(JSON.stringify(obj))
              } catch {
                // ignore
              }
            }
            try {
              const remote = String(req.socket?.remoteAddress || '')
              const isLoopbackPeer = remote === '127.0.0.1' || remote === '::1' || remote.startsWith('::ffff:127.') || remote.startsWith('127.')
              if (!isLoopbackPeer) {
                writeJson(403, { ok: false, error: '仅允许本机访问插件接口' })
                return
              }
              if (String(req.headers?.['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
                writeJson(403, { ok: false, error: '跨站请求被拒绝' })
                return
              }
              const origin = req.headers?.origin
              if (origin && origin !== 'null') {
                let sameOrigin = false
                try {
                  const ou = new URL(origin)
                  const reqHost = String(req.headers?.host || '').toLowerCase()
                  sameOrigin = Boolean(reqHost) && ou.host.toLowerCase() === reqHost && isLocalHost(ou.hostname)
                } catch {
                  sameOrigin = false
                }
                if (!sameOrigin) {
                  writeJson(403, { ok: false, error: '跨来源请求被拒绝' })
                  return
                }
              }
              let body = {}
              if (req.method !== 'GET') {
                const chunks = []
                let total = 0
                await new Promise((resolve, reject) => {
                  req.on('data', (c) => {
                    total += c.length
                    if (total > 4 * 1024 * 1024) {
                      reject(new Error('请求体过大'))
                      try {
                        req.destroy()
                      } catch {
                        // ignore
                      }
                      return
                    }
                    chunks.push(c)
                  })
                  req.on('end', () => resolve())
                  req.on('error', reject)
                })
                const raw = Buffer.concat(chunks).toString('utf8')
                if (raw.trim()) body = JSON.parse(raw)
              }
              const out = await fn(body || {})
              writeJson(200, out)
            } catch (err) {
              report('warn', `bridge ${routeName} 调用失败：${String(err?.message || err)}`)
              writeJson(200, { ok: false, error: String(err?.message || err) })
            }
          },
        }
        try {
          const d = ws.register(route)
          disposers.push(d)
        } catch (err) {
          report('warn', `挂载 bridge 路由 ${routeName} 失败：${String(err?.message || err)}`)
        }
      }
      report('info', `控制面板与输入栏 bridge 已挂载：${PREFIX}/*`)
      return () => {
        for (const d of disposers) {
          try {
            if (typeof d === 'function') d()
            else if (d && typeof d.dispose === 'function') d.dispose()
          } catch {
            // ignore
          }
        }
      }
    })
  } catch (err) {
    report('error', `挂载 HTTP bridge 失败：${String(err?.message || err)}`)
  }

  // 通知 DSH clientModules 重扫本插件的客户端条目（让输入栏开关与设置面板尽快进入前端模块表）
  try {
    ctx.inject(['clientModules'], (cctx) => {
      const cm = cctx.clientModules
      if (!cm) return undefined
      try {
        const listed = cm.graph?.()?.entries?.some?.((row) => row?.id === name)
        if (!listed && cm.dirty instanceof Set && typeof cm.flush === 'function') {
          cm.dirty.add(name)
          cm.flush((error) => report('warn', `client 半边重扫失败：${String(error?.message || error)}`))
        }
      } catch (err) {
        report('warn', `检查 clientModules 条目异常：${String(err?.message || err)}`)
      }
      return undefined
    })
  } catch {
    // ignore
  }

  // 清理钩子
  try {
    ctx.effect(() => () => {
      for (const t of checkTimers.values()) clearTimeout(t)
      checkTimers.clear()
      prober.clearCache()
    })
  } catch {
    // ignore
  }
}
