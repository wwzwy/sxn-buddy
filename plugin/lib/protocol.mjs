// 线1 · 发送协议：RESPON/SILENT 解析 + 思考链/工具输出过滤。
// 参照 dsh-social-bridge-plugin/prompt-context.mjs 的 SOCIAL_FINAL_OUTPUT_HINT、
// 以及 native-context.mjs 的 assistantReplyText()。
const DEFAULT_MARKER = 'RESPON';
const TOOL_BLOCK_TYPES = new Set([
  'tool', 'tool-call', 'tool_call', 'toolcall', 'tool-use', 'tool_use', 'tooluse',
  'tool-result', 'tool_result', 'toolresult', 'function', 'function-call', 'function_call', 'functioncall',
]);
const TOOL_TAG = /<\/?(?:tool[-_ ]?(?:call|use|result)|function[-_ ]?call)\b[^>]*>/i;

export const FINAL_OUTPUT_HINT =
  '本机发送要求：最终输出 RESPON 正文 或 SILENT；正文放在 RESPON 后，沉默仅输出 SILENT，不输出内部推理。';

function outputMarker(state) {
  const marker = state?.config?.outputMarker;
  return typeof marker === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(marker) ? marker : DEFAULT_MARKER;
}

function cleanText(text) {
  if (TOOL_TAG.test(text)) return '';
  return text
    .replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*$/i, '')
    .replace(/<\/?(?:think|thinking|analysis|reasoning)\b[^>]*>/gi, '')
    .trim();
}

function parseWithMarker(raw, marker) {
  const text = cleanText(String(raw ?? ''));
  if (!text || /^SILENT$/i.test(text)) return { action: 'silent', text: '' };
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped}(?=$|[\\s:：])([\\s\\S]*)$`, 'i').exec(text);
  if (!match) return { action: 'silent', text: '' };
  const reply = match[1].replace(/^[ \t]*[:：]?/, '').trim();
  return reply ? { action: 'send', text: reply } : { action: 'silent', text: '' };
}

export function createProtocol(state) {
  const marker = outputMarker(state);
  const hint = marker === DEFAULT_MARKER ? FINAL_OUTPUT_HINT : FINAL_OUTPUT_HINT.replaceAll(DEFAULT_MARKER, marker);
  return { hint, extractReply, parse: raw => parseWithMarker(raw, marker) };
}

/**
 * 从一条 assistant 消息里只取"最终纯文本"：丢弃 tool-call、思考块、伴随工具的文本。
 * 对应 social 的 replyText:'final-message-v1'。
 * @returns {string}
 */
export function extractReply(message) {
  if (typeof message === 'string') return cleanText(message);
  if (!message || typeof message !== 'object') return '';
  if (message.toolCalls?.length || message.tool_calls?.length) return '';
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (blocks.some(block => TOOL_BLOCK_TYPES.has(String(block?.type ?? '').toLowerCase()))) return '';
  const raw = blocks.length
    ? blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
    : typeof message.content === 'string'
      ? message.content
      : typeof message.text === 'string' && (!message.type || message.type === 'text')
        ? message.text
        : '';
  return cleanText(raw);
}

/**
 * 解析模型最终输出为可执行指令。
 * @returns {{action:'send'|'silent', text:string}}
 *   'RESPON 好呀' -> {action:'send', text:'好呀'}
 *   'SILENT'      -> {action:'silent', text:''}
 */
export function parse(raw) {
  return parseWithMarker(raw, DEFAULT_MARKER);
}
