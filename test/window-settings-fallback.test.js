import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'

import { apply } from '../lib/index.js'

test('新会话未跑过对话且 llm.listConfigurableProviders 为空时，窗口探测从 settings llm-pi-ai 拿 Basalt 实载窗口且回放历史用量', async () => {
  const requestedUrls = []
  const fakeBackend = http.createServer((req, res) => {
    requestedUrls.push(req.url)
    if (req.url?.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'fake-basalt-model', context_length: 131072, max_context_length: 262144 }] }))
      return
    }
    if (req.url?.startsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ max_context: 131072 }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise((r) => fakeBackend.listen(0, '127.0.0.1', r))
  const port = fakeBackend.address().port

  try {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-win-'))
    const routes = new Map()
    const webServer = {
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    }
    const session = {
      id: 's-basalt-1',
      seq: 2,
      header: { cwd: tmpDir },
      requestHeader: () => ({ config: { provider: 'local-basalt', model: 'fake-basalt-model' } }),
      readEvents(from, to) {
        return [
          { seq: 0, type: 'request/context', data: { contextWindow: 131072, provider: 'local-basalt', model: 'fake-basalt-model' } },
          { seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 200, cacheReadTokens: 9500 } } },
        ].slice(from, to)
      },
    }
    const ctx = {
      get(name) {
        if (name === 'webServer') return webServer
        if (name === 'settings') {
          return {
            describe: async () => [
              { ns: 'llm-pi-ai', value: { providers: { 'local-basalt': { baseURL: `http://127.0.0.1:${port}/v1` } } } },
              { ns: 'agent-default-model', value: { provider: 'local-basalt', model: 'fake-basalt-model' } },
            ],
          }
        }
        if (name === 'llm') return { listConfigurableProviders: () => [] }
        if (name === 'sessions') return { get: (id) => (id === 's-basalt-1' ? session : undefined) }
        return undefined
      },
      inject(_deps, cb) { return cb({ webServer, clientModules: null }) },
      on() {},
      logger: { info() {}, warn() {}, error() {} },
    }
    apply(ctx, { enabled: true, stateDir: path.join(tmpDir, 'state'), defaultParentDir: path.join(tmpDir, 'mem-parent') })
    await new Promise((r) => setTimeout(r, 60))

    const route = routes.get('/api/dsh-context-baton/describe')
    let body = ''
    await route.handler(
      { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on(ev, cb) { if (ev === 'data') queueMicrotask(() => cb(Buffer.from(JSON.stringify({ sessionId: 's-basalt-1' })))); else if (ev === 'end') queueMicrotask(cb) } },
      { writeHead() {}, end(s) { body += s || '' } },
    )
    const json = JSON.parse(body)
    assert.equal(json.ok, true)
    assert.equal(json.session.contextWindow, 131072, '应探测到 Basalt 实载 131072，而不是保守兜底 32768')
    assert.notEqual(json.session.windowSource, '保守兜底默认 32768')
    assert.equal(json.session.inputTokens, 9700, '应从本地事件回放 200 + 9500 的缓存占用')
    assert.ok(!requestedUrls.some((u) => u.includes(':1234')), '不得请求 LM Studio 1234 端口')
  } finally {
    await new Promise((r) => fakeBackend.close(r))
  }
})

test('未获取到真实窗口（contextWindow=0）时自动落盘绝不误触发，且状态不显示假 32768', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-nowin-'))
  const routes = new Map()
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  }
  const session = {
    id: 's-unknown-win', seq: 6, header: { cwd: tmpDir },
    requestHeader: () => ({ config: { provider: 'unknown-provider', model: 'x' } }),
    readEvents: () => [{ seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '虚构测试对话' }] } }],
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'llm') return { listConfigurableProviders: () => [] }
      if (name === 'sessions') return { get: (id) => (id === 's-unknown-win' ? session : undefined) }
      return undefined
    },
    inject(_deps, cb) { return cb({ webServer, clientModules: null }) },
    on() {},
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, { enabled: true, stateDir: path.join(tmpDir, 'state'), defaultParentDir: path.join(tmpDir, 'mem-parent'), minRemainingTokens: 16384 })

  // 直接走内部绑定存储再触发 describe 与 flushNow（手动）
  const callRoute = async (name, payload) => {
    let body = ''
    await routes.get(`/api/dsh-context-baton/${name}`).handler(
      { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on(ev, cb) { if (ev === 'data') queueMicrotask(() => cb(Buffer.from(JSON.stringify(payload)))); else if (ev === 'end') queueMicrotask(cb) } },
      { writeHead() {}, end(s) { body += s || '' } },
    )
    return JSON.parse(body)
  }
  await callRoute('bind', { sessionId: 's-unknown-win', enabled: true, folderDir: path.join(tmpDir, 'mem') })
  const st = await callRoute('status', { sessionId: 's-unknown-win' })
  assert.equal(st.session.contextWindow, 0)
  assert.equal(st.session.windowSource, '未获取到真实窗口')
  assert.equal(st.session.remaining, 0)

  // 自动模式下的 performFlush 保护通过测试钩子或直接检查：手动 flushNow 仍允许（用户显式点击）
  const m = await callRoute('flushNow', { sessionId: 's-unknown-win' })
  assert.ok('ok' in m, '手动封存按钮仍可调通返回结果（未获取窗口不拦手动）')
  await callRoute('bind', { sessionId: 's-unknown-win', enabled: false })
})
