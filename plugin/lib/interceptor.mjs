// 线2 · 对话拦截（数据流枢纽）：在引擎里 hook 每次模型调用。
// 注入人设+协议+模式指令 → 调真实模型 → 过滤输出 → 触发存档。
//
// ⚠️ 已真机核验（关键风险点，结论）：
//   ctx.on('llm/stream', (options, next) => ...) 是「响应流中间件」，不是请求改写点：
//   - next() 零参数、只能调用一次；写 next(injected) 会被忽略，下游仍用原 options。
//   - UI 会话的 options / options.messages 被 agent-loop deepFreeze，原地改写会抛 TypeError。
//   因此请求注入移到 agent/pre-step（改 decision.messages，参照 social native-context.mjs:629）；
//   输出过滤 + 存档留在 llm/stream，用异步生成器包装下游 chunk 流（参照 dsh-session-checkpoint-policy）。
//   dsh-go 界面的 POST /api/session/prompt 与 WeChatAgent 的 agent.followup 在同一个 AgentLoop
//   汇合，都经过 llm/stream —— 钩子对 UI 会话生效，无需退回 agent-preset 方案。
import { createUserMessage, BlockAssembler } from '@deepseek-ai/dsh-llm';

/** 注入消息的 source.kind，便于排障与下游识别。 */
const SOURCE_KIND = 'dsh-companion';

/**
 * 注册对话拦截：返回解绑函数（core 在 ctx.effect 里调用）。
 * 依赖只走他人接口：state / persona / protocol / modes / archive（不依赖其实现）。
 */
export function attachInterceptor(ctx, deps) {
  const { state, persona, protocol, archive, modes } = deps;
  // 真引擎里 ctx.logger 是工厂函数；官方测试宿主里是 {info,warn,...} 对象，两种都要认。
  const log = (typeof ctx?.logger === 'function' ? ctx.logger('dsh-companion') : ctx?.logger) ?? console;

  // ① 请求注入：agent-loop 决定本轮消息后、进模型前，把人设/模式/协议拼进 user 消息。
  const offStep = ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next();
    const sessionKey = String(agent?.session?.id ?? '');
    const role = state.resolveRole?.(sessionKey) ?? null;
    if (!role?.enabled || decision?.kind !== 'enter') return decision;
    const messages = injectRequest(sessionKey, decision.messages ?? [], { state, persona, protocol, modes, role });
    return { ...decision, messages };
  }, { global: true });

  // ② 输出过滤 + 存档：包装下游流，只放 RESPON 后文本、拦思考链、透传工具调用。
  const offStream = ctx.on('llm/stream', (options, next) => {
    // 标题生成 / 压缩摘要等非聊天调用、无会话调用：原样放行。
    if (options.purpose !== undefined || options.sessionId === undefined) return next();
    const role = state.resolveRole?.(String(options.sessionId)) ?? null;
    if (!role?.enabled) return next();
    return filterResponse(options, next, { state, protocol, archive, modes, role, log });
  }, { global: true });

  return () => { offStep?.(); offStream?.(); };
}

/** 以 modes.read 为准取当前模式，回退到绑定里的 mode（默认 social）。 */
function currentMode(state, modes, role, sessionKey) {
  try {
    const mode = modes?.read?.(state, sessionKey);
    if (mode === 'social' || mode === 'assistant') return mode;
  } catch { /* 他人接口尚未实现时回退 */ }
  return role?.mode === 'assistant' ? 'assistant' : 'social';
}

/**
 * 构造「人设+时间+角色卡+记忆+协议 + 模式指令 + 发送协议」注入文本，
 * 拼成一条 user 消息并前置到本轮消息数组（上游不吃 system，与 local-chat-proxy 一致）。
 * @returns {Array} 新的消息数组
 */
export function injectRequest(sessionKey, messages, deps) {
  const { state, persona, protocol, modes, role } = deps;
  const mode = currentMode(state, modes, role, sessionKey);
  const text = [
    persona.buildInjection(state, role.roleId, { mode, now: new Date() }),
    modes.instructions(state, mode),
    protocol.hint,
  ].filter((part) => typeof part === 'string' && part.length > 0).join('\n\n');

  const injection = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'relay' },
  });
  return [injection, ...(Array.isArray(messages) ? messages : [])];
}

/**
 * 包装下游 chunk 流：拦思考链、只放 RESPON 后文本、透传工具调用，
 * 并在最终文本轮调用 archive.appendTurn 落盘。
 * @returns {AsyncIterable} 过滤后的 chunk 流
 */
export function filterResponse(options, next, deps) {
  const { state, protocol, archive, modes, role, log } = deps;
  const sessionKey = String(options.sessionId);
  const mode = currentMode(state, modes, role, sessionKey);

  return (async function* filtered() {
    const assembler = new BlockAssembler();
    for await (const chunk of next()) assembler.push(chunk);

    const blocks = assembler.blocks();
    const finish = assembler.finish; // { kind: 'stop' | 'tool-calls' | 'max-tokens' | 'aborted' | 'error' }
    const toolBlocks = blocks.filter((block) => block?.type === 'tool-call');

    let out;
    if (toolBlocks.length > 0) {
      // 工具轮：透传工具调用（agent 随后执行），丢弃伴随文本与思考链。
      out = toolBlocks;
    } else if (finish.kind === 'stop') {
      // 最终轮：只放 RESPON 后文本；SILENT 则静默。
      const finalText = protocol.extractReply({ role: 'assistant', content: blocks });
      const parsed = protocol.parse(finalText);
      const text = parsed?.action === 'send' ? String(parsed.text ?? '') : '';
      out = text ? [{ type: 'text', text }] : [];
      appendTurnSafe(archive, state, log, {
        sessionKey,
        roleId: role.roleId,
        mode,
        input: lastUserText(options.messages),
        output: text,
      });
    } else {
      // 截断 / 取消 / 出错：透传非思考块，保留原始 finish 语义。
      out = blocks.filter((block) => block?.type !== 'reasoning');
    }

    yield* emitBlocks(out);
    if (assembler.usage) yield { type: 'usage', usage: assembler.usage };
    const finishChunk = { type: 'finish', reason: finish };
    if (assembler.replayState !== undefined) finishChunk.replayState = assembler.replayState;
    yield finishChunk;
  })();
}

/** 把过滤后的 blocks 重新序列化为下游 BlockAssembler 可消费的 chunk 流。 */
function* emitBlocks(blocks) {
  let index = 0;
  for (const block of blocks) {
    if (!block) continue;
    yield { type: 'block-start', index, blockType: block.type };
    if (block.type === 'text') {
      yield { type: 'text-delta', index, text: block.text ?? '' };
    } else if (block.type === 'tool-call') {
      yield { type: 'tool-call-delta', index, id: block.id, name: block.name ?? '', argumentsDelta: block.arguments ?? '' };
    }
    yield { type: 'block-end', index, block };
    index += 1;
  }
}

/** 存档失败不应中断回复流，记日志后继续。 */
function appendTurnSafe(archive, state, log, record) {
  try {
    archive?.appendTurn?.(state, { ts: Date.now(), ...record });
  } catch (error) {
    log?.warn?.('[dsh-companion] archive.appendTurn failed:', error);
  }
}

/** 取 options.messages 里最后一条 user 文本（存档 input 用）。 */
function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== 'user') continue;
    const text = messageText(list[i]);
    if (text) return text;
  }
  return '';
}

function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}
