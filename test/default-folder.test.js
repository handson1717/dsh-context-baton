import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { DEFAULT_MEMORY_FOLDER_NAME } from '../lib/config.js'

function makeHarness(tmpDir, extraCfg = {}) {
  const routes = new Map()
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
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
  apply(ctx, {
    enabled: true,
    stateDir: path.join(tmpDir, 'state'),
    defaultParentDir: path.join(tmpDir, 'mem-parent'),
    ...extraCfg,
  })
  const call = async (name, payload = {}) => {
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
  return { call }
}

test('默认文件夹名字带括号：记忆文件夹（默认创建），默认父目录在 ~/.dsh/dsh-context-baton 下', () => {
  assert.equal(DEFAULT_MEMORY_FOLDER_NAME, '记忆文件夹（默认创建）')
})

test('插件启动自动创建默认记忆文件夹并登记到目录候选列表', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-def-'))
  try {
    const { call } = makeHarness(tmpDir)
    await new Promise((r) => setTimeout(r, 300))
    const expectedDir = path.join(tmpDir, 'mem-parent', '记忆文件夹（默认创建）')
    assert.equal(fs.existsSync(path.join(expectedDir, 'HANDOFF.md')), true, '启动后应自动生成默认文件夹与 HANDOFF.md')
    const st = await call('describe', {})
    assert.ok(st.folders.some((f) => path.resolve(f.dir) === path.resolve(expectedDir) && f.exists === true))
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('开启开关不传 folderDir 时自动绑定到默认「记忆文件夹（默认创建）」，显式传目录时仍尊重用户选择', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcb-bind-'))
  try {
    const { call } = makeHarness(tmpDir)
    const expectedDir = path.join(tmpDir, 'mem-parent', '记忆文件夹（默认创建）')
    const r1 = await call('bind', { sessionId: 's-default-bind', enabled: true })
    assert.equal(r1.ok, true, JSON.stringify(r1))
    assert.equal(path.resolve(r1.session.binding.folderDir), path.resolve(expectedDir))
    assert.equal(fs.existsSync(expectedDir), true)

    const customDir = path.join(tmpDir, 'my-own-folder')
    const r2 = await call('bind', { sessionId: 's-custom-bind', enabled: true, folderDir: customDir })
    assert.equal(path.resolve(r2.session.binding.folderDir), path.resolve(customDir))
    await call('bind', { sessionId: 's-default-bind', enabled: false })
    await call('bind', { sessionId: 's-custom-bind', enabled: false })
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})
