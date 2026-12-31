import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

test('feedbackInfo 返回完整环境与日志，且不泄露 API Key 和本机用户名路径', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dcb-fb-'))
  const routes = new Map()
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  }
  const ctx = {
    get(name) { return name === 'webServer' ? webServer : undefined },
    inject(_deps, cb) { return cb({ webServer, clientModules: null }) },
    on() {},
    logger: { info() {}, warn() {}, error() {} },
  }
  const fakeKey = 'FAKE-SECRET-TOKEN-FOR-TEST-987654'
  apply(ctx, {
    enabled: true,
    stateDir: path.join(tmpDir, 'state'),
    defaultParentDir: path.join(tmpDir, 'mem-parent'),
    summaryApiKey: fakeKey,
  })

  const route = routes.get('/api/dsh-context-baton/feedbackInfo')
  assert.ok(route, 'feedbackInfo 路由已注册')
  assert.notEqual(route.auth, 'anonymous', '反馈接口必须受宿主登录准入保护')

  let body = ''
  await route.handler(
    { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on(ev, cb) { if (ev === 'data') queueMicrotask(() => cb(Buffer.from('{}'))); else if (ev === 'end') queueMicrotask(cb) } },
    { writeHead() {}, end(s) { body += s || '' } },
  )
  const res = JSON.parse(body)
  assert.equal(res.ok, true)
  assert.ok(res.text.includes('【dsh-context-baton 反馈信息】'))
  assert.ok(res.text.includes('0.1.0'), '包含插件版本号')
  assert.ok(res.text.includes('最近插件日志'), '包含日志片段')
  assert.ok(!res.text.includes(fakeKey), '绝不包含 summaryApiKey 明文')
  assert.ok(!res.text.includes(os.homedir()), '不包含真实用户主目录路径')
  assert.ok(res.text.includes('<用户目录>'), '路径统一脱敏为 <用户目录>')
  assert.ok(res.text.includes('已手动配置（值已隐藏）'), '只提示 Key 已设置不输出值')
})
