import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

/**
 * 插件自有存储（settings.json 面板设置覆盖、state.json 会话绑定与记忆文件夹登记表）。
 * 读写同步进内存、异步串行原子落盘，不触碰 DSH 自身的 settings/CAS 配置，绝不与宿主配置打架。
 */
export function createStore(stateDir) {
  const dir = path.resolve(stateDir)
  const settingsPath = path.join(dir, 'settings.json')
  const statePath = path.join(dir, 'state.json')

  fs.mkdirSync(dir, { recursive: true })

  function readJson(file, fallback) {
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : fallback
    } catch {
      return fallback
    }
  }

  let settingsOverrides = readJson(settingsPath, {})
  const loaded = readJson(statePath, { version: 1, bindings: {}, folders: [] })
  let bindings = loaded.bindings && typeof loaded.bindings === 'object' ? loaded.bindings : {}
  let folders = Array.isArray(loaded.folders) ? loaded.folders.filter((x) => typeof x === 'string') : []

  const queues = new Map()
  function persist(file, getPayload) {
    const prev = queues.get(file) || Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const payload = JSON.stringify(getPayload(), null, 2)
        const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
        await fsp.writeFile(tmp, payload, 'utf8')
        await fsp.rename(tmp, file)
      })
      .catch((err) => {
        // 持久化失败只记内存/控制台，不影响业务返回；调用方可通过 flushPersist 获知
        console.error('[dsh-context-baton] 存储写入失败:', String(err?.message || err))
      })
    queues.set(file, next)
    return next
  }

  function saveState() {
    return persist(statePath, () => ({ version: 1, bindings, folders }))
  }

  function saveSettings() {
    return persist(settingsPath, () => settingsOverrides)
  }

  return {
    stateDir: dir,
    getSettingsOverrides() {
      return { ...settingsOverrides }
    },
    async saveSettingsOverrides(patch) {
      settingsOverrides = { ...settingsOverrides, ...(patch || {}) }
      await saveSettings()
      return { ...settingsOverrides }
    },
    getBinding(sessionId) {
      const b = bindings[sessionId]
      return b ? { ...b } : undefined
    },
    listBindings() {
      return Object.values(bindings).map((b) => ({ ...b }))
    },
    async updateBinding(sessionId, patch) {
      if (!sessionId) throw new Error('sessionId 不能为空')
      const prev = bindings[sessionId] || {}
      bindings[sessionId] = { ...prev, ...patch, sessionId, updatedAt: Date.now() }
      await saveState()
      return { ...bindings[sessionId] }
    },
    async deleteBinding(sessionId) {
      if (bindings[sessionId]) {
        delete bindings[sessionId]
        await saveState()
      }
    },
    getFolders() {
      return [...folders]
    },
    async addFolder(dirPath) {
      const norm = path.resolve(dirPath)
      if (!folders.some((f) => path.resolve(f).toLowerCase() === norm.toLowerCase())) {
        folders.push(norm)
        await saveState()
      }
      return [...folders]
    },
    async removeFolderRegistration(dirPath) {
      const norm = path.resolve(dirPath).toLowerCase()
      folders = folders.filter((f) => path.resolve(f).toLowerCase() !== norm)
      await saveState()
      return [...folders]
    },
    async flushPersist() {
      await Promise.all(queues.values())
    },
  }
}
