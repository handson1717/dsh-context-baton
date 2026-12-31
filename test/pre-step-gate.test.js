import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

test('请求前硬闸：低于阈值先落盘；临界余量强制补记并 reject 拦截超窗请求；未开启会话直接放行', async () => {
  let summaryCalls = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      summaryCalls++
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: `# 快照\n硬闸测试摘要 ${summaryCalls}，记忆已保全。` } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }))
      })
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-gate-'))
  const routes = new Map()
  const eventListeners = []
  let preStepFn = null
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  }

  const events = []
  let seqCounter = 0
  const listenersAll = { session: [], pre: [] }
  const emit = (ev) => {
    events.push(ev)
    for (const fn of eventListeners) fn(session, ev)
  }

  for (let i = 0; i < 4; i++) emit({ seq: seqCounter++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `虚构测试对话第 ${i} 条` }] } })
  emit({ seq: seqCounter++, type: 'assistant/message', data: { usage: { inputTokens: 120000, cacheReadTokens: 0 } } })

  const session = {
    id: 's-gate-1',
    get seq() { return seqCounter },
    header: { cwd: tmpDir },
    requestHeader: () => ({ config: { provider: 'fake-local', model: 'fake-model' } }),
    readEvents(from, to) { return events.filter((e) => e.seq >= from && e.seq < to) },
  }

  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
      if (name === 'llm') return { listConfigurableProviders: () => [] }
      return undefined
    },
    inject(_deps, cb) { return cb({ webServer, clientModules: null }) },
    on(name, fn) {
      if (name === 'session/event') eventListeners.push(fn)
      if (name === 'agent/pre-step') preStepFn = fn
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  void listenersAll

  apply(ctx, {
    enabled: true,
    stateDir: path.join(tmpDir, 'state'),
    defaultParentDir: path.join(tmpDir, 'mem-parent'),
    handoffMode: 'confirm',
    minRemainingTokens: 16384,
    minNewMessages: 100, // 故意调大，验证 force 能绕过增量防抖
    minNewTokens: 999999,
    contextWindowOverride: 131072,
    summaryBaseURL: `http://127.0.0.1:${port}/v1`,
    summaryModel: 'fake-summary',
    summaryMaxTokens: 256,
    summaryTimeoutMs: 5000,
  })

  const callBridge = async (name, payload = {}) => {
    let body = ''
    await routes.get(`/api/dsh-context-baton/${name}`).handler(
      {
        method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' },
        on(ev, cb) { if (ev === 'data') queueMicrotask(() => cb(Buffer.from(JSON.stringify(payload)))); else if (ev === 'end') queueMicrotask(cb) },
      },
      { writeHead() {}, end(s) { body += s || '' } },
    )
    return JSON.parse(body)
  }
  const callPreStep = (sid = session.id) => preStepFn(
    { agent: { id: sid, session: sid === session.id ? session : { id: sid } }, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  )

  try {
    await callBridge('bind', { sessionId: session.id, enabled: true, folderDir: path.join(tmpDir, 'mem') })
    await new Promise((r) => setTimeout(r, 200))

    // 1. 未开启保护的会话：即使上下文很高也直接 next() 放行
    assert.deepEqual(await callPreStep('s-unbound'), { kind: 'enter', messages: [] })
    assert.equal(summaryCalls, 0)

    // 2. 低于阈值（120K，剩余 11K）但高于临界线（6,144）：非 force 增量不足，但硬闸 force 落盘成功并放行
    const r1 = await callPreStep()
    assert.deepEqual(r1, { kind: 'enter', messages: [] }, '非临界危险区落盘后仍放行请求')
    assert.equal(summaryCalls, 1, 'force 应绕过最小增量防抖完成落盘')
    assert.equal((await callBridge('describe', { sessionId: session.id })).session.binding.handoffReady, true)

    // 3. 已是歇着状态，涨到临界区（125,500，剩余 5,572 <= 6,144）：强制最后补记一次并 reject 硬拦！
    emit({ seq: seqCounter++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '压垮前的最后一小段新增对话内容' }] } })
    emit({ seq: seqCounter++, type: 'assistant/message', data: { usage: { inputTokens: 125500, cacheReadTokens: 0 } } })
    const r2 = await callPreStep()
    assert.deepEqual(r2, { kind: 'reject' }, '临界余量必须 reject 拦截超窗请求，绝不能发给模型撞 400')
    assert.equal(summaryCalls, 2, '临界区应先做最后一次强制补记')
    const b2 = (await callBridge('describe', { sessionId: session.id })).session.binding
    assert.ok(b2.lastHardGateBlockAt > 0, '硬闸拦停后应记录 lastHardGateBlockAt 供前端提示')

    // 4. 持续在临界区但无新增可记内容：继续 reject 拦停，且不反复调摘要烧模型
    const r3 = await callPreStep()
    assert.deepEqual(r3, { kind: 'reject' })
    assert.equal(summaryCalls, 2, '无新增内容时不应重复调摘要模型')

    // 5. 用户手动点「立马封存记忆」→ 清掉拦停标记；再把上下文降下来后 pre-step 正常放行
    const m = await callBridge('flushNow', { sessionId: session.id })
    assert.equal(m.session.binding.lastHardGateBlockAt || 0, 0, '手动处理后应清除硬闸拦停提示标记')
    emit({ seq: seqCounter++, type: 'assistant/message', data: { usage: { inputTokens: 15000, cacheReadTokens: 0 } } })
    const r4 = await callPreStep()
    assert.deepEqual(r4, { kind: 'enter', messages: [] }, '水位回到安全区后请求正常放行')

    await callBridge('bind', { sessionId: session.id, enabled: false })
  } finally {
    server.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})
