// 线3 · 办公工具集：文件/搜索/网页/命令 的绑定与权限（仅 assistant 模式启用）。
// 参照 social 的 file-tools.mjs / web-reader.mjs / model-search.mjs / dsh-access.mjs，
// 以及 cordis.patch.yml 里 wechat-assistant 预设挂的 dsh-tool-pwsh/fs/fs-search/jobs/schedule。
import { read } from './work-modes.mjs';

export function createTools(state) {
  return { bindFor, allowed };
}

const OFFICE_TOOL = /^(?:(?:wechat[_:-])?(?:file|web)|model[_:-]search|fs|search|glob|grep|read|write|edit|apply_patch|bash|shell|pwsh|powershell|terminal|exec_command|run_code|fetch|jobs?|schedule|automation)(?:$|[_.:-])/i;
const TOOL_NAME = /^[\w.:-]{1,120}$/;

function toolName(tool) {
  return typeof tool === 'string' ? tool : tool?.name;
}

function catalog(state, sessionKey) {
  const source = state.toolCatalog ?? state.tools ?? state.config?.assistantTools ?? state.config?.tools;
  if (Array.isArray(source)) return source;
  if (typeof source?.schemas === 'function') return source.schemas(sessionKey) ?? [];
  return [];
}

function grants(state, sessionKey) {
  const configured = state.config?.toolGrants;
  if (Array.isArray(configured)) return configured;
  if (configured instanceof Map) return configured.get(sessionKey) ?? configured.get('*') ?? null;
  if (configured && typeof configured === 'object') {
    return configured[sessionKey] ?? configured['*'] ?? null;
  }
  return null;
}

/**
 * 返回该会话本轮可用的工具列表。
 * social 模式恒返回 []；assistant 模式返回已授权的办公工具。
 * @returns {Array}
 */
export function bindFor(state, sessionKey) {
  if (read(state, sessionKey) !== 'assistant') return [];
  return catalog(state, sessionKey).filter(tool => allowed(state, sessionKey, toolName(tool)));
}

/** 权限/审批判定：某工具在某会话是否允许（默认走 DSH 原生审批，不绕过）。 */
export function allowed(state, sessionKey, name) {
  if (read(state, sessionKey) !== 'assistant') return false;
  if (typeof name !== 'string' || !TOOL_NAME.test(name) || !OFFICE_TOOL.test(name)) return false;
  if (!catalog(state, sessionKey).some(tool => toolName(tool) === name)) return false;

  const granted = grants(state, sessionKey);
  if (granted && (!Array.isArray(granted) || !granted.includes(name))) return false;

  // This optional hook is a DSH native policy check, never an approval bypass.
  const nativeAllowed = state.nativeToolAllowed ?? state.config?.nativeToolAllowed;
  if (typeof nativeAllowed === 'function' && nativeAllowed(sessionKey, name) !== true) return false;

  // Returning true only exposes the original tool definition. DSH still owns
  // execution-time permission checks, user approval, cancellation and audit.
  return true;
}
