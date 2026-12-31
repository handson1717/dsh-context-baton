import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STYLE_PRESETS,
  buildSummarySystemPrompt,
  buildSummaryUserPrompt,
  buildResumeMessage,
} from '../lib/prompts.js';

const CORE = '你即将彻底失去对当前对话的记忆。';

test('STYLE_PRESETS 冻结且包含四种风格', () => {
  assert.deepEqual([...STYLE_PRESETS], ['auto', 'task', 'companion', 'custom']);
  assert.equal(Object.isFrozen(STYLE_PRESETS), true);
});

test('系统提示词包含核心准则与全部底线规则及输出约束', () => {
  const p = buildSummarySystemPrompt();
  assert.ok(p.includes(CORE));
  assert.ok(p.includes('具体对象一个不能丢'));
  assert.ok(p.includes('禁止用某客户、相关文件等模糊指代替代已知名字'));
  assert.ok(p.includes('数字与承诺必须原样保留'));
  assert.ok(p.includes('已经完成且【绝对不可重复执行】的外部动作'));
  assert.ok(p.includes('正在等待对方回复'));
  assert.ok(p.includes('下一步立刻要做的事'));
  assert.ok(p.includes('剔除寒暄客套'));
  assert.ok(p.includes('不要讨论或猜测'));
  assert.ok(p.includes('直接输出 Markdown 正文，不要输出 --- frontmatter 头，不要写开场白或解释'));
});

test('四种风格分支各自输出对应栏目要求', () => {
  const auto = buildSummarySystemPrompt({ stylePreset: 'auto' });
  assert.ok(auto.includes('请你自己判断什么该写什么不该写'));
  assert.ok(auto.includes('并根据当前场景自行设计最合适的标题和结构'));
  assert.ok(auto.includes('客服场景可列出顾客跟进表'));
  assert.ok(auto.includes('技术场景可列文件与决策'));

  const task = buildSummarySystemPrompt({ stylePreset: 'task' });
  assert.ok(task.includes('任务目标'));
  assert.ok(task.includes('已验证结果'));
  assert.ok(task.includes('关键决策原因'));
  assert.ok(task.includes('待办顺序'));
  assert.ok(task.includes('坑与未决问题'));
  assert.ok(task.includes('关键文件路径'));
  assert.equal(task.includes('请你自己判断'), false);

  const companion = buildSummarySystemPrompt({ stylePreset: 'companion' });
  assert.ok(companion.includes('关系与情感状态'));
  assert.ok(companion.includes('彼此喜好与雷点'));
  assert.ok(companion.includes('口吻锚点'));
  assert.ok(companion.includes('自称、专属称呼、口癖'));
  assert.ok(companion.includes('难忘共同瞬间'));
  assert.ok(companion.includes('专属梗与未完成约定'));
  assert.ok(companion.includes('情感与瞬间细节优先于事务流水账'));
  assert.equal(companion.includes('关键文件路径'), false);

  const custom = buildSummarySystemPrompt({ stylePreset: 'custom', customPrompt: '按客户编号分组记录' });
  assert.ok(custom.includes('按客户编号分组记录'));
  assert.ok(custom.includes('用户自定义记忆准则'));
  assert.ok(custom.includes('具体对象一个不能丢'));
  assert.ok(custom.includes('数字与承诺必须原样保留'));
  assert.equal(custom.includes('请你自己判断'), false);
});

test('customPrompt 追加而不替换底线规则', () => {
  const withCustom = buildSummarySystemPrompt({ stylePreset: 'custom', customPrompt: '必须列出所有商品 SKU' });
  const base = buildSummarySystemPrompt({ stylePreset: 'auto' });
  for (const line of base.split('\n').filter((l) => l.startsWith('a.') || l.startsWith('b.') || l.startsWith('c.') || l.startsWith('d.') || l.startsWith('e.'))) {
    assert.ok(withCustom.includes(line), `缺少底线规则：${line}`);
  }
  const idxRules = withCustom.indexOf('底线规则');
  const idxCustom = withCustom.indexOf('必须列出所有商品 SKU');
  assert.ok(idxCustom > idxRules);
});

test('快照模式含滚动修订文案与目标字数，追加模式只总结新增片段', () => {
  const snapshot = buildSummarySystemPrompt({ mode: 'snapshot', targetChars: 1500 });
  assert.ok(snapshot.includes('在保留上一份快照中仍有价值的信息的基础上融合新进展做滚动修订'));
  assert.ok(snapshot.includes('允许淘汰过时琐碎的临时细节'));
  assert.ok(snapshot.includes('不得轻易丢失核心关系/关键承诺/重要决策'));
  assert.ok(snapshot.includes('1500 字以内'));

  const append = buildSummarySystemPrompt({ mode: 'append', targetChars: 900 });
  assert.ok(append.includes('只总结本次新增片段'));
  assert.ok(append.includes('900 字以内'));
  assert.equal(append.includes('滚动修订'), false);
});

test('buildSummaryUserPrompt 区分有无上一份快照并附省略与图片说明', () => {
  const onlyNew = buildSummaryUserPrompt({ newTranscript: '[#1 用户] 你好' });
  assert.ok(onlyNew.includes('【本次新增对话记录】'));
  assert.ok(onlyNew.includes('[#1 用户] 你好'));
  assert.equal(onlyNew.includes('【上一份记忆快照（供滚动修订参考）】'), false);
  assert.equal(onlyNew.includes('未包含在本段中'), false);

  const withPrev = buildSummaryUserPrompt({
    newTranscript: '[#2 用户] 新的消息',
    previousSnapshot: '# 旧快照\n报价 99 元',
    omittedCount: 5,
    imageCount: 2,
  });
  assert.ok(withPrev.includes('【上一份记忆快照（供滚动修订参考）】'));
  assert.ok(withPrev.includes('报价 99 元'));
  assert.ok(withPrev.indexOf('【上一份记忆快照（供滚动修订参考）】') < withPrev.indexOf('【本次新增对话记录】'));
  assert.ok(withPrev.includes('最旧的 5 条消息未包含在本段中（它们属于更早内容）'));
  assert.ok(withPrev.includes('本次附有 2 张对话中的原图'));
  assert.ok(withPrev.includes('商品瑕疵位置、截图文字、场景内容'));
  assert.ok(withPrev.includes('结合文本中的图片保存路径写进笔记'));
});

test('buildResumeMessage 包含路径、append 提示与防重复警告', () => {
  const msg = buildResumeMessage({
    snapshotPath: 'memory/snapshot.md',
    memoryDir: 'memory',
    mode: 'snapshot',
  });
  assert.ok(msg.includes('上下文接近上限'));
  assert.ok(msg.includes('自动/手动交接'));
  assert.ok(msg.includes('用 read 工具读取 memory/snapshot.md'));
  assert.ok(msg.includes('memory/logs/'));
  assert.ok(msg.includes('memory/images/'));
  assert.ok(msg.includes('已完成且不可重复执行'));
  assert.ok(msg.includes('严禁重发报价/消息或重复修改'));
  assert.ok(msg.includes('两句话以内'));
  assert.ok(msg.includes('不要向用户大段复述记忆内容'));
  assert.equal(msg.includes('先读末尾部分'), false);

  const appendMsg = buildResumeMessage({
    snapshotPath: 'memory/snapshot.md',
    memoryDir: 'memory',
    mode: 'append',
  });
  assert.ok(appendMsg.includes('该文件较长时先读末尾部分'));
});
