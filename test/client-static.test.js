import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

test('client.js 通过模拟 ModuleLoader 加载并注册两个官方插槽，组件首次渲染不抛错', async () => {
  const code = await fs.readFile(path.join(here, '..', 'client.js'), 'utf8')

  let loadedSpec = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(spec) {
        loadedSpec = spec
      },
    },
  }

  const fakeDocument = {
    getElementById: () => null,
    createElement: () => ({ style: {} }),
    head: { appendChild: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    body: {},
  }
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => undefined],
    useEffect: () => undefined,
    useLayoutEffect: () => undefined,
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init ?? null }),
  }

  const fn = new Function('window', 'document', 'localStorage', 'console', code)
  fn(fakeWindow, fakeDocument, { getItem: () => null, setItem: () => undefined }, { warn: () => undefined, log: () => undefined })

  assert.ok(loadedSpec, '__ModuleLoader__.load 应被调用')
  assert.equal(loadedSpec.id, 'dsh-context-baton')

  const registered = []
  const fakeSlotCtx = {
    slots: {
      inject: (slotName, cb) => cb(),
      register: (meta, Component) => {
        registered.push({ meta, Component })
        return () => undefined
      },
    },
  }

  const mod = loadedSpec.factory((name) => {
    if (name === 'react') return fakeReact
    if (name === 'react-dom') return { createPortal: (el) => el }
    throw new Error('未预期的 require: ' + name)
  })
  assert.deepEqual(mod.inject, ['slots'])
  mod.apply(fakeSlotCtx)

  const names = registered.map((r) => r.meta.name)
  assert.ok(names.includes('settings.section'))
  assert.ok(names.includes('conversation.input.left'))
  assert.ok(!names.includes('conversation.input.dock'), '不再使用旧的大白横条插槽')

  const settingsReg = registered.find((r) => r.meta.name === 'settings.section')
  const tree1 = settingsReg.Component({})
  assert.ok(tree1 && typeof tree1 === 'object')

  const pillReg = registered.find((r) => r.meta.name === 'conversation.input.left')
  const tree2 = pillReg.Component({ sessionId: 'session-test-1234' })
  assert.ok(tree2 && typeof tree2 === 'object')
  const tree2b = pillReg.Component({ session: { sessionId: 'session-test-1234' } })
  assert.ok(tree2b && typeof tree2b === 'object')

  // 无 sessionId 时胶囊开关不渲染
  const tree3 = pillReg.Component({})
  assert.equal(tree3, null)
})

test('胶囊弹层与设置页不再包含“父目录”术语或手动新建输入框，改用原生选目录窗口', async () => {
  const code = await fs.readFile(path.join(here, '..', 'client.js'), 'utf8')
  assert.ok(!code.includes('父目录'), '代码和界面文案中都不应再出现“父目录”')
  assert.ok(!code.includes('createAndBind') && !code.includes('createFolder'), '已去掉手动按名称新建输入框')
  assert.ok(code.includes('__DSH_DIRECTORY_PICKER__'), '接入官方原生选目录窗口')
  assert.ok(code.includes('从电脑里选文件夹…'), '弹层提供原生选目录按钮')
})
