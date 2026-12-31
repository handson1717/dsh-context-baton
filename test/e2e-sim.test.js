/**
 * 模拟 DSH 宿主的全链路离线测试：
 * 启动两个真实本地临时 HTTP 服务器（一个模拟 LM Studio + OpenAI 摘要接口，一个承载插件注册的 bridge 路由），
 * 构造假的 ctx / session / agent / sessionController，完整测试：
 *   未激活零介入 -> 开关绑定 -> 游标落盘 -> 图片保留与多模态 -> 摘要失败保护快照与游标 -> 纯追加模式 -> 自动开新会话交接与拦截旧会话
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

import { apply } from '../lib/index.js'

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

async function post(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res.json()
}

function buildFakeDsh({ summaryBaseURL }) {
  const listeners = new Map()
  const effects = []
  const routes = new Map()
  const sessions = {}
  const agents = {}
  const followups = {}
  const cancelled = []
  const selectedModels = []
  const createdIds = []
  const workspace = { id: 'ws-1', sessionIds: [] }

  function createSessionPair(sid) {
    const events = []
    const sess = {
      id: sid,
      header: { id: sid, cwd: path.join(os.tmpdir(), 'fake-cwd'), agentPreset: 'standard' },
      get seq() {
        return events.length
      },
      async readEvents(from = 0, to) {
        return events.slice(from, to)
      },
      snapshotEvents(from = 0, to) {
        return events.slice(from, to)
      },
      requestHeader() {
        return { config: { provider: 'local-qwen', model: 'qwen4-test', maxTokens: 16384 } }
      },
      _push(type, data) {
        const e = { type, seq: events.length, time: Date.now(), data }
        events.push(e)
        return e
      },
    }
    const agent = {
      id: sid,
      session: sess,
      model: { current: () => ({ provider: 'local-qwen', model: 'qwen4-test' }), select: () => undefined },
      followup(msg) {
        ;(followups[sid] = followups[sid] || []).push(msg)
      },
      cancel(cause) {
        cancelled.push({ sid, cause })
      },
    }
    sessions[sid] = sess
    agents[sid] = agent
    followups[sid] = []
    return { sess, agent }
  }

  const s1 = createSessionPair('session-aaaaaa-1111')
  workspace.sessionIds.push(s1.sess.id)

  const services = {
    sessions: { get: (id) => sessions[id] },
    agents: { get: (id) => agents[id] },
    llm: { listConfigurableProviders: () => [{ provider: 'local-qwen', baseURL: summaryBaseURL }] },
    workspaceRegistry: { list: () => [workspace] },
    attachments: {
      imageHostPath: () => undefined,
      readImage: async (ref) => ({ data: Buffer.from('fake-image-bytes-' + ref.attachmentId) }),
    },
    sessionController: {
      create: async (req) => {
        const sid = 'session-' + randomUUID()
        createSessionPair(sid)
        if (req.workspaceId === workspace.id) workspace.sessionIds.push(sid)
        createdIds.push({ sessionId: sid, req })
        return { sessionId: sid, agentPreset: 'standard' }
      },
      selectModel: async (req) => {
        selectedModels.push(req)
        return { selected: req }
      },
      rename: async (req) => ({ title: req.title, seq: 1 }),
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }

  const ctx = {
    get: (name) => services[name],
    inject: (deps, cb) => {
      const picked = {}
      for (const d of deps) picked[d] = services[d]
      if (picked.webServer) return cb(picked)
      return undefined
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
  }

  function emit(sid, type, data) {
    const sess = sessions[sid]
    const ev = sess._push(type, data)
    for (const fn of listeners.get('session/event') || []) fn(sess, ev)
    return ev
  }

  async function preStepAllows(sid) {
    let nextCalled = false
    for (const fn of listeners.get('agent/pre-step') || []) {
      const out = await fn(
        { agent: agents[sid] },
        () => {
          nextCalled = true
          return { kind: 'enter', messages: [] }
        },
      )
      if (out?.kind === 'reject') return false
    }
    return nextCalled
  }

  async function dispose() {
    for (const f of effects) {
      try {
        f()
      } catch {
        // ignore
      }
    }
  }

  return { ctx, sessions, agents, followups, cancelled, selectedModels, createdIds, routes, emit, preStepAllows, dispose }
}

function startMockBackend() {
  const state = { failSummary: false, bodies: [] }
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (req.url === '/api/v0/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'qwen4-test', state: 'loaded', loaded_context_length: 65536, max_context_length: 1048576 }] }))
      return
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'qwen4-test' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      const body = JSON.parse(raw)
      state.bodies.push(body)
      if (state.failSummary) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock model overload' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '## 模拟摘要\n顾客已报价59元，等待回复。\n已完成动作：发送过报价59（不可重发）。' } }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  return { server, state }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('全链路模拟 DSH：未激活零介入 → 开关落盘 → 图片 → 失败保护 → 追加 → 自动交接', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-e2e-'))
  const stateDir = path.join(tmpRoot, 'state')
  const memoryDir = path.join(tmpRoot, 'memory-folder')

  const mock = startMockBackend()
  const mockPort = await listen(mock.server)
  const mockBase = `http://127.0.0.1:${mockPort}/v1`

  const fake = buildFakeDsh({ summaryBaseURL: mockBase })
  apply(fake.ctx, { stateDir, defaultParentDir: path.join(tmpRoot, 'mem-parent') })

  const bridgeServer = http.createServer(async (req, res) => {
    const handler = fake.routes.get(req.url)
    if (!handler) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    await handler(req, res)
  })
  const bridgePort = await listen(bridgeServer)
  const bridge = (name) => `http://127.0.0.1:${bridgePort}/api/dsh-context-baton/${name}`

  try {
    const sid = 'session-aaaaaa-1111'

    // 1. 未开启开关的会话：即便灌入高水位 token 也绝不写任何记忆文件
    for (let i = 0; i < 6; i++) {
      fake.emit(sid, 'user/message', { role: 'user', content: [{ type: 'text', text: `第${i}轮：帮我谈一个客户` }], source: { kind: 'user', rpcId: 'r' + i } })
      fake.emit(sid, 'assistant/message', {
        usage: { inputTokens: 62000, outputTokens: 100 },
        message: { role: 'assistant', content: [{ type: 'text', text: `助手回复 ${i}` }], source: { provider: 'local-qwen', model: 'qwen4-test' } },
      })
      fake.emit(sid, 'step/end', { turn: 1, step: i })
    }
    await wait(1600)
    assert.equal(await fs.stat(memoryDir).then(() => true, () => false), false, '未激活会话绝不能创建记忆文件夹')

    // 2. 通过 HTTP bridge 开启开关并绑定目录
    const bound = await post(bridge('bind'), { sessionId: sid, folderDir: memoryDir, enabled: true })
    assert.equal(bound.ok, true)
    assert.equal(bound.session.binding.enabled, true)
    // 窗口应从模拟 LM Studio 实载读到 65536
    assert.equal(bound.session.contextWindow, 65536)
    assert.match(bound.session.windowSource, /LM Studio/)

    // 3. 手动立即测试落盘
    const flushed = await post(bridge('flushNow'), { sessionId: sid })
    assert.equal(flushed.ok, true, JSON.stringify(flushed))
    assert.ok(flushed.writtenPath.endsWith('HANDOFF.md'))
    const handoffText = await fs.readFile(path.join(memoryDir, 'HANDOFF.md'), 'utf8')
    assert.match(handoffText, /顾客已报价59元/)
    assert.match(handoffText, /seq_range/)
    assert.ok(flushed.session.binding.lastFlushedSeq > 0)
    // 验证独立短上下文摘要：messages 只有 system + user 两条，未携带主对话历史
    const chatBody = mock.state.bodies.at(-1)
    assert.equal(chatBody.messages.length, 2)
    assert.equal(chatBody.messages[0].role, 'system')

    // 4. 带图片消息落盘：图片文件复制到 images/ 且摘要请求包含多模态 image_url
    fake.emit(sid, 'user/message', {
      role: 'user',
      content: [
        { type: 'text', text: '顾客发了张瑕疵照片，问能不能赔5元' },
        { type: 'image', attachment: { attachmentId: 'img_test_01', mediaType: 'image/png', width: 100, height: 80 } },
      ],
      source: { kind: 'user', rpcId: 'img-1' },
    })
    fake.emit(sid, 'assistant/message', {
      usage: { inputTokens: 64000 },
      message: { role: 'assistant', content: [{ type: 'text', text: '收到图，建议协商补偿3元。' }] },
    })
    const imgFlush = await post(bridge('flushNow'), { sessionId: sid })
    assert.equal(imgFlush.ok, true, JSON.stringify(imgFlush))
    const imageFiles = await fs.readdir(path.join(memoryDir, 'images'))
    assert.ok(imageFiles.some((f) => f.endsWith('.png')), 'images/ 下应有复制的 .png 原图')
    const lastBody = mock.state.bodies.at(-1)
    assert.ok(Array.isArray(lastBody.messages[1].content), 'auto 视觉模式应发送多模态图片')
    assert.ok(lastBody.messages[1].content.some((c) => c.type === 'image_url'))
    const handoffAfterImg = await fs.readFile(path.join(memoryDir, 'HANDOFF.md'), 'utf8')
    assert.match(handoffAfterImg, /images\//)

    // 5. 摘要失败时快照模式不覆盖 HANDOFF、不推进游标，但写应急原文日志
    const goodHandoff = await fs.readFile(path.join(memoryDir, 'HANDOFF.md'), 'utf8')
    const seqBeforeFail = (await post(bridge('describe'), { sessionId: sid })).session.binding.lastFlushedSeq
    fake.emit(sid, 'user/message', { role: 'user', content: [{ type: 'text', text: '这单先别发货！' }], source: { kind: 'user', rpcId: 'u-new' } })
    mock.state.failSummary = true
    const failRes = await post(bridge('flushNow'), { sessionId: sid })
    assert.equal(failRes.ok, false)
    assert.ok(failRes.emergencyLogPath)
    const unchangedHandoff = await fs.readFile(path.join(memoryDir, 'HANDOFF.md'), 'utf8')
    assert.equal(unchangedHandoff, goodHandoff, '摘要失败绝不能覆盖上一份好快照')
    const seqAfterFail = (await post(bridge('describe'), { sessionId: sid })).session.binding.lastFlushedSeq
    assert.equal(seqAfterFail, seqBeforeFail, '快照模式摘要失败游标不得推进，下次自动重试')
    const logsFiles = await fs.readdir(path.join(memoryDir, 'logs'))
    assert.ok(logsFiles.some((f) => f.includes('emergency')), '应急原文日志应已写盘')
    mock.state.failSummary = false

    // 6. 切到纯追加 append 模式测试（含游标续上失败区间那条“这单先别发货”）
    await post(bridge('save'), { patch: { writeMode: 'append' } })
    const appRes = await post(bridge('flushNow'), { sessionId: sid })
    assert.equal(appRes.ok, true)
    const summaryMd = await fs.readFile(path.join(memoryDir, 'summary.md'), 'utf8')
    assert.match(summaryMd, /模拟摘要/)
    const lastPromptText = mock.state.bodies.at(-1).messages[1].content
    assert.ok(JSON.stringify(lastPromptText).includes('这单先别发货'), '游标未推进使上次失败漏掉的消息在本次补回来了')
    await post(bridge('save'), { patch: { writeMode: 'snapshot' } })

    // 7. 一键交接：落盘 -> 封存旧会话 -> 创建新会话并继承模型/工作区 -> 自动投递读记忆指令 -> 拦截旧会话 step
    const handoffRes = await post(bridge('handoffNow'), { sessionId: sid })
    assert.equal(handoffRes.ok, true, JSON.stringify(handoffRes))
    assert.ok(handoffRes.newSessionId)
    assert.ok(fake.cancelled.some((c) => c.sid === sid), '旧会话 agent.cancel 应被调用')

    const afterDesc = await post(bridge('describe'), { sessionId: sid })
    assert.equal(afterDesc.session.binding.handedOff, true)
    assert.equal(afterDesc.session.binding.enabled, false)

    // 旧会话 pre-step 被拦截（next 不被调用），新会话 pre-step 正常放行
    assert.equal(await fake.preStepAllows(sid), false, '已交接旧会话的模型 step 必须被拒绝')
    assert.equal(await fake.preStepAllows(handoffRes.newSessionId), true, '新会话不应被拦截')

    // 新会话收到首条真实用户消息（followup），内容包含快照路径与防重复提示
    const nf = fake.followups[handoffRes.newSessionId] || []
    assert.equal(nf.length, 1, '新会话应收到且只收到一条自动启动消息')
    assert.match(nf[0].content[0].text, /HANDOFF\.md/)
    assert.match(nf[0].content[0].text, /重复/)

    // 新会话自动继承了同一个记忆文件夹绑定
    const newDesc = await post(bridge('describe'), { sessionId: handoffRes.newSessionId })
    assert.equal(newDesc.session.binding.enabled, true)
    assert.equal(path.resolve(newDesc.session.binding.folderDir), path.resolve(memoryDir))
  } finally {
    await fake.dispose()
    await closeServer(bridgeServer)
    await closeServer(mock.server)
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 })
  }
})
