import os from 'node:os'
import path from 'node:path'

/**
 * 插件全部默认配置。优先级：
 * 内置默认 < cordis.patch.yml 的 config < 设置页保存的 settings.json 覆盖项。
 */
export const DEFAULT_MEMORY_FOLDER_NAME = '记忆文件夹（默认创建）'

export function getDefaults() {
  return {
    enabled: true,
    // 新建记忆目录的默认父目录（默认自动在其下创建「记忆文件夹（默认创建）」）
    defaultParentDir: path.join(os.homedir(), '.dsh', 'dsh-context-baton'),

    // 水位触发：剩余 token 低于该安全余量即触发（面向大众，不限定百分比）
    minRemainingTokens: 16384,
    // 是否也在每个工具步骤结束 (step/end) 检查（防单轮暴涨）
    checkOnStepEnd: true,
    // 防抖最小增量：距上次落盘至少新增 N 条可记忆消息或 M token 才自动触发
    minNewMessages: 4,
    minNewTokens: 1500,

    // 写入模式：'snapshot'（滚动快照+日志）| 'append'（纯追加 summary.md）
    writeMode: 'snapshot',
    // 同目录多会话策略：'separate'（各写各文件，单会话时共用 HANDOFF.md）| 'sharedSection'（共享一份分段更新）
    multiSessionMode: 'separate',
    // 摘要目标篇幅（中文字符参考值，传给提示词模型）
    targetChars: 1500,
    // logs/ 下插件生成的归档日志保留份数，0 = 永久保留
    logRetentionCount: 30,

    // 记忆风格倾向：'auto'（AI 自主裁量，默认）| 'task' | 'companion' | 'custom'
    stylePreset: 'auto',
    customPrompt: '',

    // 摘要接口（标准 OpenAI 兼容 /chat/completions）
    // summaryBaseURL 留空 = 自动跟随主会话模型的 provider baseURL（本地后端时），或默认 1234
    summaryBaseURL: '',
    summaryApiKey: '',
    // summaryModel 留空 = 自动跟随主会话当前模型
    summaryModel: '',
    summaryMaxTokens: 2000,
    summaryTimeoutMs: 120000,
    summaryTemperature: 0.2,
    // 可选：部分本地推理支持 reasoning_effort（如 'low'/'none'），留空则不传该字段
    summaryReasoningEffort: '',
    // 图片给摘要模型的策略：'auto'（尝试带图，后端报不支持图片时自动降级纯文字重试）| 'on' | 'off'
    summaryVision: 'auto',
    maxSummaryImages: 6,

    // 手动强制覆盖主会话窗口值（>0 时跳过一切探测，直接用它）
    contextWindowOverride: 0,

    // 交接模式：'off'（只落盘不交接）| 'confirm'（落盘后提醒用户一键确认，默认）| 'auto'（全自动交接）
    handoffMode: 'confirm',
    // 自动交接防套娃熔断：距上次交接至少间隔毫秒 & 至少新增多少条真实对话消息
    handoffMinIntervalMs: 600000,
    handoffMinNewMessages: 10,
    // 自动交接后是否弹出桌面通知
  }
}

export function mergeConfig(ymlConfig = {}, overrides = {}) {
  const base = { ...getDefaults(), ...(ymlConfig && typeof ymlConfig === 'object' ? ymlConfig : {}), ...(overrides && typeof overrides === 'object' ? overrides : {}) }
  return sanitizeConfig(base)
}

function numOr(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function sanitizeConfig(c) {
  const d = getDefaults()
  const out = { ...c }
  out.enabled = c.enabled !== false
  out.defaultParentDir = typeof c.defaultParentDir === 'string' && c.defaultParentDir.trim() ? c.defaultParentDir.trim() : d.defaultParentDir
  out.minRemainingTokens = Math.round(numOr(c.minRemainingTokens, d.minRemainingTokens, 256, 10000000))
  out.checkOnStepEnd = c.checkOnStepEnd !== false
  out.minNewMessages = Math.round(numOr(c.minNewMessages, d.minNewMessages, 0, 1000000))
  out.minNewTokens = Math.round(numOr(c.minNewTokens, d.minNewTokens, 0, 100000000))
  out.writeMode = c.writeMode === 'append' ? 'append' : 'snapshot'
  out.multiSessionMode = c.multiSessionMode === 'sharedSection' ? 'sharedSection' : 'separate'
  out.targetChars = Math.round(numOr(c.targetChars, d.targetChars, 200, 20000))
  out.logRetentionCount = Math.round(numOr(c.logRetentionCount, d.logRetentionCount, 0, 100000))
  out.stylePreset = ['auto', 'task', 'companion', 'custom'].includes(c.stylePreset) ? c.stylePreset : 'auto'
  out.customPrompt = typeof c.customPrompt === 'string' ? c.customPrompt : ''
  out.summaryBaseURL = typeof c.summaryBaseURL === 'string' ? c.summaryBaseURL.trim() : ''
  out.summaryApiKey = typeof c.summaryApiKey === 'string' ? c.summaryApiKey.trim() : ''
  out.summaryModel = typeof c.summaryModel === 'string' ? c.summaryModel.trim() : ''
  out.summaryMaxTokens = Math.round(numOr(c.summaryMaxTokens, d.summaryMaxTokens, 64, 32768))
  out.summaryTimeoutMs = Math.round(numOr(c.summaryTimeoutMs, d.summaryTimeoutMs, 5000, 600000))
  out.summaryTemperature = numOr(c.summaryTemperature, d.summaryTemperature, 0, 2)
  out.summaryReasoningEffort = typeof c.summaryReasoningEffort === 'string' ? c.summaryReasoningEffort.trim() : ''
  out.summaryVision = ['auto', 'on', 'off'].includes(c.summaryVision) ? c.summaryVision : 'auto'
  out.maxSummaryImages = Math.round(numOr(c.maxSummaryImages, d.maxSummaryImages, 0, 32))
  out.contextWindowOverride = Math.round(numOr(c.contextWindowOverride, 0, 0, 10000000))
  out.handoffMode = ['off', 'confirm', 'auto'].includes(c.handoffMode) ? c.handoffMode : 'confirm'
  out.handoffMinIntervalMs = Math.round(numOr(c.handoffMinIntervalMs, d.handoffMinIntervalMs, 60000, 86400000))
  out.handoffMinNewMessages = Math.round(numOr(c.handoffMinNewMessages, d.handoffMinNewMessages, 1, 10000))
  return out
}
