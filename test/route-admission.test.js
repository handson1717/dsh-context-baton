import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'

import { apply } from '../lib/index.js'

async function collectRoutes() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-route-'))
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
      return undefined
    },
    inject(_deps, cb) { return cb({ webServer, clientModules: null }) },
    on() {},
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, { enabled: true, stateDir: path.join(tmpDir, 'state'), defaultParentDir: path.join(tmpDir, 'mem-parent') })
  await new Promise((r) => setTimeout(r, 50))
  return routes
}

async function callRoute(route, headers = {}, remote = '127.0.0.1') {
  let status = 0
  let body = ''
  const fakeRes = {
    writeHead(s) { status = s },
    end(s) { body += s || '' },
  }
  const buf = Buffer.from('{}')
  await route.handler(
    {
      method: 'POST',
      headers,
      socket: { remoteAddress: remote },
      on(ev, cb) {
        if (ev === 'data') queueMicrotask(() => cb(buf))
        else if (ev === 'end') queueMicrotask(cb)
      },
    },
    fakeRes,
  )
  return { status, body }
}

test('HTTP bridge 全部声明 auth: required 且拒绝跨站/跨源/非本机请求', async () => {
  const routes = await collectRoutes()
  assert.ok(routes.size >= 10, '应注册正常 bridge 路由')
  assert.equal(routes.has('/api/dsh-context-baton/_test'), false, '未开 DMM_TEST_HOOKS 时不注册测试后门')
  for (const [p, r] of routes) {
    assert.equal(r.auth, 'required', `${p} 必须声明 auth: required`)
    assert.ok(p.startsWith('/api/dsh-context-baton/'), `${p} 前缀应已改名`)
  }

  const statusRoute = routes.get('/api/dsh-context-baton/status')

  // 同机同源正常调用可到达业务逻辑
  const okRes = await callRoute(statusRoute, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' })
  assert.equal(okRes.status, 200)

  // Sec-Fetch-Site: cross-site 一律拒绝
  const csrf = await callRoute(statusRoute, { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' })
  assert.equal(csrf.status, 403)

  // 恶意网页（如其他端口的本地页面 localhost:9999）跨源 Origin 拒绝
  const crossPort = await callRoute(statusRoute, { host: '127.0.0.1:3080', origin: 'http://localhost:9999' })
  assert.equal(crossPort.status, 403)

  // 非本机来源 IP 拒绝
  const remoteIp = await callRoute(statusRoute, { host: '127.0.0.1:3080' }, '203.0.113.10')
  assert.equal(remoteIp.status, 403)
})
