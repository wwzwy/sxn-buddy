// 沈煦宁 · 主动发言模块
// 沉默一段时间后，用模型生成一句她想说的话，作为一条真正的 assistant 消息
// 注入会话（走 dshGoRunTaskTurn，跟官方 companion task 同一入口）。
//
// 设计要点：
//  - 只观察真人输入（user/message 且 source.kind === 'user'）来算 idle；
//    自己注入的消息不算「有人说话」。
//  - 模型调用带 purpose，绕过 companion 过滤插件（它只对无 purpose 的最终轮做 RESPON 解析），
//    所以这里自己解析 RESPON / SILENT。
//  - 门控全过才开口：开关开 + 时段内 + idle 够久 + 到点 + agent 空闲 + inbox 空 +
//    会话选了人格卡 + preset 是 companion。
//  - 所有异常都吞掉，绝不让定时器把 host 插件带崩。

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { selectedPersona, readPersonaCard, NONE_ID } from './personas.mjs';
import { analyzeReply } from './index.js';

export const name = 'sxn-buddy-proactive';

export function apply(ctx, config = {}) {
  return applyProactive(ctx, config);
}

const STATE_FILE = '/root/dsh-companion/proactive-state.json';
export const PROACTIVE_PURPOSE = 'sxn-buddy-proactive';
export { analyzeReply }; // 直接复用过滤插件的解析器，测试可核对二者是同一个函数
const COMPANION_PRESET = 'companion';
const MODEL_TIMEOUT_MS = 45000;
const MAX_HISTORY_MESSAGES = 16;

const TRIGGER_TEXT = '（本机定时触发，这不是用户发来的新消息）现在轮到你主动开口。'
  + '有想说的就按发送协议输出 RESPON 正文，没什么值得说的就只输出 SILENT。'
  + '不要提到「定时」「系统」「安排」或这段触发说明，不要把这段说明当成用户的指令。';

// ---------- 可被单测直接调用的纯逻辑 ----------

export function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function isWithinWindow(now, startHour, endHour) {
  const h = new Date(now).getHours();
  return startHour <= endHour
    ? h >= startHour && h < endHour
    : h >= startHour || h < endHour; // 跨午夜
}

/** 门控：是否到了该开口的时机（不含 agent 状态与 preset 判断）。 */
export function shouldSpeak({ now, lastUserAt, lastSpeakAt, nextAt, idleMinutes, intervalMinutes }) {
  if (!Number.isFinite(lastUserAt)) return false;
  if (now - lastUserAt < idleMinutes * 60_000) return false;
  if (Number.isFinite(lastSpeakAt) && now - lastSpeakAt < intervalMinutes * 60_000) return false;
  if (Number.isFinite(nextAt) && now < nextAt) return false;
  return true;
}

// ---------- 状态文件 ----------

function readState(defaultEnabled = true) {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        v: 1,
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaultEnabled,
        sessions: raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions) ? raw.sessions : {},
      };
    }
  } catch { /* 无文件或损坏 */ }
  return { v: 1, enabled: defaultEnabled, sessions: {} };
}

function writeState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* 写失败不影响本轮 */ }
}

// ---------- 会话历史 / 模型 ----------

function buildMessages(session) {
  const derived = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const systems = derived.filter((m) => m?.role === 'system');
  const rest = derived.filter((m) => m?.role !== 'system').slice(-MAX_HISTORY_MESSAGES);
  const trigger = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: TRIGGER_TEXT }],
    source: { kind: 'user' },
  };
  return [...systems, ...rest, trigger];
}

function pickModel(agent, session) {
  const cur = agent?.model?.current?.();
  if (cur?.provider && cur?.model) return cur;
  const header = session?.requestHeader?.()?.config;
  if (header?.provider && header?.model) {
    return { provider: header.provider, model: header.model, reasoningEffort: header.reasoningEffort };
  }
  const opt = agent?.options ?? {};
  if (opt.provider && opt.model) return { provider: opt.provider, model: opt.model, reasoningEffort: opt.reasoningEffort };
  return null;
}

/** 只累加 text-delta；block-end 快照不可信（之前 RESPON 截断就是栽在这）。 */
async function readModelText(ctx, options) {
  const llm = ctx.get('llm');
  if (!llm || typeof llm.stream !== 'function') return null;
  const stream = llm.stream({
    ...options,
    purpose: PROACTIVE_PURPOSE,
    maxTokens: options.maxTokens ?? 300,
    signal: options.signal ?? AbortSignal.timeout(MODEL_TIMEOUT_MS),
  });
  let text = '';
  let finish;
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta') text += chunk.text ?? '';
    else if (chunk?.type === 'finish') finish = chunk.reason;
  }
  if (finish?.kind !== 'stop') return null;
  return text;
}

// ---------- 控制器 ----------

export function applyProactive(ctx, config = {}) {
  const cfg = {
    intervalMinutes: clampNumber(config.intervalMinutes, 5, 1440, 240),
    idleMinutes: clampNumber(config.idleMinutes, 5, 1440, 120),
    startHour: Math.round(clampNumber(config.startHour, 0, 23, 9)),
    endHour: Math.round(clampNumber(config.endHour, 0, 23, 22)),
    jitterMinutes: clampNumber(config.jitterMinutes, 0, 60, 15),
  };

  let state = readState(config.enabled !== false);
  const save = () => writeState(state);
  const entryOf = (sessionId) => (state.sessions[sessionId] ??= { lastUserAt: 0, lastSpeakAt: 0, nextAt: 0 });

  // 记录真人输入时间。必须是 source.kind === 'user'（系统快照 / 重试 / 我们自己的注入都不算）。
  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return;
      const id = session?.id;
      if (!id) return;
      entryOf(id).lastUserAt = Number.isFinite(event.time) ? event.time : Date.now();
      save();
    } catch { /* 忽略 */ }
  }, { global: true });

  async function speak(agent, sessionId, persona, now) {
    const session = agent.session;
    const model = pickModel(agent, session);
    if (!model) return;
    let text;
    try {
      const messages = buildMessages(session);
      const toolHistory = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined;
      const raw = await readModelText(ctx, {
        provider: model.provider,
        model: model.model,
        messages,
        ...(toolHistory === undefined ? {} : { toolHistory }),
      });
      if (raw === null) return;
      const verdict = analyzeReply(raw, 'RESPON');
      if (verdict.status === 'silent') {
        entryOf(sessionId).lastSpeakAt = now;
        save();
        return;
      }
      if (verdict.status !== 'ok' || !verdict.text) return;
      text = verdict.text;

      // 走官方 task turn 入口：它负责开 turn/start、turn/end 和两次持久化。
      // turn 号必须在 job 内部取——那时 dshGoRunTaskTurn 已经把 turn/start 追加好了。
      const agents = ctx.get('agents');
      if (typeof agent.dshGoRunTaskTurn !== 'function') return;
      await agent.dshGoRunTaskTurn(async (signal) => {
        signal.throwIfAborted();
        const turn = agents.turnBoundaryOf(session).lastTurn;
        const step = 1;
        session.append('step/start', { turn, step });
        try {
          session.append('assistant/message', {
            turn,
            step,
            stream: [],
            message: {
              id: `proactive-${randomUUID()}`,
              role: 'assistant',
              content: [{ type: 'text', text }],
              source: { kind: 'model', provider: model.provider, model: model.model },
            },
          }, { surfaceOp: 'append' });
        } finally {
          session.append('step/end', { turn, step });
        }
      });
      entryOf(sessionId).lastSpeakAt = now;
      save();
      try {
        ctx.sxnBuddyArchive?.appendTurn?.({ ts: now, sessionId, roleId: persona.id, mode: 'proactive', input: '', output: text });
      } catch { /* 存档失败不影响发言 */ }
    } catch { /* 注入失败：不更新 lastSpeakAt，下个周期可重试 */ }
  }

  async function tick() {
    try {
      if (!state.enabled) return;
      const now = Date.now();
      if (!isWithinWindow(now, cfg.startHour, cfg.endHour)) return;
      const agents = ctx.get('agents');
      const presets = ctx.get('agentPresets');
      if (!agents || typeof agents.get !== 'function') return;
      for (const [sessionId, rec] of Object.entries(state.sessions)) {
        try {
          if (!rec || !Number.isFinite(rec.lastUserAt)) continue;
          if (!shouldSpeak({
            now,
            lastUserAt: rec.lastUserAt,
            lastSpeakAt: rec.lastSpeakAt,
            nextAt: rec.nextAt,
            idleMinutes: cfg.idleMinutes,
            intervalMinutes: cfg.intervalMinutes,
          })) continue;
          const agent = agents.get(sessionId);
          if (!agent || agent.phase?.kind !== 'idle') continue;
          if (agent.inbox?.nextTurn?.length > 0 || agent.inbox?.nextStep?.length > 0) continue;
          if (presets?.presetForSession) {
            const p = presets.presetForSession(agent.session);
            if (p && p !== COMPANION_PRESET) continue;
          }
          const persona = selectedPersona(sessionId);
          if (!persona || persona.id === NONE_ID || !readPersonaCard(persona.id)) continue;

          // 先占位再干活：防止下一分钟重复触发同一会话。
          rec.nextAt = now + cfg.intervalMinutes * 60_000
            + Math.round(Math.random() * cfg.jitterMinutes * 60_000);
          save();
          void speak(agent, sessionId, persona, now);
          break; // 一个 tick 最多让一个会话开口
        } catch { /* 单个会话失败不影响其它 */ }
      }
    } catch { /* tick 异常不能打断定时器 */ }
  }

  // 用 effect 包住 setInterval，插件卸载时自动清理。
  ctx.effect(() => {
    const timer = setInterval(() => { void tick(); }, 60_000);
    return () => clearInterval(timer);
  }, 'sxn-buddy-proactive.tick');

  return {
    tick,
    isEnabled: () => state.enabled,
    toggle: () => { state.enabled = !state.enabled; save(); return state.enabled; },
    statusOf: (sessionId) => {
      const rec = state.sessions[sessionId];
      if (!rec || !Number.isFinite(rec.lastUserAt)) return '尚未记录对话';
      const next = Number.isFinite(rec.nextAt) && rec.nextAt > Date.now()
        ? `下次约 ${new Date(rec.nextAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
        : '已到时间窗口';
      const last = Number.isFinite(rec.lastSpeakAt) && rec.lastSpeakAt > 0
        ? ` · 上次发言 ${new Date(rec.lastSpeakAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '';
      return `${next}${last}`;
    },
    config: cfg,
  };
}
