import test from 'node:test'
import assert from 'node:assert/strict'

import { probeBackendWindowOnce, createWindowProber, toApiBase } from '../lib/window-probe.js'
import { callMemorySummary } from '../lib/summary.js'
import { shouldAutoHandoff, executeHandoff } from '../lib/handoff.js'
import { mergeConfig } from '../lib/config.js'

function mockResponse(status, bodyObj) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj)),
    json: async () => (typeof bodyObj === 'string' ? JSON.parse(bodyObj) : bodyObj),
  }
}

test('toApiBase 规范化：补 /v1 且不乱加', () => {
  assert.equal(toApiBase('http://127.0.0.1:1234'), 'http://127.0.0.1:1234/v1')
  assert.equal(toApiBase('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1')
})

test('窗口探测：优先 LM Studio loaded_context_length 而非 max_context_length', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.endsWith('/api/v0/models')) {
      return mockResponse(200, {
        data: [
          { id: 'qwen4-a', state: 'loaded', loaded_context_length: 65536, max_context_length: 1048576 },
          { id: 'qwen4-b', state: 'not-loaded', loaded_context_length: 0, max_context_length: 999999 },
        ],
      })
    }
    throw new Error('不应走到后续端点')
  }
  const r = await probeBackendWindowOnce({ baseURL: 'http://127.0.0.1:1234/v1', model: 'qwen4-a', fetchImpl })
  assert.equal(r.contextWindow, 65536)
  assert.equal(r.source, 'LM Studio 实载')
  assert.equal(calls.length, 1)
})

test('窗口探测：非 LM Studio 时回退 Basalt /v1/models context_length', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/v0/models')) return mockResponse(404, { error: 'not found' })
    if (url.endsWith('/v1/models')) {
      return mockResponse(200, {
        data: [{ id: 'qwen4-basalt', status: { value: 'loaded' }, context_length: 131072, basalt: { slots: 4 } }],
      })
    }
    return mockResponse(404, {})
  }
  const r = await probeBackendWindowOnce({ baseURL: 'http://127.0.0.1:8080', model: 'qwen4-basalt', fetchImpl })
  assert.equal(r.contextWindow, 131072)
  assert.equal(r.source, 'Basalt 模型接口')
})

test('窗口探测：公网地址不请求私有路径直接返回 null', async () => {
  let called = 0
  const fetchImpl = async () => {
    called++
    return mockResponse(200, {})
  }
  const r = await probeBackendWindowOnce({ baseURL: 'https://api.siliconflow.cn/v1', model: 'x', fetchImpl })
  assert.equal(r, null)
  assert.equal(called, 0)
})

test('窗口探测器缓存：60秒内同模型只探测一次', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return mockResponse(200, { data: [{ id: 'm', state: 'loaded', loaded_context_length: 40960 }] })
  }
  const prober = createWindowProber({ fetchImpl })
  await prober.probeBackend({ baseURL: 'http://127.0.0.1:1234/v1', model: 'm' })
  await prober.probeBackend({ baseURL: 'http://127.0.0.1:1234/v1', model: 'm' })
  assert.equal(calls, 1)
})

test('摘要调用：独立短上下文消息结构 + HTTP 错误解析', async () => {
  const cfg = mergeConfig({ summaryBaseURL: 'http://127.0.0.1:1234/v1', summaryModel: 'm' })
  let captured = null
  const okFetch = async (url, init) => {
    captured = JSON.parse(init.body)
    return mockResponse(200, { choices: [{ message: { content: '  摘要正文  ' } }] })
  }
  const r = await callMemorySummary({ config: cfg, baseURL: cfg.summaryBaseURL, model: 'm', systemPrompt: 'SYS', userPrompt: 'USR', fetchImpl: okFetch })
  assert.equal(r.text, '摘要正文')
  assert.equal(captured.messages.length, 2)
  assert.equal(captured.stream, false)
  assert.equal(captured.model, 'm')
})

test('摘要视觉 auto 降级：带图返回 400 时自动不带图重试成功', async () => {
  const cfg = mergeConfig({ summaryVision: 'auto' })
  let callNum = 0
  let secondBody = null
  const fetchImpl = async (url, init) => {
    callNum++
    const body = JSON.parse(init.body)
    if (callNum === 1) {
      assert.ok(Array.isArray(body.messages[1].content), '第一次应包含多模态 content 数组')
      return mockResponse(400, { error: { message: 'image input is not supported' } })
    }
    secondBody = body
    return mockResponse(200, { choices: [{ message: { content: '纯文字摘要成功' } }] })
  }
  const r = await callMemorySummary({
    config: cfg,
    baseURL: 'http://127.0.0.1:1234/v1',
    model: 'm',
    systemPrompt: 's',
    userPrompt: 'u',
    images: [{ mediaType: 'image/png', base64: 'AAAA', relPath: 'images/a.png' }],
    fetchImpl,
  })
  assert.equal(callNum, 2)
  assert.equal(r.usedVision, false)
  assert.equal(r.visionFallback, true)
  assert.equal(typeof secondBody.messages[1].content, 'string')
  assert.equal(r.text, '纯文字摘要成功')
})

test('防套娃熔断 shouldAutoHandoff 判断', () => {
  const base = { enabled: true, handedOff: false, lastHandoffAt: 1000000, lastHandoffSeq: 50 }
  // 间隔不足
  assert.equal(shouldAutoHandoff({ ...base }, { nowMs: 1000000 + 1000, minIntervalMs: 600000, minNewMessages: 5 }), false)
  // 间隔够但新增消息不足
  assert.equal(shouldAutoHandoff({ ...base, currentMaxSeq: 53 }, { nowMs: 1000000 + 700000, minIntervalMs: 600000, minNewMessages: 5 }), false)
  // 两个条件都满足
  assert.equal(shouldAutoHandoff({ ...base, currentMaxSeq: 60 }, { nowMs: 1000000 + 700000, minIntervalMs: 600000, minNewMessages: 5 }), true)
  // 已交接或已关闭一律 false
  assert.equal(shouldAutoHandoff({ ...base, handedOff: true }, { nowMs: 99999999 }), false)
  assert.equal(shouldAutoHandoff({ ...base, enabled: false }, { nowMs: 99999999 }), false)
})

test('executeHandoff 严格四步顺序：落盘→封存→新建→投递', async () => {
  const order = []
  const res = await executeHandoff(
    {
      flushFinal: async () => { order.push('flush'); return { ok: true, writtenPath: '/m/HANDOFF.md', snapshotPath: '/m/HANDOFF.md' } },
      sealOld: async () => { order.push('seal') },
      createNext: async () => { order.push('create'); return { sessionId: 'session-new-1' } },
      promptNext: async (p, created, snap) => { order.push('prompt:' + created.sessionId + ':' + snap) },
    },
    { sessionId: 'old-1', folderDir: '/m' },
  )
  assert.deepEqual(order, ['flush', 'seal', 'create', 'prompt:session-new-1:/m/HANDOFF.md'])
  assert.equal(res.ok, true)
  assert.equal(res.newSessionId, 'session-new-1')
})

test('executeHandoff 落盘失败时绝不封存旧会话', async () => {
  const order = []
  const res = await executeHandoff(
    {
      flushFinal: async () => ({ ok: false, error: '模拟摘要超时' }),
      sealOld: async () => { order.push('seal') },
      createNext: async () => { order.push('create') },
      promptNext: async () => { order.push('prompt') },
    },
    { sessionId: 'old-1', folderDir: '/m' },
  )
  assert.equal(res.ok, false)
  assert.deepEqual(order, [])
  assert.match(res.error, /未封存/)
})
