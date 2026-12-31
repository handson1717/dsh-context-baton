import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 生成 DSH 官方「自定义插件索引」（format: 1）的 index.json。
 * 适用于不使用 GitHub、不使用公共 npm 的分发方式：代码放在任意 HTTPS Git 仓库（例如 Gitee）。
 *
 * 用法：
 *   node scripts/make-index.mjs --repo https://gitee.com/你的用户名/dsh-context-baton --commit <40位提交SHA> [--author 昵称] [--out ./index.json]
 *
 * 生成的 index.json 放到任意支持 HTTPS 直接返回 JSON 的地址（对象存储、静态网页托管、自建服务器等），
 * 用户在 DSH「设置 → 插件 → 实验性插件」开启「自定义插件索引」后添加该 URL 即可安装。
 */

const args = process.argv.slice(2)
function opt(name) {
  const i = args.indexOf('--' + name)
  return i !== -1 ? args[i + 1] : undefined
}

const repo = (opt('repo') || '').replace(/\/+$/, '')
const commit = opt('commit') || ''
const author = opt('author')
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
const outPath = path.resolve(opt('out') || path.join(process.cwd(), 'index.json'))

if (!/^https:\/\/.+\/.+/u.test(repo) || /\.(tgz|tar\.gz)$/iu.test(repo)) {
  console.error('请用 --repo 传入 HTTPS Git 仓库地址（例如 https://gitee.com/user/dsh-context-baton），不能是压缩包地址。')
  process.exit(1)
}
if (!/^[0-9a-f]{40}$/u.test(commit)) {
  console.error('请用 --commit 传入 40 位小写十六进制提交 SHA（在仓库目录执行 git rev-parse HEAD 获取）。')
  process.exit(1)
}

// 内联 SVG 图标（小于 32 KiB，符合官方索引图标规范）
const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#eef2ff"/><circle cx="32" cy="32" r="18" fill="none" stroke="#4f46e5" stroke-width="5"/><path d="M20 36l8-8 6 6 10-12" fill="none" stroke="#4f46e5" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const icon = 'data:image/svg+xml;base64,' + Buffer.from(iconSvg, 'utf8').toString('base64')

const keywords = ['dsh', 'dsh-plugin', 'memory', 'context-handoff', 'lm-studio', 'basalt']
const doc = {
  format: 1,
  title: { zh: '专为解决本地模型上下文长度不够长，自动开启新对话并自动回忆：上下文快满时自动把关键内容写成可读 Markdown 记忆笔记，新会话自己读笔记接着聊。直连 Basalt / LM Studio 实载窗口，也支持一键交接，默认零提示词注入。', en: 'Built for local models with limited context windows: automatically opens a fresh session and recalls memory when context runs low. Saves key context as readable Markdown notes, probes real loaded windows on Basalt and LM Studio, and injects zero prompts by default.' },
  description: {
    zh: 'dsh-context-baton（记忆接力棒）的 DSH 自定义插件索引。',
    en: 'Custom DSH plugin index for dsh-context-baton.',
  },
  metadata: {
    categories: {
      memory: { title: { zh: '记忆', en: 'Memory' } },
    },
    labels: {},
    sortKeys: {},
  },
  plugins: [
    {
      name: pkg.name,
      title: { zh: '记忆接力棒（长期记忆交接）', en: 'Memory Baton (Context Handoff)' },
      description: {
        zh: '专为 DSH 打造的上下文接力与长期记忆：直连 Basalt / LM Studio 实载窗口监控剩余 token（含 KV 缓存），快满时由 AI 自主裁量写入可读 Markdown 与图片；支持一键或自动“落盘 → 封存旧会话 → 新会话读记忆续接”。默认零提示词注入，兼容 Basalt 与 LM Studio。',
        en: 'Context handoff and long-term memory built exclusively for DeepSeek Harness: reads real loaded context windows from Basalt and LM Studio (KV cache included) and writes AI-curated, human-readable Markdown snapshots and images before context runs out. Seamlessly seals the old session and resumes in a fresh one via one-click or automatic handoff. Zero prompt injection by default.',
      },
      icon,
      ...(author ? { author } : {}),
      keywords,
      metadata: {
        category: 'memory',
        keywords,
        labels: [],
        sortKeys: {},
      },
      versions: [
        {
          version: pkg.version,
          publishTimestamp: Math.floor(Date.now() / 1000),
          source: { type: 'git', url: repo, commit },
          engines: { dsh: pkg.dsh?.engines?.dsh || '>=0.4.0-rc.1' },
        },
      ],
    },
  ],
}

fs.writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8')
console.log('已生成 DSH 官方索引文件:', outPath)
console.log('下一步：把该 index.json 上传到支持 HTTPS 直接返回 JSON 的地址，然后在 DSH 自定义插件索引中添加它。')
