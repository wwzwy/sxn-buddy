// sxn-buddy preset bundle · Host 层插件
// 职责：1) 提供一个独立的原生面板（id: sxn-companion，避免与旧插件 companion 冲突）；
//       2) 通过 ctx.provide 暴露 sxnBuddyArchive 存档服务，供 preset 子插件 companion/index.js 落盘。
import fs from 'node:fs';
import path from 'node:path';

const ARCHIVE_ROOT = '/root/dsh-companion/archive';
const DEFAULT_ROLE = 'shenxuning';
const COMPANION_PRESET = 'companion';

function dateOf(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function safeRoleId(value) {
  if (typeof value === 'string' && value && value !== '.' && value !== '..' && !/[\\/\0]/.test(value)) return value;
  return DEFAULT_ROLE;
}

// 沿用旧插件 archive.mjs 的行格式：{ts, sessionKey, roleId, mode, input, output}
function appendTurn(record = {}) {
  const ts = Number.isFinite(record.ts) ? record.ts : Date.now();
  const roleId = safeRoleId(record.roleId);
  const sessionKey = typeof record.sessionId === 'string' && record.sessionId
    ? record.sessionId
    : String(record.sessionKey ?? 'unknown');
  const mode = record.mode === 'assistant' ? 'assistant' : 'social';
  const input = typeof record.input === 'string' ? record.input : '';
  const output = typeof record.output === 'string' ? record.output : '';
  const file = path.join(ARCHIVE_ROOT, roleId, `${dateOf(ts)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = { ts, sessionKey, roleId, mode, input, output };
  // 格式校正标记：'ok' = 走过一次校正后成功；'failed' = 校正不可用/仍不合格，走的兑底提取。
  if (record.repaired === 'ok' || record.repaired === 'failed') line.repaired = record.repaired;
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
}

export const name = 'sxn-buddy-host';
// 声明依赖：确保 apply 执行时这些服务已就绪，data 里用 ctx.get 取才是稳定引用。
export const inject = ['dshGo', 'sessionController', 'agentPresets'];

export function apply(ctx, config = {}) {
  // preset 子插件通过 ctx.sxnBuddyArchive?.appendTurn?.() 调用；同隔离域可见。
  ctx.provide('sxnBuddyArchive', { appendTurn });

  ctx.inject(['dshGo'], (dsh) => {
    // 用官方同款解析路径：sessionController.resolveAgent(sessionId) -> agent.session
    // 再交给 agentPresets.presetForSession(session)。不要直接用 ctx.sessions.get 的对象，
    // 那不是投影 handle 跟踪的同一个 Session，会永远返回 null（面板因此卡在"未启用"）。
    async function resolvePreset(sessionId) {
      if (!sessionId) return null;
      const controller = ctx.get('sessionController');
      const presets = ctx.get('agentPresets');
      if (typeof controller?.resolveAgent !== 'function' || typeof presets?.presetForSession !== 'function') return null;
      try {
        const found = await controller.resolveAgent(sessionId);
        const session = found?.agent?.session;
        return session ? presets.presetForSession(session) : null;
      } catch {
        return null;
      }
    }

    dsh.dshGo.panel('sxn-companion', {
      view: () => ({
        v: 1,
        type: 'stack',
        title: '沈煦宁',
        children: [
          { type: 'text', text: '当前模式', tone: 'muted' },
          { type: 'text', text: { $: 'data.mode' } },
          { type: 'text', text: '人格注入', tone: 'muted' },
          { type: 'text', text: { $: 'data.persona' } },
        ],
      }),
      data: async (scope, emit) => {
        const paint = (mode, persona) => emit({ mode, persona });
        const preset = await resolvePreset(scope?.sessionId);
        const on = preset === COMPANION_PRESET;
        paint(on ? '沈煦宁（companion）' : preset ? `未启用（当前：${preset}）` : '未启用沈煦宁',
              on ? '已注入（预设内嵌人设 + RESPON）' : '未注入');
        return () => {};
      },
    });

    // 刷新：同一会话里切换预设时，让面板重新跑 data()。
    // 用引擎的 agent-preset/selected 全局事件（第一个参数是 session.id）。
    // 不用 dshGo.onEvent：那条路需要插件声明 hooks capability，否则事件不投递，反而更脆。
    // 换会话无需刷新：scope.sessionId 变化会生成新的 feed，data() 自动重跑。
    ctx.on('agent-preset/selected', (sessionId) => {
      if (sessionId) dsh.dshGo.refresh('sxn-companion', { sessionId });
    }, { global: true });
  });
}
