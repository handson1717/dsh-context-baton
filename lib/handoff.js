import path from 'node:path'

/**
 * 防套娃熔断：判断一个会话是否允许执行自动交接。
 * binding 需包含: enabled, handedOff, lastHandoffAt, lastHandoffSeq, currentMaxSeq
 */
export function shouldAutoHandoff(binding, options = {}) {
  if (!binding || binding.enabled !== true || binding.handedOff === true) return false
  const nowMs = options.nowMs ?? Date.now()
  const minIntervalMs = options.minIntervalMs ?? 600000
  const minNewMessages = options.minNewMessages ?? 10
  const lastHandoffAt = Number(binding.lastHandoffAt || 0)
  const lastHandoffSeq = Number(binding.lastHandoffSeq ?? binding.lastFlushedSeq ?? 0)
  const currentMaxSeq = Number(binding.currentMaxSeq || 0)
  const elapsedOk = lastHandoffAt === 0 || nowMs - lastHandoffAt >= minIntervalMs
  const progressedOk = currentMaxSeq - lastHandoffSeq >= minNewMessages
  return elapsedOk && progressedOk
}

/**
 * 严格按顺序执行交接四步（所有副作用函数由调用方注入，便于离线测试精确验证顺序与失败分支）：
 *   1. flushFinal: 先强制完整落盘（若失败则抛错，绝不继续封存旧会话）
 *   2. sealOld: 封存旧会话（停止 agent + 在 state 标记 handedOff）
 *   3. createNext: 创建新会话并继承 cwd / workspace / 模型（若失败返回 oldSealed: true 让上层明确告警，不丢记忆）
 *   4. promptNext: 向新会话投递启动指令并唤醒它读记忆继续干活
 * 返回 { ok, newSessionId, snapshotPath, flushedPath, error?, oldSealed }
 */
export async function executeHandoff(steps, params) {
  const { sessionId, folderDir } = params
  const out = { ok: false, newSessionId: null, snapshotPath: '', flushedPath: '', oldSealed: false }

  // 第 1 步：落盘（必须先成功写盘）
  const flushRes = await steps.flushFinal(params)
  if (!flushRes || flushRes.ok !== true) {
    out.error = '交接前最终落盘未完成：' + String(flushRes?.error || '未知原因') + '（为保护数据，未封存当前会话）'
    return out
  }
  out.flushedPath = flushRes.writtenPath || path.join(folderDir, 'HANDOFF.md')
  out.snapshotPath = flushRes.snapshotPath || out.flushedPath

  // 第 2 步：封存旧会话
  await steps.sealOld(params, flushRes)
  out.oldSealed = true

  // 第 3 步：创建新会话（带继承参数）
  let created
  try {
    created = await steps.createNext(params, flushRes)
  } catch (err) {
    out.error = `旧会话已安全落盘并封存，但新建续接会话失败：${String(err?.message || err)}。记忆已保存在 ${out.flushedPath}，可手动新建对话读取。`
    return out
  }
  const newSessionId = created?.sessionId || created
  if (!newSessionId) {
    out.error = `旧会话已落盘封存，但创建新会话未返回有效 sessionId。记忆在 ${out.flushedPath}。`
    return out
  }
  out.newSessionId = String(newSessionId)

  // 第 4 步：向新会话投递记忆续接指令（失败则旧会话已封存、新会话已存在，提示用户手动进新会话发一句读记忆即可）
  try {
    await steps.promptNext(params, created, out.snapshotPath)
  } catch (err) {
    out.error = `新会话 ${out.newSessionId} 已创建，但自动投递启动指令失败：${String(err?.message || err)}。请手动打开该会话发送“读 ${out.snapshotPath} 并继续”。`
    // 新会话已建好只是首条消息没投成，仍返回 ok: true 并附带 warning 更合适？不，明确标 warning 让 UI 提醒用户。
    out.warning = out.error
  }

  out.ok = true
  return out
}
