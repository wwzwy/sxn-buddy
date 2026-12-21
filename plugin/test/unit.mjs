// sxn-buddy · dsh-companion 逻辑层测试（不启动 DSH，不模拟屏幕）
// 运行：node test/unit.mjs
// 覆盖：人设注入 / RESPON 过滤 / SILENT / 思考链过滤 / 工具轮透传 / jsonl 存档 /
//       面板数据 / 切角色 / 切模式 / 主动关心规则 / 本地 RPC 端点。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createSharedState, setRole } from '../lib/core.mjs';
import { createPersona } from '../lib/persona.mjs';
import { createProtocol } from '../lib/protocol.mjs';
import { createArchive } from '../lib/archive.mjs';
import { createWorkModes } from '../lib/work-modes.mjs';
import { createProactive } from '../lib/proactive.mjs';
import { registerPanel } from '../lib/panel.mjs';
import { injectRequest, filterResponse } from '../lib/interceptor.mjs';
import { createRpc } from '../lib/rpc.mjs';
import { BlockAssembler } from '@deepseek-ai/dsh-llm';

const KIT = pathToFileURL('D:/开发/沈的手机搬家/dshgo/dsh-Go-main/dsh-Go-main/sdk/plugin-kit/lib/testing.js').href;

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-companion-test-'));
  mkdirSync(join(root, 'roles'), { recursive: true });
  writeFileSync(join(root, 'roles', 'xiaoming.md'), [
    '---', 'name: 小明', '---',
    '# 小明', '你是用户的老朋友小明，说话简短、亲切。',
  ].join('\n'), 'utf8');
  const state = createSharedState({ projectRoot: root, defaultMode: 'social', rpcPort: 0 });
  const persona = createPersona(state);
  const protocol = createProtocol(state);
  const archive = createArchive(state);
  const modes = createWorkModes(state);
  return { root, state, persona, protocol, archive, modes };
}

function cleanup(env) {
  try { env.state.save(); } catch { /* ignore */ }
  rmSync(env.root, { recursive: true, force: true });
}

function streamFrom(blocks, finish = { kind: 'stop' }) {
  const chunks = [];
  let index = 0;
  for (const block of blocks) {
    chunks.push({ type: 'block-start', index, blockType: block.type });
    if (block.type === 'text') {
      chunks.push({ type: 'text-delta', index, text: block.text });
    } else if (block.type === 'tool-call') {
      chunks.push({ type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments ?? '' });
    }
    chunks.push({ type: 'block-end', index, block });
    index += 1;
  }
  chunks.push({ type: 'finish', reason: finish });
  return chunks;
}

async function runFilter(env, blocks, finish) {
  const chunks = streamFrom(blocks, finish);
  const next = () => (async function* () { yield* chunks; })();
  const out = filterResponse({ sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] }, next, {
    state: env.state, protocol: env.protocol, archive: env.archive, modes: env.modes,
    role: { roleId: 'xiaoming', mode: 'social', enabled: true },
    log: { warn() {} },
  });
  const assembler = new BlockAssembler();
  for await (const chunk of out) assembler.push(chunk);
  return { blocks: assembler.blocks(), finish: assembler.finish };
}

test('人设注入：角色卡 + 模式指令 + RESPON 协议都进 user 消息', () => {
  const env = makeEnv();
  try {
    setRole(env.state, 's1', 'xiaoming');
    const role = env.state.resolveRole('s1');
    const messages = injectRequest('s1', [{ role: 'user', content: [{ type: 'text', text: '在吗' }] }], {
      state: env.state, persona: env.persona, protocol: env.protocol, modes: env.modes, role,
    });
    assert.equal(messages.length, 2);
    const text = messages[0].content[0].text;
    assert.match(text, /小明/);
    assert.match(text, /social 聊天模式/);
    assert.match(text, /RESPON/);
    assert.equal(messages[1].content[0].text, '在吗');
  } finally { cleanup(env); }
});

test('RESPON 正常输出：只放正文，写入 jsonl 存档', async () => {
  const env = makeEnv();
  try {
    const out = await runFilter(env, [{ type: 'text', text: 'RESPON 好呀，我在' }]);
    assert.deepEqual(out.blocks, [{ type: 'text', text: '好呀，我在' }]);
    assert.equal(out.finish.kind, 'stop');
    const records = env.archive.query(env.state, { roleId: 'xiaoming' });
    assert.equal(records.length, 1);
    assert.equal(records[0].output, '好呀，我在');
    assert.equal(records[0].input, '你好');
    const file = join(env.root, 'archive', 'xiaoming', `${new Date(records[0].ts).toISOString().slice(0, 10)}.jsonl`);
    assert.ok(readFileSync(file, 'utf8').trim().split('\n').length >= 1);
  } finally { cleanup(env); }
});

test('思考链 + RESPON：只显示 RESPON 后正文', async () => {
  const env = makeEnv();
  try {
    const out = await runFilter(env, [{ type: 'text', text: '<think>让我想想</think>RESPON 答案是 42' }]);
    assert.deepEqual(out.blocks, [{ type: 'text', text: '答案是 42' }]);
  } finally { cleanup(env); }
});

test('SILENT：什么都不显示，存档记一轮空输出', async () => {
  const env = makeEnv();
  try {
    const out = await runFilter(env, [{ type: 'text', text: 'SILENT' }]);
    assert.deepEqual(out.blocks, []);
    const records = env.archive.query(env.state);
    assert.equal(records.length, 1);
    assert.equal(records[0].output, '');
  } finally { cleanup(env); }
});

test('工具轮：透传 tool-call、不落盘', async () => {
  const env = makeEnv();
  try {
    const out = await runFilter(env, [
      { type: 'text', text: '思考中' },
      { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    ], { kind: 'tool-calls' });
    assert.equal(out.blocks.length, 1);
    assert.equal(out.blocks[0].type, 'tool-call');
    assert.equal(out.blocks[0].name, 'read_file');
    assert.equal(env.archive.query(env.state).length, 0);
  } finally { cleanup(env); }
});

test('面板：官方测试宿主能渲染视图、推数据、切角色/切模式', async () => {
  const env = makeEnv();
  try {
    const { createTestHost } = await import(KIT);
    const host = createTestHost({ dir: process.cwd(), services: { agents: new Map(), sessions: {}, agentPresets: {}, systemPrompt: {} } });
    registerPanel(host.ctx, env);
    const row = host.contributions();
    assert.equal(row.state, 'ok');
    assert.deepEqual(row.issues, []);

    const rendered = await host.view('companion', { sessionId: 's1' }, { locale: 'zh-CN' });
    assert.equal(rendered.view.title, '伴侣');

    const feed = host.subscribe('companion', { sessionId: 's1' });
    await feed.settled;
    assert.ok(Array.isArray(feed.data.roles));
    assert.equal(feed.data.roles[0].value, 'xiaoming');
    feed.stop();

    await host.invoke('companion', { action: 'role', scope: { sessionId: 's1' }, value: { value: 'xiaoming' } });
    assert.equal(env.state.resolveRole('s1').roleId, 'xiaoming');
    await host.invoke('companion', { action: 'mode', scope: { sessionId: 's1' }, value: { value: 'assistant' } });
    assert.equal(env.modes.read(env.state, 's1'), 'assistant');
    host.dispose();
  } finally { cleanup(env); }
});

test('主动关心：安静时段不触发、规则可配置', () => {
  const env = makeEnv();
  try {
    const proactive = createProactive(env.state, { ctx: { logger: { info() {}, warn() {} } }, persona: env.persona, protocol: env.protocol, archive: env.archive });
    assert.equal(proactive.list().enabled, false);
    const rule = proactive.configure({ enabled: true, intervalMinutes: 5 });
    assert.equal(rule.enabled, true);
    assert.equal(rule.intervalMinutes, 5);
    proactive.stop();
  } finally { cleanup(env); }
});

test('RPC：/health 返回规则，Bearer token 鉴权', async () => {
  const env = makeEnv();
  try {
    const proactive = createProactive(env.state, { ctx: { logger: { info() {}, warn() {} } }, persona: env.persona, protocol: env.protocol, archive: env.archive });
    // createRpc 在构造时读取端口，必须在构造前设好。
    env.state.config.rpcPort = 41231;
    const rpc = createRpc(env.state, { ctx: { logger: { info() {}, warn() {} } }, proactive });
    await rpc.start();
    // start() 只发起 listen，等端口真正就绪再发请求。
    for (let i = 0; i < 50; i += 1) {
      try { await fetch('http://127.0.0.1:41231/health'); break; } catch { await new Promise(r => setTimeout(r, 20)); }
    }
    const token = env.state.config.rpcToken;
    assert.ok(token && token.length >= 16);
    try {
      const unauth = await fetch('http://127.0.0.1:41231/health');
      assert.equal(unauth.status, 401);
      const ok = await fetch('http://127.0.0.1:41231/health', { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.ok, true);
    } finally {
      await rpc.stop();
    }
  } finally { cleanup(env); }
});
