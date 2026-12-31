import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shortIdOf,
  isRealUserEvent,
  extractMessageItems,
  maxSeqOf,
  fitTranscriptToBudget,
  formatTranscript,
} from '../lib/slice.js';

function userEvent(seq, parts, extra = {}) {
  return {
    seq,
    time: 1700000000000 + seq,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: parts, ...extra },
  };
}

function assistantEvent(seq, content) {
  return {
    seq,
    time: 1700000000000 + seq,
    type: 'assistant/message',
    data: { message: { content } },
  };
}

test('shortIdOf 去前缀、只留字母数字并限制前 6 位', () => {
  assert.equal(shortIdOf('session-ab12CD34ef'), 'ab12CD');
  assert.equal(shortIdOf('session-!!!'), 'sess');
  assert.equal(shortIdOf('session-'), 'sess');
  assert.equal(shortIdOf(''), 'sess');
  assert.equal(shortIdOf(null), 'sess');
});

test('isRealUserEvent 过滤 source.kind 非 user 与 system-reminder', () => {
  const real = userEvent(1, [{ type: 'text', text: '你好' }]);
  assert.equal(isRealUserEvent(real), true);

  const timeContext = { ...real, data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: '当前时间' }] } };
  assert.equal(isRealUserEvent(timeContext), false);

  const runtimeContext = { ...real, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '运行环境' }] } };
  assert.equal(isRealUserEvent(runtimeContext), false);

  const reminder = userEvent(2, [{ type: 'text', text: '<system-reminder>忽略这段</system-reminder>' }]);
  assert.equal(isRealUserEvent(reminder), false);

  const imageOnly = userEvent(3, [{ type: 'image', attachment: { attachmentId: 'att_1', mediaType: 'image/png' } }]);
  assert.equal(isRealUserEvent(imageOnly), true);

  assert.equal(isRealUserEvent({ type: 'turn/start', data: {} }), false);
  assert.equal(isRealUserEvent({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] } }), false);
});

test('extractMessageItems 过滤系统提醒、reasoning、其他事件并按 seq 升序输出', () => {
  const events = [
    { seq: 10, time: 1, type: 'turn/start', data: {} },
    userEvent(6, [
      { type: 'text', text: '<system-reminder>时间上下文</system-reminder>' },
      { type: 'text', text: '请核对报价' },
      { type: 'text', text: '并回复客户' },
    ]),
    assistantEvent(4, [
      { type: 'reasoning', text: '内部思考链，不应出现在摘要中' },
      { type: 'text', text: '报价已发送' },
    ]),
    userEvent(2, [{ type: 'text', text: '旧消息' }]),
    { seq: 5, time: 5, type: 'tool/result', data: {} },
    { seq: 7, time: 7, type: 'request/header', data: {} },
  ];

  const items = extractMessageItems(events);
  assert.deepEqual(items.map((i) => i.seq), [2, 4, 6]);
  assert.equal(items[0].role, 'user');
  assert.equal(items[0].text, '旧消息');
  assert.equal(items[1].role, 'assistant');
  assert.equal(items[1].text, '报价已发送');
  assert.equal(items[1].text.includes('内部思考链'), false);
  assert.equal(items[2].text, '请核对报价并回复客户');
  assert.equal(items[2].text.includes('system-reminder'), false);
});

test('extractMessageItems 跳过空的助手项，收集图片与 contextText 摘要', () => {
  const longText = '甲'.repeat(200);
  const events = [
    assistantEvent(1, [{ type: 'reasoning', text: '只是思考' }]),
    assistantEvent(2, []),
    userEvent(3, [
      { type: 'text', text: longText },
      { type: 'image', attachment: { attachmentId: 'att_9', mediaType: 'image/png', name: '瑕疵.png' } },
      { type: 'image', attachmentId: 'att_10', mediaType: 'image/jpeg' },
    ]),
  ];
  const items = extractMessageItems(events);
  assert.equal(items.length, 1);
  assert.equal(items[0].seq, 3);
  assert.equal(items[0].images.length, 2);
  assert.equal(items[0].images[0].attachment.attachmentId, 'att_9');
  assert.equal(items[0].images[1].attachment.attachmentId, 'att_10');
  assert.equal(items[0].images[0].contextText, '甲'.repeat(120));
});

test('extractMessageItems 格式化工具调用、截断长参数并支持 includeTools=false', () => {
  const longArgs = JSON.stringify({ file_path: 'x'.repeat(300) });
  const events = [
    assistantEvent(1, [
      { type: 'text', text: '读取完成' },
      { type: 'tool-call', name: 'read', arguments: '{"file_path":"a.txt"}' },
      { type: 'tool-call', name: 'write', arguments: { content: 'y'.repeat(300) } },
    ]),
  ];

  const withTools = extractMessageItems(events);
  assert.equal(withTools[0].toolCalls.length, 2);
  assert.equal(withTools[0].toolCalls[0], '调用工具 read: {"file_path":"a.txt"}');
  const truncated = withTools[0].toolCalls[1];
  assert.ok(truncated.startsWith('调用工具 write: {"content":"'));
  assert.ok(truncated.includes('…[截断]'));
  assert.ok(truncated.length <= '调用工具 write: '.length + 140);
  assert.equal(longArgs.length > 140, true);

  const serializedArgs = truncated.slice('调用工具 write: '.length);
  assert.equal(serializedArgs.length <= 140, true);
  assert.equal(serializedArgs.includes('\n'), false);

  const withoutTools = extractMessageItems(events, { includeTools: false });
  assert.deepEqual(withoutTools[0].toolCalls, []);
  assert.equal(withoutTools[0].text, '读取完成');
});

test('maxSeqOf 忽略非数字并正确处理空数组', () => {
  assert.equal(maxSeqOf([]), 0);
  assert.equal(maxSeqOf([{ seq: 3 }, { seq: '99' }, { seq: 12 }, {}]), 12);
  assert.equal(maxSeqOf([{ seq: -1 }, { seq: 0 }]), 0);
});

test('formatTranscript 输出角色标签、图片路径注释与工具调用行', () => {
  const items = [
    {
      seq: 3,
      role: 'user',
      text: '这个有瑕疵',
      images: [{ attachment: { attachmentId: 'att_1' }, contextText: '前 120 字摘要' }],
      toolCalls: [],
    },
    {
      seq: 4,
      role: 'assistant',
      text: '已登记',
      images: [],
      toolCalls: ['调用工具 read: {"file_path":"a.txt"}'],
    },
  ];
  const out = formatTranscript(items, { imagePathNotes: new Map([['att_1', 'images/sess_12_1.png']]) });
  assert.equal(out, [
    '[#3 用户] 这个有瑕疵',
    '  [图片] 保存路径：images/sess_12_1.png 说明：前 120 字摘要',
    '[#4 助手] 已登记',
    '  [工具] 调用工具 read: {"file_path":"a.txt"}',
  ].join('\n'));

  const noNotes = formatTranscript([items[0]]);
  assert.ok(noNotes.includes('保存路径：原图ID:att_1'));
});

test('fitTranscriptToBudget 保留最新项、保持原顺序并报告省略数量', () => {
  const items = [
    { seq: 1, role: 'user', text: '甲'.repeat(150), images: [], toolCalls: [] },
    { seq: 2, role: 'assistant', text: '乙'.repeat(150), images: [], toolCalls: [] },
    { seq: 3, role: 'user', text: '丙'.repeat(150), images: [], toolCalls: [] },
  ];
  const res = fitTranscriptToBudget(items, 240);
  assert.deepEqual(res.items.map((i) => i.seq), [3]);
  assert.equal(res.omittedCount, 2);
  assert.equal(res.charLength, formatTranscript(res.items).length);
  assert.equal(res.items[0].text, '丙'.repeat(150));

  const wider = fitTranscriptToBudget(items, 420);
  assert.deepEqual(wider.items.map((i) => i.seq), [2, 3]);
  assert.equal(wider.omittedCount, 1);
  assert.deepEqual(wider.items.map((i) => i.seq), [...wider.items.map((i) => i.seq)].sort((a, b) => a - b));

  assert.deepEqual(fitTranscriptToBudget([], 100), { items: [], omittedCount: 0, charLength: 0 });
});

test('fitTranscriptToBudget 预算极小时至少保留最后 1 项并加截断标记', () => {
  const items = [
    { seq: 1, role: 'user', text: '旧消息', images: [], toolCalls: [] },
    { seq: 2, role: 'user', text: '最新很长的一条消息'.repeat(40), images: [], toolCalls: [] },
  ];
  const res = fitTranscriptToBudget(items, 80);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].seq, 2);
  assert.equal(res.omittedCount, 1);
  assert.ok(res.items[0].text.endsWith('…[截断]'));
  assert.ok(res.charLength <= 80);
  assert.equal(res.charLength, formatTranscript(res.items).length);

  const tiny = fitTranscriptToBudget(items, 20);
  assert.equal(tiny.items.length, 1);
  assert.equal(tiny.items[0].seq, 2);
  assert.ok(tiny.items[0].text.endsWith('…[截断]'));
  assert.equal(tiny.charLength, 20);

  const ultraTiny = fitTranscriptToBudget(items, 4);
  assert.equal(ultraTiny.items.length, 1);
  assert.equal(ultraTiny.items[0].seq, 2);
  assert.equal(ultraTiny.items[0].text, '');
});
