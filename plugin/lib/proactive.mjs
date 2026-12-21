// 线7 · 定时主动关心（脑）：定时触发 + 判断门 + 生成。
// 送达（软件内消息 / 系统通知）按 App 前台/后台状态路由，落在 dsh-go 原生层（见 线8）。
//
// 接线方法（core.mjs 的 apply 里加两行）：
//   import { createProactive } from './proactive.mjs';
//   const proactive = createProactive(state, { ctx, persona, protocol, archive });
//   proactive.start();              // ctx.effect 销毁时调 proactive.stop()
//
// ⚠️ 需真机确认两点（实现时第一件事）：
//   1. 观察"一轮结束"的 API：下面用 ctx.on('session/event')，若引擎实际是 session.observe 或
//      ctx.on('turn/end')，换到对应 API（参照 social native-context.mjs 的 turn/end 观察）。
//   2. agent.followup 的主动轮是否同样经过 agent/pre-step 注入 + llm/stream 过滤：
//      若经过，则人设注入、RESPON 过滤、jsonl 落盘都自动生效（本实现按此假设，不重复解析/落盘）。
import fs from 'node:fs';
import path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

/** 主动关心的判断门：到点翻记忆，有值得说的才发，没事就 SILENT。 */
export const PROACTIVE_HINT = [
  '本轮是本机定时安排的主动关心。翻看你维护的记忆、笔记和与对方的约定，',
  '有值得主动说的（临近的约定/截止、对方提过的事、合适的关心）才用 RESPON 正文发一句；',
  '没有可说的就只输出 SILENT，不要为了说话硬找话，不要输出内部推理。',
].join('\n');

const DEFAULT_RULE = { enabled: false, intervalMinutes: 120, quietHours: { from: '23:00', to: '07:00' } };

export function createProactive(state, deps) {
  const { ctx, persona, protocol, archive } = deps;
  const log = (typeof ctx?.logger === 'function' ? ctx.logger('dsh-companion:proactive') : ctx?.logger) ?? console;
  let timer = null;

  const rule = () => ({
    ...DEFAULT_RULE,
    ...(state.config?.proactive ?? {}),
    quietHours: { ...DEFAULT_RULE.quietHours, ...(state.config?.proactive?.quietHours ?? {}) },
  });

  function inQuietHours(now = new Date()) {
    const [fh, fm] = rule().quietHours.from.split(':').map(Number);
    const [th, tm] = rule().quietHours.to.split(':').map(Number);
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = fh * 60 + fm;
    const end = th * 60 + tm;
    return start <= end ? (cur >= start && cur < end) : (cur >= start || cur < end);
  }

  function configure(next = {}) {
    const prev = rule();
    state.config.proactive = {
      ...prev,
      ...next,
      quietHours: { ...prev.quietHours, ...(next.quietHours ?? {}) },
    };
    state.save?.();
    restart();
    return rule();
  }

  function start() {
    if (timer || !rule().enabled) return;
    const ms = Math.max(1, Number(rule().intervalMinutes) || 120) * 60_000;
    timer = setInterval(() => { runDue().catch((err) => log.warn?.('proactive tick failed:', err)); }, ms);
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function restart() { stop(); if (rule().enabled) start(); }

  async function runDue() {
    if (inQuietHours()) return;
    for (const [sessionKey, binding] of state.sessions ?? []) {
      if (!binding?.enabled || !binding?.roleId) continue;
      const out = await tick(sessionKey);
      if (out.action === 'send') notifyNative(sessionKey, out.text);
    }
  }

  // 通知原生层（线8）：前台已由 llm/stream 自动显示在聊天里；后台/锁屏走系统通知。
  function notifyNative(sessionKey, text) {
    log.info?.(`[proactive] deliver ${sessionKey}: ${text.slice(0, 80)}`);
    // TODO(线8): 通过 dsh-go 桥接把 {sessionKey, text} 交给原生层，按前台/后台路由送达。
  }

  /** 触发一次主动关心：读记忆 → 拼 PROACTIVE_HINT → agent.followup → 观察结果。 */
  function tick(sessionKey) {
    return new Promise((resolve) => {
      const binding = state.sessions?.get(sessionKey);
      const roleId = binding?.roleId;
      if (!binding?.enabled || !roleId) return resolve({ sessionKey, text: '', action: 'silent' });

      const agent = ctx?.agents?.get(sessionKey);
      if (!agent || agent.status === 'running') return resolve({ sessionKey, text: '', action: 'silent' });

      const memory = readMemory(state, roleId);
      const prompt = [
        PROACTIVE_HINT,
        `当前时间：${new Date().toISOString()}`,
        memory ? `你维护的记忆（用于判断要不要主动说话）：\n${memory}` : '',
      ].filter(Boolean).join('\n\n');

      let settled = false;
      let off = null;
      const settle = (out) => {
        if (settled) return; settled = true;
        clearTimeout(timer);
        off?.();
        resolve(out);
      };
      const timer = setTimeout(() => settle({ sessionKey, text: '', action: 'silent' }), 120_000);

      off = ctx.on('session/event', (event, session) => {
        if (String(session?.id) !== String(sessionKey) || event?.type !== 'turn/end') return;
        // 最终文本已被 llm/stream 过滤过：非空=有话说，空=SILENT。
        const text = (lastAssistantText(session) ?? '').trim();
        settle({ sessionKey, text, action: text ? 'send' : 'silent' });
      }, { global: true });

      try {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'dsh-companion', form: 'proactive' },
        }));
      } catch (err) {
        log.warn?.('proactive followup failed:', err);
        settle({ sessionKey, text: '', action: 'silent' });
      }
    });
  }

  function lastAssistantText(session) {
    const events = session?.snapshotEvents?.() ?? [];
    const last = [...events].reverse().find((e) => e.type === 'assistant/message');
    const msg = last?.data?.message;
    const blocks = Array.isArray(msg?.content) ? msg.content : [];
    return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  }

  function list() { return rule(); }

  return { configure, start, stop, tick, list };
}

export function memoryPath(state, roleId) {
  if (typeof roleId !== 'string' || !roleId || roleId === '.' || roleId === '..' || /[/\\\0]/.test(roleId)) {
    throw new Error('PROACTIVE_ROLE_INVALID');
  }
  if (!state || typeof state.root !== 'string' || !state.root.trim()) throw new Error('PROACTIVE_STATE_INVALID');
  return path.resolve(state.root, 'memory', `${roleId}.md`);
}

export function readMemory(state, roleId) {
  try {
    return fs.readFileSync(memoryPath(state, roleId), 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}
