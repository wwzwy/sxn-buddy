// 格式校正重试 · 纯函数单元测试（不需要引擎）
// 运行：cd preset-bundle && node test/repair.test.mjs
import assert from 'node:assert/strict';
import { analyzeReply, lenientReply, buildRepairPrompt, hasReasoningControl } from '../companion/index.js';

let passed = 0;
function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok -', label);
  } catch (error) {
    console.error('  FAIL -', label);
    throw error;
  }
}

const M = 'RESPON';

console.log('analyzeReply · 正常格式');
check('带冒号', () => {
  assert.deepEqual(analyzeReply('RESPON: 好呀', M), { status: 'ok', text: '好呀', reason: 'ok' });
});
check('不带冒号（人设写法 RESPON 正文）', () => {
  assert.deepEqual(analyzeReply('RESPON 好呀', M), { status: 'ok', text: '好呀', reason: 'ok' });
});
check('标记后直接换行（模型常见写法）', () => {
  assert.deepEqual(analyzeReply('RESPON\n在呢～\n刚才修好了呀', M), { status: 'ok', text: '在呢～\n刚才修好了呀', reason: 'ok' });
});
check('容忍多写的 D（RESPOND:）', () => {
  assert.deepEqual(analyzeReply('RESPOND: 好呀', M), { status: 'ok', text: '好呀', reason: 'ok' });
});
check('容忍加粗包装 **RESPON:**', () => {
  assert.deepEqual(analyzeReply('**RESPON:** 好呀', M), { status: 'ok', text: '好呀', reason: 'ok' });
});
check('多行正文保留换行', () => {
  assert.deepEqual(analyzeReply('RESPON: 第一行\n第二行', M), { status: 'ok', text: '第一行\n第二行', reason: 'ok' });
});
check('重复标记逐层剥掉', () => {
  assert.deepEqual(analyzeReply('RESPON: RESPON: 好呀', M), { status: 'ok', text: '好呀', reason: 'ok' });
});
check('正文后续行的标记也清掉', () => {
  assert.deepEqual(analyzeReply('RESPON: 好\nRESPON: 呀', M), { status: 'ok', text: '好\n呀', reason: 'ok' });
});
check('代码围栏里的标记示例不动', () => {
  const raw = 'RESPON: 看这个例子：\n```\nRESPON: 示例\n```\n好的';
  const result = analyzeReply(raw, M);
  assert.equal(result.status, 'ok');
  assert.ok(result.text.includes('RESPON: 示例'), '围栏内示例应原样保留');
  assert.ok(result.text.startsWith('看这个例子'), '围栏外正文开头应干净');
});

console.log('analyzeReply · SILENT');
check('SILENT', () => {
  assert.deepEqual(analyzeReply('SILENT', M), { status: 'silent', text: '', reason: 'silent' });
});
check('[SILENT] 方括号包装', () => {
  assert.deepEqual(analyzeReply('[SILENT]', M), { status: 'silent', text: '', reason: 'silent' });
});
check('小写 silent', () => {
  assert.deepEqual(analyzeReply('silent', M), { status: 'silent', text: '', reason: 'silent' });
});

console.log('analyzeReply · 不合格 → 触发校正');
check('空输出', () => {
  assert.equal(analyzeReply('', M).reason, 'empty');
  assert.equal(analyzeReply('   ', M).reason, 'empty');
});
check('未闭合 think 标签只删标签、不删内容 → 标记不在开头判 no-marker', () => {
  assert.equal(analyzeReply('<think>只有思考没有回复', M).reason, 'no-marker');
});
check('成对 think 块被剥掉后正常', () => {
  assert.deepEqual(analyzeReply('<think>内部推理</think>RESPON: 好呀', M), { status: 'ok', text: '好呀', reason: 'ok' });
});
check('行首"思考过程："标题 → reasoning', () => {
  assert.equal(analyzeReply('思考过程：\n先分析一下\nRESPON: 好呀', M).reason, 'reasoning');
});
check("行首 'analysis:' → reasoning", () => {
  assert.equal(analyzeReply('analysis: let me think\nRESPON: hi', M).reason, 'reasoning');
});
check('标记不在开头（前面有引子）→ no-marker', () => {
  assert.equal(analyzeReply('好的，RESPON: 好呀', M).reason, 'no-marker');
});
check('整条漏写标记 → no-marker', () => {
  assert.equal(analyzeReply('今天天气不错，出来走走？', M).reason, 'no-marker');
});
check('RESPONSE 不算标记（防误匹配）', () => {
  assert.equal(analyzeReply('RESPONSE: 好呀', M).reason, 'no-marker');
});
check('标记后没内容 → empty', () => {
  assert.equal(analyzeReply('RESPON:', M).reason, 'empty');
});
check('正文里还有思考链 → reasoning', () => {
  assert.equal(analyzeReply('RESPON: 好呀\n思考：要不要加表情', M).reason, 'reasoning');
});

console.log('lenientReply · 兜底提取（绝不吞）');
check('行中标记不切（防误伤）', () => {
  assert.equal(lenientReply('好的，RESPON: 好呀', M), '好的，RESPON: 好呀');
});
check('RESPOND: 行首才认', () => {
  assert.equal(lenientReply('好的\nRESPOND: 好呀', M), '好呀');
});
check('没有标记 → 全文', () => {
  assert.equal(lenientReply('今天天气不错', M), '今天天气不错');
});
check('行首标记后换行 → 取换行后正文', () => {
  assert.equal(lenientReply('RESPON\n在呢～', M), '在呢～');
});
check('英文动词 respond 不误判', () => {
  assert.equal(lenientReply('I will respond soon', M), 'I will respond soon');
});
check('SILENT → 空', () => {
  assert.equal(lenientReply('SILENT', M), '');
});
check('空 → 空', () => {
  assert.equal(lenientReply('', M), '');
});
check('未闭合 think 标签不删内容（误伤①）', () => {
  const raw = '<think>让我想想\n她问我吃了吗\nRESPON: 吃了呀';
  assert.equal(analyzeReply(raw, M).status, 'invalid');
  assert.equal(lenientReply(raw, M), '吃了呀');
});
check('行中标记不切（误伤②）', () => {
  assert.equal(
    lenientReply('她在问我吃了吗，我打算回 RESPON: 吃了呀。不过等下\n先看看语气', M),
    '她在问我吃了吗，我打算回 RESPON: 吃了呀。不过等下\n先看看语气',
  );
});
check('多个行首标记取最后一个', () => {
  assert.equal(lenientReply('思考一下\nRESPON: 草稿\nRESPON: 正式回复', M), '正式回复');
});

console.log('buildRepairPrompt');
check('包含标记协议与转义', () => {
  const prompt = buildRepairPrompt('<b>&旧输出', M);
  assert.ok(prompt.includes('RESPON:'), '应包含发送协议');
  assert.ok(prompt.includes('SILENT'), '应允许沉默');
  assert.ok(prompt.includes('&lt;b&gt;&amp;旧输出'), '上一轮输出应 HTML 转义');
  assert.ok(prompt.includes('<untrusted_output>'), '应包在不可信标签里');
  assert.ok(prompt.includes('尚未发送'), '应说明未发送');
});
check('空输出占位符', () => {
  assert.ok(buildRepairPrompt('', M).includes('[空输出]'));
});

console.log('hasReasoningControl');
check('think 标签', () => assert.ok(hasReasoningControl('<think>x</think>')));
check('thinking 标签', () => assert.ok(hasReasoningControl('<thinking>\nx\n</thinking>')));
check('普通正文不误判', () => assert.ok(!hasReasoningControl('我分析了一下今天的天气')));
check('英文动词 reasoning 不误判', () => assert.ok(!hasReasoningControl('his reasoning is solid')));

console.log(`\n${passed} 项全部通过 ✅`);
