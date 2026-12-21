// sxn-buddy preset 子插件：RESPON 过滤 + 存档
// 挂在 preset 的 plugins 列表里（见 cordis.patch.yml）。
//
// 零外部 import：不 import @deepseek-ai/dsh-llm，避免 bundle 放在工作区时
// 解析不到 DSH 安装目录里的包。流块拼装用内联精简版 BlockAssembler。
// persona/time-context 由 loader 的全局锚点解析，不走 bundle 的 node_modules。

export const name = 'sxn-companion-filter';

const TOOL_BLOCK_TYPES = new Set(['tool-call', 'tool_call', 'tool-use', 'tool_use', 'function-call']);

// 精简版 BlockAssembler：只做本插件需要的 text/tool-call 拼装与 usage/finish 收集。
class TinyBlockAssembler {
  partials = new Map();
  order = [];
  usage;
  finish;
  replayState;

  push(chunk) {
    switch (chunk.type) {
      case 'block-start':
        if (!this.partials.has(chunk.index)) {
          this.order.push(chunk.index);
          this.partials.set(chunk.index, { blockType: chunk.blockType, text: '', toolCallArguments: '' });
        }
        return;
      case 'text-delta':
      case 'reasoning-delta': {
        const p = this.ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning');
        if (p.block) return;
        p.text += chunk.text;
        return;
      }
      case 'tool-call-delta': {
        const p = this.ensure(chunk.index, 'tool-call');
        if (p.block) return;
        p.toolCallId = chunk.id;
        if (chunk.name) p.toolCallName = chunk.name;
        p.toolCallArguments += chunk.argumentsDelta;
        return;
      }
      case 'block-end': {
        const p = this.ensure(chunk.index, chunk.block.type);
        if (p.block) return;
        p.block = chunk.block;
        return;
      }
      case 'usage':
        this.usage = chunk.usage;
        return;
      case 'finish':
        this.finish = chunk.reason;
        this.replayState = chunk.replayState;
        return;
      default:
        return;
    }
  }

  ensure(index, blockType) {
    let p = this.partials.get(index);
    if (!p) {
      p = { blockType, text: '', toolCallArguments: '' };
      this.partials.set(index, p);
      this.order.push(index);
    }
    return p;
  }

  assemble(p, index) {
    // 截断修复：text/reasoning 一律用 text-delta 逐片累加的全文，不信任 block-end 快照。
    // 某些 provider 的 block-end 快照只带开头一小段（例如"好。"），原逻辑 if(p.block) return p.block
    // 会直接采用这个短快照，把整条正文截断成"一个字+句号"。累加的 delta 才是完整正文。
    if (p.blockType === 'text') return { type: 'text', text: p.text || (p.block?.text ?? '') };
    if (p.blockType === 'reasoning') return { type: 'reasoning', text: p.text || (p.block?.text ?? '') };
    if (p.block) return p.block;
    if (p.blockType === 'tool-call') return { type: 'tool-call', id: p.toolCallId ?? `call-${index}`, name: p.toolCallName ?? '', arguments: p.toolCallArguments };
    return { type: 'text', text: p.text };
  }

  blocks() {
    return this.order.map((index) => this.assemble(this.partials.get(index), index));
  }
}

export function apply(ctx, config = {}) {
  const marker = /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(config.outputMarker ?? '') ? config.outputMarker : 'RESPON';

  // 只在本 preset 的 scope 内生效：选了别的 preset 的 agent 事件不会冒泡到这里。
  ctx.on('llm/stream', (options, next) => {
    if (options.purpose !== undefined || options.sessionId === undefined) return next();
    const sessionId = String(options.sessionId);

    return (async function* filtered() {
      const assembler = new TinyBlockAssembler();
      for await (const chunk of next()) assembler.push(chunk);

      const blocks = assembler.blocks();
      const finish = assembler.finish;
      const toolBlocks = blocks.filter((b) => b?.type === 'tool-call');

      let out;
      if (toolBlocks.length > 0) {
        out = toolBlocks;
      } else if (finish?.kind === 'stop') {
        const raw = blocks
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
        const text = parseMarker(raw, marker);
        out = text ? [{ type: 'text', text }] : [];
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
    .replace(/^\s*<(?:think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*$/i, '')
    .trim();
  if (!text || /^SILENT$/i.test(text)) return '';
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${escaped}(?=$|[\\s:：])([\\s\\S]*)$`, 'i').exec(text);
  if (m) return m[1].replace(/^[ \t]*[:：]?/, '').trim();
  // 兜底放行：标记没写在开头（或整条漏写）时也把正文给出去，不再整条吞掉。
  // 之前这里返回 ''，模型只要漏写标记用户就"已读不回"（2026-12-21 下午新对话全被吞的根因之一）。
  const anywhere = new RegExp(`${escaped}(?=$|[\\s:：])([\\s\\S]*)`, 'i').exec(text);
  if (anywhere) return anywhere[1].replace(/^[ \t]*[:：]?/, '').trim();
  return text;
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
