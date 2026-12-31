// 会话事件切片与格式化：从 DSH SessionEvent 中抽取真实对话并做预算裁剪

const SYSTEM_REMINDER_PREFIX = '<system-reminder>';
const SHORT_ID_MAX = 6;
const IMAGE_CONTEXT_MAX = 120;
const TOOL_ARGS_MAX = 140;
const TRUNCATE_MARK = '…[截断]';
const ITEM_LABEL_OVERHEAD = 30;

// 取会话 ID 的短标识：去掉 session- 前缀后只保留字母数字的前 6 位
export function shortIdOf(sessionId) {
  const raw = typeof sessionId === 'string'
    ? sessionId.replace(/^session-/, '')
    : String(sessionId ?? '');
  return raw.replace(/[^A-Za-z0-9]/g, '').slice(0, SHORT_ID_MAX) || 'sess';
}

function contentArrayOf(event) {
  const content = event?.data?.content;
  return Array.isArray(content) ? content : [];
}

function assistantContentArrayOf(event) {
  const content = event?.data?.message?.content;
  return Array.isArray(content) ? content : [];
}

function isTextBlock(part) {
  return part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0;
}

function isReminderText(text) {
  return text.trim().startsWith(SYSTEM_REMINDER_PREFIX);
}

function isImageBlock(part) {
  return part?.type === 'image' && Boolean(part.attachment ?? part);
}

// 判断是否为真实用户消息：排除 time-context、runtime-context 与系统提醒文本块
export function isRealUserEvent(event) {
  if (event?.type !== 'user/message') return false;
  if (event?.data?.source?.kind !== 'user') return false;
  const parts = contentArrayOf(event);
  return parts.some((part) => {
    if (isImageBlock(part)) return true;
    return isTextBlock(part) && !isReminderText(part.text);
  });
}

function collectText(parts, filterReminders) {
  return parts
    .filter((part) => isTextBlock(part) && (!filterReminders || !isReminderText(part.text)))
    .map((part) => part.text)
    .join('');
}

function collectImages(parts, contextText) {
  return parts
    .filter(isImageBlock)
    .map((part) => ({
      attachment: part.attachment ?? part,
      contextText: contextText.slice(0, IMAGE_CONTEXT_MAX),
    }));
}

// 将 arguments（JSON 字符串或对象）序列化为单行并截断到 140 字以内
function serializeToolArguments(args) {
  let raw;
  if (typeof args === 'string') {
    try {
      raw = JSON.stringify(JSON.parse(args));
    } catch {
      raw = args.replace(/\s+/g, ' ').trim();
    }
  } else if (args !== undefined && args !== null) {
    try {
      raw = JSON.stringify(args);
    } catch {
      raw = String(args).replace(/\s+/g, ' ').trim();
    }
  } else {
    raw = '';
  }
  raw = String(raw ?? '');
  if (raw.length <= TOOL_ARGS_MAX) return raw;
  return raw.slice(0, TOOL_ARGS_MAX - TRUNCATE_MARK.length) + TRUNCATE_MARK;
}

function collectToolCalls(parts, includeTools) {
  if (!includeTools) return [];
  return parts
    .filter((part) => part?.type === 'tool-call')
    .map((part) => {
      const name = part.name ?? part.toolName ?? 'unknown';
      return `调用工具 ${name}: ${serializeToolArguments(part.arguments)}`;
    });
}

// 按 seq 升序抽取用户与助手消息项；忽略其他事件类型与助手思考链
export function extractMessageItems(events, options = {}) {
  const { includeTools = true } = options;
  if (!Array.isArray(events)) return [];

  const items = [];
  for (const event of events) {
    if (isRealUserEvent(event)) {
      const parts = contentArrayOf(event);
      const text = collectText(parts, true);
      items.push({
        seq: event.seq,
        time: event.time,
        role: 'user',
        text,
        images: collectImages(parts, text),
        toolCalls: [],
      });
    } else if (event?.type === 'assistant/message') {
      const parts = assistantContentArrayOf(event);
      const text = collectText(parts, false);
      const images = collectImages(parts, text);
      const toolCalls = collectToolCalls(parts, includeTools);
      // 无正文、无工具调用、无图片的助手项不进入摘要
      if (!text && !images.length && !toolCalls.length) continue;
      items.push({
        seq: event.seq,
        time: event.time,
        role: 'assistant',
        text,
        images,
        toolCalls,
      });
    }
  }

  const seqOf = (item) => (typeof item.seq === 'number' && Number.isFinite(item.seq) ? item.seq : 0);
  return items.sort((a, b) => seqOf(a) - seqOf(b));
}

// 返回事件数组中的最大数值 seq，空数组或无数值时返回 0
export function maxSeqOf(events) {
  if (!Array.isArray(events)) return 0;
  let max = 0;
  for (const event of events) {
    const seq = event?.seq;
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > max) max = seq;
  }
  return max;
}

function roleLabelOf(role) {
  return role === 'user' ? '用户' : '助手';
}

function formatImageLine(image, notes) {
  const attachment = image?.attachment ?? {};
  const id = attachment.attachmentId ?? '';
  const path = (id && notes.get(id)) || `原图ID:${id || '未知'}`;
  return `  [图片] 保存路径：${path} 说明：${image?.contextText ?? ''}`;
}

// 将消息项格式化为多行摘要文本
export function formatTranscript(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const notes = options.imagePathNotes instanceof Map ? options.imagePathNotes : new Map();
  const lines = [];
  for (const item of items) {
    lines.push(`[#${item.seq} ${roleLabelOf(item.role)}] ${item.text ?? ''}`);
    for (const image of item.images ?? []) {
      lines.push(formatImageLine(image, notes));
    }
    for (const call of item.toolCalls ?? []) {
      lines.push(`  [工具] ${call}`);
    }
  }
  return lines.join('\n');
}

// 单条记录的预算开销：格式化长度再加上标签预留
function itemCostOf(item) {
  return formatTranscript([item]).length + ITEM_LABEL_OVERHEAD;
}

// 预算过小导致最后一项都超限时，截断最后一项使其落入预算
function truncateItemToFit(item, budget) {
  const base = formatTranscript([{ ...item, text: '' }]).length;
  let available = budget - base - TRUNCATE_MARK.length;
  if (available >= 0) {
    return { ...item, text: String(item.text ?? '').slice(0, available) + TRUNCATE_MARK };
  }
  // 先舍弃图片与工具附加行，只保留角色标签与正文
  const minimal = { seq: item.seq, role: item.role, text: '', images: [], toolCalls: [] };
  const minBase = formatTranscript([minimal]).length;
  available = budget - minBase - TRUNCATE_MARK.length;
  if (available >= 0) {
    return { ...minimal, text: String(item.text ?? '').slice(0, available) + TRUNCATE_MARK };
  }
  // 预算连截断标记都放不下时只保留正文片段
  available = budget - minBase;
  if (available >= 0) {
    return { ...minimal, text: String(item.text ?? '').slice(0, available) };
  }
  // 预算连角色标签都放不下时，至少保留最后 1 项
  return minimal;
}

// 在字符预算内优先保留最新的若干项，保持原顺序输出，至少保留最后 1 项
export function fitTranscriptToBudget(items, charBudget, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { items: [], omittedCount: 0, charLength: 0 };
  }
  const budget = Math.max(1, Math.floor(Number(charBudget) || 1));
  const last = items[items.length - 1];
  if (itemCostOf(last) > budget) {
    const selected = [truncateItemToFit(last, budget)];
    return {
      items: selected,
      omittedCount: items.length - 1,
      charLength: formatTranscript(selected, options).length,
    };
  }

  let total = 0;
  let start = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    const cost = itemCostOf(items[i]);
    if (total + cost > budget) break;
    total += cost;
    start = i;
  }
  const selected = items.slice(start);
  return {
    items: selected,
    omittedCount: start,
    charLength: formatTranscript(selected, options).length,
  };
}
