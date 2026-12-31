import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('confirm 模式防连落：自动落一次后歇着，手动封存解锁，水位回落也自动解锁', async () => {
  let summaryCalls = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      summaryCalls++
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: `# 快照\n已完成测试记录 ${summaryCalls}，等待用户处理。` } }],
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

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-latch-'))
  const routes = new Map()
  const listeners = []
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  }

  const events = []
  let seqCounter = 0
  const pushEvent = (type, data) => {
    const ev = { seq: seqCounter++, type, data }
    events.push(ev)
    // 与真实宿主一致：事件写入会话日志的同时广播 session/event
    for (const fn of listeners) fn(session, ev)
    return ev
  }
  // 初始 3 条真实用户对话 + 一条高占用助手消息（120000 / 131072，剩余约 11K < 16K 阈值）
  for (let i = 0; i < 3; i++) pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `虚构盘点记录第 ${i} 条` }] })
  pushEvent('assistant/message', { usage: { inputTokens: 120000, cacheReadTokens: 0 } })

  const session = {
    id: 's-latch-1',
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
    on(name, fn) { if (name === 'session/event') listeners.push(fn) },
    logger: { info() {}, warn() {}, error() {} },
  }

  const memDir = path.join(tmpDir, 'mem')
  apply(ctx, {
    enabled: true,
    stateDir: path.join(tmpDir, 'state'),
    defaultParentDir: path.join(tmpDir, 'mem-parent'),
    handoffMode: 'confirm',
    minRemainingTokens: 16384,
    minNewMessages: 2,
    minNewTokens: 10,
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
  const emitStepEnd = () => {
    for (const fn of listeners) fn(session, { type: 'step/end', seq: seqCounter })
  }

  try {
    await callBridge('bind', { sessionId: session.id, enabled: true, folderDir: memDir })
    await sleep(200)

    // 1) 第一次步末触发：应该自动落盘 1 次
    emitStepEnd()
    await sleep(2600)
    assert.equal(summaryCalls, 1, '第一次越线应自动落盘一次')
    let b = (await callBridge('describe', { sessionId: session.id })).session.binding
    assert.equal(b.flushCount, 1)
    assert.equal(b.handoffReady, true, 'confirm 自动落盘后应进入歇着锁定')

    // 2) 危险水位继续聊新增多条：第二次不应再自动落盘
    pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '后续新增第 4 条' }] })
    pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '后续新增第 5 条' }] })
    emitStepEnd()
    await sleep(2400)
    assert.equal(summaryCalls, 1, '歇着锁定期间即使新增消息也不应连落')

    // 3) 手动点「立马封存记忆」：应能正常写入并解除歇着锁
    const m = await callBridge('flushNow', { sessionId: session.id })
    assert.equal(m.ok, true, JSON.stringify(m))
    assert.equal(summaryCalls, 2, '手动封存不受锁限制')
    b = (await callBridge('describe', { sessionId: session.id })).session.binding
    assert.equal(b.handoffReady, false, '手动封存成功后应解锁')

    // 4) 解锁后再次越线会自动落一次（回到 3 次），然后再次歇着
    pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '再次新增甲' }] })
    pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '再次新增乙' }] })
    emitStepEnd()
    await sleep(2400)
    assert.equal(summaryCalls, 3, '手动解锁后再次越线应恢复一次自动落盘')
    assert.equal((await callBridge('describe', { sessionId: session.id })).session.binding.handoffReady, true)

    // 5) 水位降回安全区（例如手动压缩到 2 万 token）：自动解锁但低水位不触发落盘
    pushEvent('assistant/message', { usage: { inputTokens: 20000, cacheReadTokens: 0 } })
    emitStepEnd()
    await sleep(2400)
    assert.equal(summaryCalls, 3, '降回安全区本身不应触发自动落盘')
    assert.equal((await callBridge('describe', { sessionId: session.id })).session.binding.handoffReady, false, '水位降回安全区后锁应已自动解除')

    await callBridge('bind', { sessionId: session.id, enabled: false })
    assert.ok(fs.existsSync(path.join(memDir, 'HANDOFF.md')))
  } finally {
    server.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})
