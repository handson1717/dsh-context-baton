import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 离线 link 安装 / 卸载 dsh-context-baton 到 DSH profile（官方 bundle 挂载模式）。
 * 不调用 pnpm、不发任何网络请求，避免 pnpm add 连带重新解析其他 GitHub 依赖失败。
 * 不修改根 cordis.patch.yml（插件 bundle 自带的 cordis.patch.yml 用 - insert 自动挂载）。
 */
const mode = process.argv[2] || 'install'
const defaultProfile = path.join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop')
const profileDir = process.argv[3] || defaultProfile
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const pkgJsonPath = path.join(profileDir, 'package.json')
const patchYmlPath = path.join(profileDir, 'cordis.patch.yml')
if (!fs.existsSync(pkgJsonPath)) {
  console.error(`package.json not found in profile: ${profileDir}`)
  process.exit(1)
}

// 1. 备份到插件源码上级目录下的 backups 文件夹（自动备份 profile 配置）
const backupsDir = path.join(path.dirname(pkgDir), 'backups')
fs.mkdirSync(backupsDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
fs.copyFileSync(pkgJsonPath, path.join(backupsDir, `package.json.${stamp}.bak`))
if (fs.existsSync(patchYmlPath)) {
  fs.copyFileSync(patchYmlPath, path.join(backupsDir, `cordis.patch.yml.${stamp}.bak`))
}
console.log(`Backed up profile configs to ${backupsDir} (stamp ${stamp})`)

const manifest = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
manifest.dependencies = manifest.dependencies || {}
manifest.dsh = manifest.dsh || {}
manifest.dsh.profile = manifest.dsh.profile || {}
let bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles.slice() : []

const linkPath = path.join(profileDir, 'node_modules', 'dsh-context-baton')
const legacyLinkPath = path.join(profileDir, 'node_modules', 'dsh-memory-manager')

function removeLegacy() {
  delete manifest.dependencies['dsh-memory-manager']
  bundles = bundles.filter((b) => b !== 'dsh-memory-manager')
  if (fs.existsSync(legacyLinkPath)) {
    const st = fs.lstatSync(legacyLinkPath)
    if (st.isSymbolicLink()) fs.unlinkSync(legacyLinkPath)
  }
}

if (mode === 'install') {
  removeLegacy()
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  if (fs.existsSync(linkPath)) {
    const st = fs.lstatSync(linkPath)
    if (!st.isSymbolicLink()) {
      console.error('node_modules/dsh-context-baton is a real folder (installed via UI copy). Please uninstall it in DSH plugin UI first.')
      process.exit(1)
    }
    fs.unlinkSync(linkPath)
  }
  fs.symlinkSync(pkgDir, linkPath, 'junction')
  manifest.dependencies['dsh-context-baton'] = 'link:' + pkgDir
  if (!bundles.includes('dsh-context-baton')) bundles.push('dsh-context-baton')
  console.log(`Junction created: ${linkPath} -> ${pkgDir}`)
} else if (mode === 'uninstall') {
  removeLegacy()
  delete manifest.dependencies['dsh-context-baton']
  bundles = bundles.filter((b) => b !== 'dsh-context-baton')
  if (fs.existsSync(linkPath)) {
    const st = fs.lstatSync(linkPath)
    if (st.isSymbolicLink()) fs.unlinkSync(linkPath)
  }
  console.log('Removed junction and package.json entries.')
} else {
  console.error(`Unknown mode: ${mode}`)
  process.exit(1)
}

manifest.dsh.profile.bundles = bundles
const tmp = pkgJsonPath + '.tmp-mem'
fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
fs.renameSync(tmp, pkgJsonPath)
console.log(`dsh.profile.bundles now includes dsh-context-baton: ${bundles.includes('dsh-context-baton')}`)
console.log('Done. Restart DSH (fully quit tray icon) for changes to take effect.')
