import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'

import { apply } from '../lib/index.js'

const SECRET = 'mock-auth-value-0001'

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

test('继承 provider 的 apiKeyEnv 鉴权：宿主内存用 Key 调通接口，但 bridge 返回与日志绝不泄露 Key', async () => {
  let seenAuth = ''
  const upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        seenAuth = req.headers.authorization || ''
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '正常' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  const upPort = await listen(upstream)

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dmm-auth-'))
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }

  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'settings') {
        return {
          describe: async () => [{
            ns: 'llm-pi-ai',
            value: {
              providers: {
                'local-basalt': {
                  baseURL: `http://127.0.0.1:${upPort}/v1`,
                  apiKeyEnv: 'BASALT_TOKEN_REF',
                  headers: { 'X-Custom': 'test-header' },
                },
              },
            },
          }],
        }
      }
      if (name === 'credentials') {
        return { resolve: async (ref) => (ref === 'BASALT_TOKEN_REF' ? { value: SECRET } : undefined) }
      }
      return undefined
    },
    inject(_deps, cb) { return cb({ webServer, clientModules: null }) },
    on() {},
    effect() {},
    logger: undefined,
  }

  try {
    apply(ctx, { stateDir: tmpDir, defaultParentDir: path.join(tmpDir, 'mem-parent'), enabled: true, summaryTimeoutMs: 10000 })
    const callBridge = async (name, body = {}) => {
      let payload = null
      const fakeRes = {
        writeHead() {},
        end(str) { payload = JSON.parse(str) },
      }
      const buf = Buffer.from(JSON.stringify(body || {}), 'utf8')
      await routes.get(`/api/dsh-context-baton/${name}`).handler({ method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on(ev, cb) { if (ev === 'data') queueMicrotask(() => cb(buf)); else if (ev === 'end') queueMicrotask(cb) } }, fakeRes)
      return payload
    }

    // 1. 显式保存一个手动 Key 后，describe 也不能把 Key 明文返回给前端
    await callBridge('save', { patch: { summaryApiKey: SECRET } })
    const desc1 = await callBridge('describe', {})
    assert.equal(desc1.config.summaryApiKey, '')
    assert.equal(desc1.config.hasSummaryApiKey, true)
    assert.ok(!JSON.stringify(desc1).includes(SECRET), 'describe 返回不能包含 Key 明文')
    assert.ok(!JSON.stringify(await callBridge('logTail')).includes(SECRET), '日志不能包含 Key 明文')

    // 2. 清掉手动 Key 后使用继承 provider apiKeyEnv 鉴权调 testSummary
    await callBridge('save', { patch: { summaryApiKey: '' }, clearSummaryApiKey: true })
    const desc2 = await callBridge('describe', {})
    assert.equal(desc2.config.hasSummaryApiKey, false)
    assert.equal(desc2.config.summaryAuthMode, '继承 provider 认证')

    const ts = await callBridge('testSummary', { draft: { summaryBaseURL: `http://127.0.0.1:${upPort}/v1`, summaryModel: 'qwen4-35b-a3b-obliterated' } })
    assert.equal(ts.ok, true, `testSummary 应成功: ${JSON.stringify(ts)}`)
    assert.equal(seenAuth, `Bearer ${SECRET}`, '上游必须收到继承后的 Bearer Key')
    assert.equal(ts.authMode, '继承 provider 认证')
    assert.ok(!JSON.stringify(ts).includes(SECRET), 'testSummary 返回值不能包含 Key 明文')

    // 3. previewSummary 同样使用继承认证且不泄露 Key
    const pv = await callBridge('previewSummary', { baseURL: `http://127.0.0.1:${upPort}/v1`, model: 'qwen4-35b-a3b-obliterated', systemPrompt: '你是助手', userPrompt: '你好' })
    assert.equal(pv.ok, true)
    assert.equal(pv.text, '正常')
    assert.ok(!JSON.stringify(pv).includes(SECRET))
  } finally {
    await closeServer(upstream)
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
})
