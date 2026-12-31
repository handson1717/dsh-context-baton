import test from 'node:test'
import assert from 'node:assert/strict'
import { probeBackendWindowOnce } from '../lib/window-probe.js'

function makeFetch(routes) {
  return async (url, opts = {}) => {
    const key = Object.keys(routes).find((k) => url.endsWith(k))
    if (!key) return { ok: false, status: 404, json: async () => ({}) }
    const r = routes[key]
    if (r.requireAuth && opts.headers?.Authorization !== r.requireAuth) {
      return { ok: false, status: 401, json: async () => ({ error: 'missing key' }) }
    }
    return { ok: r.status ? r.status >= 200 && r.status < 300 : true, status: r.status || 200, json: async () => r.body }
  }
}

test('Basalt /v1/models 401 时独立回退到免 Key /health 读取 max_context', async () => {
  const fetchImpl = makeFetch({
    '/api/v0/models': { status: 404, body: {} },
    '/v1/models': { status: 401, requireAuth: 'Bearer mock-auth-value', body: {} },
    '/health': { status: 200, body: { service: 'basalt', max_context: 131072, model: 'qwen4-obliterated' } },
  })
  const res = await probeBackendWindowOnce({ baseURL: 'http://127.0.0.1:8080/v1', model: 'qwen4-obliterated', fetchImpl })
  assert.equal(res.contextWindow, 131072)
  assert.match(res.source, /health/)
})

test('Basalt 传 Authorization 头时优先用 /v1/models 的 context_length', async () => {
  const fetchImpl = makeFetch({
    '/api/v0/models': { status: 404, body: {} },
    '/v1/models': {
      requireAuth: 'Bearer mock-auth-value',
      body: { data: [{ id: 'm1', context_length: 65536, meta: { n_ctx: 65536 }, basalt: {}, status: { value: 'loaded' } }] },
    },
  })
  const res = await probeBackendWindowOnce({
    baseURL: 'http://127.0.0.1:8080/v1',
    model: 'm1',
    headers: { Authorization: 'Bearer mock-auth-value' },
    fetchImpl,
  })
  assert.equal(res.contextWindow, 65536)
  assert.equal(res.source, 'Basalt 模型接口')
})

test('contextTokensOf 按官方公式把缓存命中 token 计入上下文总量（Basalt 场景）', async () => {
  const { contextTokensOf } = await import('../lib/window-probe.js')
  assert.equal(contextTokensOf({ inputTokens: 167, cacheReadTokens: 10585, outputTokens: 4, totalTokens: 10756 }), 10752)
  assert.equal(contextTokensOf({ inputTokens: 319, cacheReadTokens: 10271 }), 10590)
  assert.equal(contextTokensOf({ inputTokens: 46426, outputTokens: 100 }), 46426)
  assert.equal(contextTokensOf(null), 0)
})
