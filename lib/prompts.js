// 摘要提示词构造：system 准则、user 输入与续接消息

export const STYLE_PRESETS = Object.freeze(['auto', 'task', 'companion', 'custom']);

const CORE_PRINCIPLE =
  '你即将彻底失去对当前对话的记忆。你的任务是把对话片段中值得长期保留的信息写进一份 Markdown 笔记，' +
  '让下一个完全看不到历史对话的 AI 仅凭这份笔记就能准确接手。';

const BASE_RULES = [
  '底线规则（必须严格遵守）：',
  'a. 具体对象一个不能丢：人名/顾客昵称或ID/对方称呼、具体文件路径、具体事项，禁止用某客户、相关文件等模糊指代替代已知名字。',
  'b. 数字与承诺必须原样保留：报价、优惠价、金额、时间期限、尺寸数量、答应对方的条件。',
  'c. 严格区分三类状态：①已经完成且【绝对不可重复执行】的外部动作（尤其已经对外发出的聊天消息/报价/下单/付款/点击发布/已写入磁盘的修改）②正在等待对方回复、不能催也不能替对方决定的事 ③下一步立刻要做的事。',
  'd. 剔除寒暄客套、重复试探与无意义报错刷屏；不确定或没发生的事不要编造。',
  'e. 不要讨论或猜测我自己是什么模型/跑在什么软件里等无关身份信息。',
].join('\n');

const AUTO_STYLE =
  '风格倾向：请你自己判断什么该写什么不该写，并根据当前场景自行设计最合适的标题和结构' +
  '（例如客服场景可列出顾客跟进表，技术场景可列文件与决策）。';

const TASK_STYLE = [
  '风格倾向（任务协作）：额外侧重任务目标、已验证结果、关键决策原因、待办顺序、坑与未决问题、关键文件路径，' +
  '让接手者能按优先级直接继续推进。',
].join('\n');

const COMPANION_STYLE = [
  '风格倾向（陪伴养成/养角色聊天）：额外侧重关系与情感状态、彼此喜好与雷点、' +
  '对方/角色的口吻锚点（自称、专属称呼、口癖）、带日期或时间顺序的难忘共同瞬间、专属梗与未完成约定；' +
  '情感与瞬间细节优先于事务流水账。',
].join('\n');

function styleSectionOf(stylePreset, customPrompt) {
  if (stylePreset === 'task') return TASK_STYLE;
  if (stylePreset === 'companion') return COMPANION_STYLE;
  if (stylePreset === 'custom') {
    const custom = typeof customPrompt === 'string' ? customPrompt.trim() : '';
    return custom
      ? `用户自定义记忆准则（追加在底线规则之后，与底线规则同时生效）：\n${custom}`
      : AUTO_STYLE;
  }
  return AUTO_STYLE;
}

// 构造摘要 system 提示词
export function buildSummarySystemPrompt(options = {}) {
  const {
    stylePreset = 'auto',
    customPrompt = '',
    targetChars = 1200,
    mode = 'snapshot',
  } = options;

  const outputRule = mode === 'append'
    ? `本次为追加模式：只总结本次新增片段，不必重复此前已记录的内容；篇幅参考约 ${targetChars} 字以内。`
    : `本次为快照模式：在保留上一份快照中仍有价值的信息的基础上融合新进展做滚动修订` +
      '（允许淘汰过时琐碎的临时细节，但不得轻易丢失核心关系/关键承诺/重要决策）；' +
      `篇幅目标约 ${targetChars} 字以内。`;

  return [
    CORE_PRINCIPLE,
    '',
    BASE_RULES,
    '',
    styleSectionOf(stylePreset, customPrompt),
    '',
    outputRule,
    '输出约束：直接输出 Markdown 正文，不要输出 --- frontmatter 头，不要写开场白或解释。',
  ].join('\n');
}

// 构造摘要 user 提示词：滚动快照或增量片段
export function buildSummaryUserPrompt(options = {}) {
  const {
    newTranscript = '',
    previousSnapshot = '',
    omittedCount = 0,
    imageCount = 0,
  } = options;

  const parts = [];
  if (typeof previousSnapshot === 'string' && previousSnapshot.trim()) {
    parts.push('【上一份记忆快照（供滚动修订参考）】');
    parts.push(previousSnapshot.trim());
  }
  parts.push('【本次新增对话记录】');
  parts.push(String(newTranscript ?? ''));

  if (Number(omittedCount) > 0) {
    parts.push(`注：因本次摘要输入长度预算限制，最旧的 ${omittedCount} 条消息未包含在本段中（它们属于更早内容）。`);
  }
  if (Number(imageCount) > 0) {
    parts.push(
      `本次附有 ${imageCount} 张对话中的原图（多模态图片块已一并传入），` +
      '请识别图中关键信息（如商品瑕疵位置、截图文字、场景内容）并结合文本中的图片保存路径写进笔记。'
    );
  }
  return parts.join('\n\n');
}

// 构造新会话续接的真实用户消息
export function buildResumeMessage(options = {}) {
  const {
    snapshotPath = '',
    memoryDir = '',
    mode = 'snapshot',
  } = options;

  const dir = String(memoryDir ?? '').replace(/[\\/]+$/, '');
  const readHint = mode === 'append'
    ? `立即用 read 工具读取 ${snapshotPath}（该文件较长时先读末尾部分）`
    : `立即用 read 工具读取 ${snapshotPath}`;

  return [
    '这是上一个会话因上下文接近上限而自动/手动交接的续接，请先恢复记忆再继续工作。',
    `${readHint}；必要时再按路径查看 ${dir}/logs/ 与 ${dir}/images/ 里的相关文件或图片。`,
    '务必核对其中标记为已完成且不可重复执行的外部动作，严禁重发报价/消息或重复修改已写入的内容。',
    '确认状态后直接继续下一步工作（只读查询、整理文件等安全动作可直接做；涉及对外发送消息、付款或不可逆修改时，先列出拟执行的具体内容并停下等用户确认即可），不要向用户大段复述记忆内容，接续说明控制在两句话以内。',
  ].join('\n');
}
