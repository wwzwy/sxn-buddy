// sxn-buddy preset 子插件：RESPON 过滤 + 存档
// 挂在 preset 的 plugins 列表里（见 preset-companion.patch.yml）。
//
// 关键区别（对比旧 Host 插件 lib/interceptor.mjs）：
//   1) 这里 ctx.on('llm/stream', ...) 不加 { global: true }。
//      preset scope 只接收"选了 companion 预设的 agent"的事件，天然隔离，
//      不再需要 state.sessions Map 按 sessionId 手工过滤。
//   2) 人设不在这里注入 messages，而是由 preset 里的 @deepseek-ai/dsh-persona
//      通过 ctx.systemPrompt.section() 注册，引擎按 scope 自动组装。
//   3) sessionId 从 llm/stream 的 options.sessionId 取。
import { BlockAssembler } from '@deepseek-ai/dsh-llm';

export const name = 'sxn-companion-filter';

// 不导出 Config：patch 里已写死 outputMarker，代码内也有默认值回退。
// 这样避免 schemastery schema 写法不确定导致激活失败（引擎会把 config 原样传入）。

const TOOL_BLOCK_TYPES = new Set(['tool-call', 'tool_call', 'tool-use', 'tool_use', 'function-call']);

export function apply(ctx, config = {}) {
  const marker = /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(config.outputMarker ?? '') ? config.outputMarker : 'RESPON';

  // 只在本 preset 的 scope 内生效：选了别的 preset 的 agent 事件不会冒泡到这里。
  ctx.on('llm/stream', (options, next) => {
    // 标题生成 / 压缩摘要等非聊天调用原样放行。
    if (options.purpose !== undefined || options.sessionId === undefined) return next();
    const sessionId = String(options.sessionId);

    return (async function* filtered() {
      const assembler = new BlockAssembler();
      for await (const chunk of next()) assembler.push(chunk);

      const blocks = assembler.blocks();
      const finish = assembler.finish;
      const toolBlocks = blocks.filter((b) => b?.type === 'tool-call');

      let out;
      if (toolBlocks.length > 0) {
        out = toolBlocks; // 工具轮：透传工具调用
      } else if (finish?.kind === 'stop') {
        const raw = blocks
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
        const text = parseMarker(raw, marker);
        out = text ? [{ type: 'text', text }] : [];
        // 存档钩子：Host 层通过 ctx.provide('sxnBuddyArchive') 提供（可选）。
        try {
          ctx.sxnBuddyArchive?.appendTurn?.({
            ts: Date.now(),
            sessionId,
            input: lastUserText(options.messages),
            output: text,
          });
        } catch { /* 存档失败不影响回复 */ }
      } else {
        out = blocks.filter((b) => b?.type !== 'reasoning');
      }

      yield* emitBlocks(out);
      if (assembler.usage) yield { type: 'usage', usage: assembler.usage };
      const finishChunk = { type: 'finish', reason: finish };
      if (assembler.replayState !== undefined) finishChunk.replayState = assembler.replayState;
      yield finishChunk;
    })();
  });
}

function parseMarker(raw, marker) {
  let text = String(raw ?? '')
    .replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*$/i, '')
    .trim();
  if (!text || /^SILENT$/i.test(text)) return '';
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${escaped}(?=$|[\\s:：])([\\s\\S]*)$`, 'i').exec(text);
  return m ? m[1].replace(/^[ \t]*[:：]?/, '').trim() : '';
}

function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== 'user') continue;
    const t = (list[i]?.content ?? [])
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text).join('');
    if (t) return t;
  }
  return '';
}

function* emitBlocks(blocks) {
  let index = 0;
  for (const block of blocks) {
    if (!block) continue;
    yield { type: 'block-start', index, blockType: block.type };
    if (block.type === 'text') yield { type: 'text-delta', index, text: block.text ?? '' };
    else if (TOOL_BLOCK_TYPES.has(block.type)) {
      yield { type: 'tool-call-delta', index, id: block.id, name: block.name ?? '', argumentsDelta: block.arguments ?? '' };
    }
    yield { type: 'block-end', index, block };
    index += 1;
  }
}
