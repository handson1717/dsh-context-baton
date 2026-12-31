import { toApiBase } from './window-probe.js'

function makeSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs)
  }
  const c = new AbortController()
  setTimeout(() => c.abort(), timeoutMs).unref?.()
  return c.signal
}

function extractText(content) {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return ''
}

/**
 * 底层 OpenAI 兼容 /chat/completions 调用（非流式、独立短上下文、不挂主对话消息历史）。
 */
export function redactSecrets(value) {
  return String(value ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{10,}/g, '[REDACTED_KEY]')
}

export async function callChatCompletion(opts = {}) {
  const r = await callChatCompletionDetailed(opts)
  return r.text
}

/**
 * 底层 OpenAI 兼容 /chat/completions 详细版（返回 text + usage + latencyMs）。
 * headers 由宿主内部传入（如继承 provider 的 Authorization），绝不写入报错或日志。
 */
export async function callChatCompletionDetailed({
  baseURL,
  apiKey = '',
  headers: extraHeaders = {},
  model,
  messages,
  maxTokens = 2000,
  temperature = 0.2,
  reasoningEffort = '',
  timeoutMs = 120000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const started = Date.now()
  const apiBase = toApiBase(baseURL)
  if (!apiBase) throw new Error('摘要接口 baseURL 为空')
  if (!model) throw new Error('摘要模型 model 为空')
  const headers = { ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}), 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const body = {
    model,
    messages,
    max_tokens: maxTokens,
    temperature,
    stream: false,
  }
  if (reasoningEffort) body.reasoning_effort = reasoningEffort

  let res
  try {
    res = await fetchImpl(`${apiBase}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: makeSignal(timeoutMs),
    })
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    const e = new Error(isTimeout ? `摘要请求超时（${Math.round(timeoutMs / 1000)} 秒内未完成）` : `摘要网络请求失败：${redactSecrets(err?.message || err)}`)
    e.isTimeout = isTimeout
    throw e
  }

  const rawText = await res.text()
  if (!res.ok) {
    let detail = rawText.slice(0, 300)
    try {
      const j = JSON.parse(rawText)
      detail = j?.error?.message || j?.message || detail
    } catch {
      // 非 JSON 错误页
    }
    const e = new Error(`摘要接口返回 HTTP ${res.status}：${redactSecrets(detail)}`)
    e.status = res.status
    throw e
  }

  let json
  try {
    json = JSON.parse(rawText)
  } catch {
    throw new Error('摘要接口返回的不是合法 JSON')
  }
  const choice = json?.choices?.[0]
  const text = extractText(choice?.message?.content ?? choice?.text)
  if (!text) throw new Error(`摘要模型返回了空内容（finish_reason=${choice?.finish_reason || '?'}，可能被 maxTokens 截断或思考耗尽）`)
  return {
    text,
    usage: json?.usage || null,
    finishReason: choice?.finish_reason || '',
    latencyMs: Date.now() - started,
  }
}

/**
 * 带图片视觉自动降级的记忆摘要调用：
 * 若配置了视觉图片且第一次多模态请求因非超时原因失败（如模型不支持图片），自动去掉图片重试一次纯文本摘要。
 */
export async function callMemorySummary({
  config,
  baseURL,
  apiKey,
  headers = {},
  model,
  systemPrompt,
  userPrompt,
  images = [], // [{ mediaType, base64, relPath }]
  fetchImpl = globalThis.fetch,
} = {}) {
  const useImages = Array.isArray(images) && images.length > 0 && config.summaryVision !== 'off'
  const buildMessages = (withImages) => {
    const userContent = withImages
      ? [
          { type: 'text', text: userPrompt },
          ...images.slice(0, config.maxSummaryImages).map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mediaType || 'image/png'};base64,${img.base64}` },
          })),
        ]
      : userPrompt
    return [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ]
  }

  if (useImages) {
    try {
      const text = await callChatCompletion({
        baseURL,
        apiKey,
        headers,
        model,
        messages: buildMessages(true),
        maxTokens: config.summaryMaxTokens,
        temperature: config.summaryTemperature,
        reasoningEffort: config.summaryReasoningEffort,
        timeoutMs: config.summaryTimeoutMs,
        fetchImpl,
      })
      return { text, usedVision: true, visionFallback: false }
    } catch (err) {
      if (config.summaryVision !== 'auto' || err?.isTimeout) throw err
      // auto 模式下多模态失败自动降级纯文字再试一次
    }
  }

  const text = await callChatCompletion({
    baseURL,
    apiKey,
    headers,
    model,
    messages: buildMessages(false),
    maxTokens: config.summaryMaxTokens,
    temperature: config.summaryTemperature,
    reasoningEffort: config.summaryReasoningEffort,
    timeoutMs: config.summaryTimeoutMs,
    fetchImpl,
  })
  return { text, usedVision: false, visionFallback: useImages }
}

/**
 * 摘要接口连通性测试（面板按钮使用）。
 */
export async function testSummaryConnection(opts = {}) {
  const started = Date.now()
  try {
    const reply = await callChatCompletion({
      baseURL: opts.baseURL,
      apiKey: opts.apiKey,
      headers: opts.headers || {},
      model: opts.model,
      messages: [
        { role: 'system', content: '只回复两个字：正常' },
        { role: 'user', content: '请回复正常' },
      ],
      maxTokens: 64,
      temperature: 0,
      reasoningEffort: opts.reasoningEffort || '',
      timeoutMs: Math.min(opts.timeoutMs || 45000, 120000),
      fetchImpl: opts.fetchImpl || globalThis.fetch,
    })
    return { ok: true, reply: reply.slice(0, 80), latencyMs: Date.now() - started }
  } catch (err) {
    return { ok: false, error: String(err?.message || err), latencyMs: Date.now() - started }
  }
}
