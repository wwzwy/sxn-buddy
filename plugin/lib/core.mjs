// 线0 · 核心装配与生命周期（枢纽，其他所有线都挂在这里）
// 职责：apply(ctx) 装配各模块、持有共享 state、负责依赖注入与销毁。
// 参照 dsh-social-bridge-plugin/native-context.mjs 的 apply(ctx, config)。
import fs from 'node:fs';
import path from 'node:path';
import { createPersona } from './persona.mjs';
import { createProtocol } from './protocol.mjs';
import { attachInterceptor } from './interceptor.mjs';
import { createWorkModes } from './work-modes.mjs';
import { createTools } from './tools.mjs';
import { createArchive } from './archive.mjs';
import { registerPanel } from './panel.mjs';
import { createProactive } from './proactive.mjs';
import { createRpc } from './rpc.mjs';

export const name = 'dsh-companion';
export const inject = ['agents', 'sessions', 'agentPresets', 'systemPrompt'];

const CONFIG_VERSION = 1;
const MODES = new Set(['social', 'assistant']);

export function apply(ctx, config = {}) {
  const state = createSharedState(config);

  const persona = createPersona(state);
  const protocol = createProtocol(state);
  const archive = createArchive(state);
  const modes = createWorkModes(state);
  const tools = createTools(state); // 待接线：assistant 模式给 agent 绑工具时用 tools.bindFor
  const proactive = createProactive(state, { ctx, persona, protocol, archive });
  const rpc = createRpc(state, { ctx, proactive });
  let detach;

  ctx.effect(() => {
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      try {
        detach?.();
      } finally {
        try {
          proactive.stop?.();
          rpc.stop?.().catch(() => {});
        } finally {
          try {
            archive.close?.(state);
          } finally {
            // 测试宿主 / check --load 不带 projectRoot，不要把临时状态写进插件源码目录。
            if (state.config?.projectRoot) state.save();
          }
        }
      }
    };
  });

  // 拦截器是数据流枢纽：人设/协议注入 → 调模型 → 过滤输出 → 存档
  detach = attachInterceptor(ctx, { state, persona, protocol, archive, modes });
  registerPanel(ctx, { state, persona, archive, modes });

  // 主动关心：内部定时器（前台）+ RPC 端点（Android 闹钟后台调 tick）
  proactive.start?.();
  rpc.start?.();
}

// 共享状态：所有模块通过它读写会话→角色映射、开关、配置。
export function createSharedState(config = {}) {
  const defaults = { ...config };
  const root = path.resolve(defaults.projectRoot ?? process.cwd());
  const configPath = path.join(root, 'config.json');
  const sessions = new Map();

  const state = {
    root,
    config: { ...defaults },
    sessions,

    load() {
      let saved;
      try {
        const source = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
        saved = JSON.parse(source);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        sessions.clear();
        state.config = { ...defaults };
        return state;
      }

      if (!isRecord(saved)) throw invalidConfig('root must be an object');
      if (saved.version !== undefined && saved.version !== CONFIG_VERSION) {
        throw invalidConfig(`unsupported version: ${saved.version}`);
      }
      if (saved.config !== undefined && !isRecord(saved.config)) {
        throw invalidConfig('config must be an object');
      }
      if (saved.sessions !== undefined && !isRecord(saved.sessions)) {
        throw invalidConfig('sessions must be an object');
      }

      const restoredConfig = { ...saved.config, ...defaults };
      const defaultMode = restoredConfig.defaultMode ?? 'social';
      assertMode(defaultMode);
      const restored = new Map();
      for (const [sessionKey, binding] of Object.entries(saved.sessions ?? {})) {
        restored.set(sessionKey, normalizeBinding(sessionKey, binding, defaultMode));
      }

      state.config = restoredConfig;
      sessions.clear();
      for (const [sessionKey, binding] of restored) sessions.set(sessionKey, binding);
      return state;
    },

    save() {
      fs.mkdirSync(root, { recursive: true });
      const temporaryPath = `${configPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      const data = {
        version: CONFIG_VERSION,
        config: state.config,
        sessions: Object.fromEntries(sessions),
      };

      try {
        fs.writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
        fs.renameSync(temporaryPath, configPath);
      } catch (error) {
        try {
          fs.unlinkSync(temporaryPath);
        } catch {
          // The temporary file may not have been created.
        }
        throw error;
      }
    },

    resolveRole(sessionKey) {
      return resolveRole(state, sessionKey);
    },

    setRole(sessionKey, roleId) {
      return setRole(state, sessionKey, roleId);
    },
  };

  state.load();
  return state;
}

export function resolveRole(state, sessionKey) {
  return state.sessions.get(sessionKey) ?? null;
}

export function setRole(state, sessionKey, roleId) {
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) {
    throw new TypeError('sessionKey must be a non-empty string');
  }
  if (typeof roleId !== 'string' || !roleId.trim()) {
    throw new TypeError('roleId must be a non-empty string');
  }

  const previous = state.sessions.get(sessionKey);
  const mode = previous?.mode ?? state.config.defaultMode ?? 'social';
  assertMode(mode);
  const binding = {
    ...previous,
    roleId,
    mode,
    enabled: previous?.enabled ?? true,
  };

  state.sessions.set(sessionKey, binding);
  try {
    state.save();
  } catch (error) {
    if (previous) state.sessions.set(sessionKey, previous);
    else state.sessions.delete(sessionKey);
    throw error;
  }
  return binding;
}

function normalizeBinding(sessionKey, binding, defaultMode) {
  if (!sessionKey.trim()) throw invalidConfig('session keys must be non-empty');
  if (!isRecord(binding) || typeof binding.roleId !== 'string' || !binding.roleId.trim()) {
    throw invalidConfig(`invalid role binding for session: ${sessionKey}`);
  }

  const mode = binding.mode ?? defaultMode;
  assertMode(mode);
  const enabled = binding.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw invalidConfig(`invalid enabled flag for session: ${sessionKey}`);
  }
  return { ...binding, roleId: binding.roleId, mode, enabled };
}

function assertMode(mode) {
  if (!MODES.has(mode)) throw invalidConfig(`invalid mode: ${mode}`);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidConfig(detail) {
  return new Error(`Invalid dsh-companion config: ${detail}`);
}
