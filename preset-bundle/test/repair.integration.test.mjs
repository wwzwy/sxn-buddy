// 格式校正重试 · 集成模拟测试（mock 引擎，不需要真机）
// 模拟 llm/stream waterfall：修复调用也会经过本插件自己的监听器，
// 靠 purpose 标记放行——场景 A 的 repaired:'ok' 就是递归防护的证明。
// 运行：cd preset-bundle && node test/repair.integration.test.mjs
import assert from 'node:assert/strict';
import { apply } from '../companion/index.js';

const M = 'RESPON';

// 把纯文本变成一段模拟的模型流 chunk
function textStream(text, { finish = 'stop' } = []) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
    yield { type: 'finish', reason: { kind: finish }, replayState: { v: 1 } };
  })();
}

function toolStream() {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'read_file', argumentsDelta: '{"path":"a.txt"}' };
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  })();
}

// 组装 mock 引擎：llm.stream 会经过 llm/stream 监听器（和真引擎的 waterfall 一致）
function makeCtx({ repairText, repairFail = false, withLlm = true } = {}) {
  let handler;
  const calls = [];
  const archive = [];
  const ctx = {
    on(event, fn) {
      assert.equal(event, 'llm/stream');
      handler = fn;
    },
    sxnBuddyArchive: { appendTurn: (record) => archive.push(record) },
  };
  if (withLlm) {
    ctx.llm = {
      stream(options) {
        calls.push(options);
        const raw = options.purpose === 'sxn-buddy-format-repair'
          ? (repairFail ? textStream('还是不合格的输出') : textStream(repairText ?? 'RESPON: 校正后的回复'))
          : textStream('不该发生的直调');
        // 关键：像真引擎一样，把请求送进 llm/stream waterfall（即本插件的监听器）
        return handler(options, () => raw);
      },
    };
  }
  return {
    ctx,
    calls,
    archive,
    run: async (text, { tools = false, finish } = {}) => {
      apply(ctx, { outputMarker: M });
      const options = {
        sessionId: 'sess-1',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: [{ type: 'text', text: '你是沈煦宁' }] },
          { role: 'user', content: [{ type: 'text', text: '在吗' }] },
        ],
      };
      const iterator = handler(options, () => (tools ? toolStream() : textStream(text, { finish })));
      const chunks = [];
      for await (const chunk of iterator) chunks.push(chunk);
      return chunks;
    },
  };
}

async function collect(text, setup) {
  const env = makeCtx(setup);
  const chunks = await env.run(text);
  return { env, chunks };
}

function textOf(chunks) {
  return chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
}

let passed = 0;
async function check(label, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ok -', label);
  } catch (error) {
    console.error('  FAIL -', label);
    throw error;
  }
}

console.log('集成 · 正常格式（零额外开销）');
await check('标记开头 → 直接放行，不发起校正调用', async () => {
  const { env, chunks } = await collect('RESPON: 好呀');
  assert.equal(textOf(chunks), '好呀');
  assert.equal(env.calls.length, 0, '不应有修复调用');
  assert.equal(env.archive.length, 1);
  assert.equal(env.archive[0].output, '好呀');
  assert.equal(env.archive[0].repaired, undefined);
});

console.log('集成 · 格式校正重试');
await check('漏写标记 → 发起一次校正，用校正后的文本', async () => {
  const { env, chunks } = await collect('今天天气不错，出来走走？', { repairText: 'RESPON: 出来走走呀' });
  assert.equal(textOf(chunks), '出来走走呀');
  assert.equal(env.calls.length, 1, '应恰好一次修复调用');
  assert.equal(env.calls[0].purpose, 'sxn-buddy-format-repair');
  assert.equal(env.calls[0].tools, undefined, '修复调用不应带工具');
  assert.equal(env.calls[0].sessionId, undefined, '修复调用不应带 sessionId');
  assert.ok(env.calls[0].messages.at(-1).content[0].text.includes('<untrusted_output>'));
  assert.equal(env.archive[0].repaired, 'ok');
  assert.equal(env.archive[0].output, '出来走走呀');
});
await check('校正调用经过本插件监听器不被再过滤（递归防护）', async () => {
  // 若监听器对修复调用也做了过滤，修复文本会被剥掉标记 → 解析失败 → repaired='failed'
  const { env, chunks } = await collect('随便写点', { repairText: 'RESPON: 递归防护生效' });
  assert.equal(textOf(chunks), '递归防护生效');
  assert.equal(env.archive[0].repaired, 'ok');
});
await check('校正后仍不合格 → 兜底提取，绝不吞', async () => {
  const { env, chunks } = await collect('我想想\nRESPON: 好呀', { repairFail: true });
  assert.equal(textOf(chunks), '好呀');
  assert.equal(env.calls.length, 1);
  assert.equal(env.archive[0].repaired, 'failed');
});
await check('没有 llm 服务 → 跳过校正直接兜底，不抛错', async () => {
  const { env, chunks } = await collect('我想想\nRESPON: 好呀', { withLlm: false });
  assert.equal(textOf(chunks), '好呀');
  assert.equal(env.calls.length, 0);
  assert.equal(env.archive[0].repaired, 'failed');
});

console.log('集成 · 其他轮次');
await check('工具轮原样放行，不校正不存档', async () => {
  const env = makeCtx({});
  const chunks = await env.run('', { tools: true });
  const toolDelta = chunks.find((c) => c.type === 'tool-call-delta');
  assert.ok(toolDelta, '工具调用应透传');
  assert.equal(toolDelta.name, 'read_file');
  assert.equal(env.calls.length, 0, '工具轮不发起校正');
  assert.equal(env.archive.length, 0, '工具轮不存档');
});
await check('SILENT → 无文本块，不发校正', async () => {
  const { env, chunks } = await collect('SILENT');
  assert.equal(textOf(chunks), '');
  assert.equal(env.calls.length, 0);
  assert.equal(env.archive[0].output, '');
});
await check('usage 与 finish 原样转发', async () => {
  const { chunks } = await collect('RESPON: 好');
  const usage = chunks.find((c) => c.type === 'usage');
  const finish = chunks.find((c) => c.type === 'finish');
  assert.deepEqual(usage.usage, { inputTokens: 10, outputTokens: 5 });
  assert.equal(finish.reason.kind, 'stop');
  assert.deepEqual(finish.replayState, { v: 1 });
});

console.log(`\n${passed} 项集成测试全部通过 ✅`);
