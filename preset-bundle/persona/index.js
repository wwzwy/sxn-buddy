// 动态人格：按会话选中的人格卡，每轮组装 system prompt 时读取卡片全文。
// 卡片存在 Obsidian 库的 _角色卡：*.md；选择存 persona-selection.json；改文件或点面板重载后下一轮生效。
import { resolvePersonaText, selectedPersona, PROTOCOL } from '../companion/personas.mjs';

export const name = 'sxn-dynamic-persona';
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: (context) => {
      const sessionId = context?.session?.id;
      const card = resolvePersonaText(sessionId);
      if (card) return card;
      const current = selectedPersona(sessionId);
      // 明确选了「不注入」或没选卡：只保留发送协议，不塞任何人格。
      return current?.id === '__none__' || !current ? PROTOCOL : PROTOCOL;
    },
    complete: false,
  });
}
