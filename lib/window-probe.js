/**
 * 官方 DSH contextTokens 公式：inputTokens（未命中缓存）+ cacheReadTokens + cacheWriteTokens。
 * 注意 Basalt 等后端命中 KV 缓存时 inputTokens 只有几十到几百，绝不能只看它算水位！
 */
export function contextTokensOf(u) {
  if (!u || typeof u !== 'object') return 0
  const inp = Number(u.inputTokens || 0)
  const cr = Number(u.cacheReadTokens || 0)
  const cw = Number(u.cacheWriteTokens || 0)
  const sum = (Number.isFinite(inp) ? inp : 0) + (Number.isFinite(cr) ? cr : 0) + (Number.isFinite(cw) ? cw : 0)
  if (sum > 0) return sum
  const tot = Number(u.totalTokens || 0), out = Number(u.outputTokens || 0)
  return tot > out && tot > 0 ? tot - out : 0
}

/**
 * 上下文窗口探测（分母）：直连实际加载模型的推理软件读取真实加载窗口，不走 DSH 手填值优先。
 * 全部接口调用带短超时与缓存，失败绝不抛错阻塞监控。
 */

export function isLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true
  if (h.startsWith('127.')) return true
  if (h.startsWith('10.') || h.startsWith('192.168.')) return true
  const m = h.match(/^172\.(\d+)\./)
  if (m) {
    const second = Number(m[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

export function normalizeBaseURL(baseURL) {
  const raw = String(baseURL || '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  return raw
}

export function toApiBase(baseURL) {
  const b = normalizeBaseURL(baseURL)
  if (!b) return ''
  return /\/v\d+[a-z0-9-]*$/i.test(b) ? b : `${b}/v1`
}

export function toOrigin(baseURL) {
  try {
    return new URL(normalizeBaseURL(baseURL)).origin
  } catch {
    return normalizeBaseURL(baseURL).replace(/\/v\d+[a-z0-9-]*$/i, '')
  }
}

function withTimeout(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs)
  }
  return undefined
}

async function fetchJson(url, { fetchImpl, timeoutMs = 2000, headers = {} } = {}) {
  const res = await fetchImpl(url, { method: 'GET', headers, signal: withTimeout(timeoutMs) })
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

/**
 * 单次直连探测某个 baseURL 的实际加载窗口（不做缓存，便于单测）。
 * 依次尝试 LM Studio /api/v0/models -> Basalt /v1/models -> llama.cpp /props。查不到返回 null。
 */
export async function probeBackendWindowOnce({ baseURL, model, headers = {}, fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
  if (typeof fetchImpl !== 'function' || !baseURL) return null
  let hostname = ''
  try {
    hostname = new URL(normalizeBaseURL(baseURL)).hostname
  } catch {
    return null
  }
  // 只对本地/内网端点请求私有路径，避免向公网云端乱发路径探测
  if (!isLocalHost(hostname)) return null

  const origin = toOrigin(baseURL)
  const apiBase = toApiBase(baseURL)

  // 1) LM Studio 原生 REST：loaded_context_length 才是当前实载窗口
  try {
    const j = await fetchJson(`${origin}/api/v0/models`, { fetchImpl, timeoutMs })
    const list = Array.isArray(j?.data) ? j.data : []
    if (list.length > 0) {
      const loaded = list.filter((m) => m && m.state === 'loaded')
      const chosen =
        loaded.find((m) => model && m.id === model) ||
        (!model ? loaded[0] : undefined) ||
        list.find((m) => model && m.id === model)
      const ctx = chosen ? Number(chosen.loaded_context_length) : 0
      if (chosen && chosen.state === 'loaded' && Number.isFinite(ctx) && ctx > 0) {
        return { contextWindow: ctx, source: 'LM Studio 实载', detail: `loaded_context_length (model=${chosen.id})` }
      }
    }
  } catch {
    // 不是 LM Studio 或未响应，继续尝试下一家
  }

  // 2) Basalt：/v1/models 带 context_length 与 status.value（可能需 API Key）
  try {
    const j = await fetchJson(`${apiBase}/models`, { fetchImpl, timeoutMs, headers })
    const list = Array.isArray(j?.data) ? j.data : []
    const isBasaltLike = list.some((m) => m && (typeof m.context_length === 'number' || m.basalt || m.meta?.n_ctx !== undefined))
    if (isBasaltLike) {
      const chosen =
        list.find((m) => model && m.id === model && m.status?.value === 'loaded') ||
        list.find((m) => model && m.id === model) ||
        list.find((m) => m?.status?.value === 'loaded') ||
        list[0]
      const ctx = Number(chosen?.context_length || chosen?.meta?.n_ctx || 0)
      if (Number.isFinite(ctx) && ctx > 0) {
        const slots = Number(chosen?.basalt?.slots || 0)
        return {
          contextWindow: ctx,
          source: 'Basalt 模型接口',
          detail: `context_length${slots > 0 ? ` (slots=${slots})` : ''}`,
        }
      }
    }
  } catch {
    // /v1/models 401 或不可达时，继续独立尝试 Basalt /health（通常免 Key）
  }

  // 2b) Basalt 独立 /health 回退（与 /v1/models 解耦，401 也能查到实载 max_context）
  try {
    const h = await fetchJson(`${origin}/health`, { fetchImpl, timeoutMs, headers })
    const hctx = Number(h?.max_context)
    if (h && (h.service === 'basalt' || hctx > 0) && Number.isFinite(hctx) && hctx > 0) {
      return { contextWindow: hctx, source: 'Basalt /health', detail: 'max_context（免 Key 健康检查回退）' }
    }
  } catch {
    // ignore
  }

  // 3) llama.cpp /props
  try {
    const j = await fetchJson(`${origin}/props`, { fetchImpl, timeoutMs, headers })
    const nctx = Number(j?.default_generation_settings?.n_ctx ?? j?.n_ctx)
    if (Number.isFinite(nctx) && nctx > 0) {
      return { contextWindow: nctx, source: 'llama.cpp /props', detail: 'n_ctx' }
    }
  } catch {
    // ignore
  }

  return null
}

/**
 * 带缓存的窗口探测器：成功结果缓存 60 秒，未命中缓存 10 秒，避免每个 step 都去扫接口。
 */
export function createWindowProber(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const timeoutMs = options.timeoutMs || 1500
  const cache = new Map()

  async function probeBackend({ baseURL, model, headers = {}, force = false } = {}) {
    const key = `${normalizeBaseURL(baseURL)}|${model || ''}`
    const now = Date.now()
    if (!force && cache.has(key)) {
      const hit = cache.get(key)
      if (hit.expiresAt > now) return hit.result
    }
    const result = await probeBackendWindowOnce({ baseURL, model, headers, fetchImpl, timeoutMs })
    cache.set(key, { result, expiresAt: now + (result ? 60000 : 10000) })
    return result
  }

  return {
    clearCache() {
      cache.clear()
    },
    probeBackend,
  }
}

/**
 * 获取某个 OpenAI 兼容端点下的可用模型 id 列表。
 */
export async function listRemoteModels({ baseURL, apiKey = '', headers: extraHeaders = {}, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const apiBase = toApiBase(baseURL)
  if (!apiBase) return []
  const headers = { ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}) }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const j = await fetchJson(`${apiBase}/models`, { fetchImpl, timeoutMs, headers })
  const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
  return list.map((m) => (typeof m === 'string' ? m : m?.id)).filter((x) => typeof x === 'string' && x.length > 0)
}
