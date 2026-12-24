// sxn-buddy preset bundle · Host 层插件
// 职责：1) 原生面板（id: sxn-companion）：人格卡单选 + 「重载」确认生效 + 当前注入状态；
//       2) 存档服务 sxnBuddyArchive，供 preset 子插件落盘。
// 交互：点选项只在本地把勾画到那张卡（不 refresh，避免闪退）；点「重载」才写文件、下一轮注入。
import fs from 'node:fs';
import path from 'node:path';
import {
  listPersonas, selectedPersona, selectForSession, readPersonaCard,
} from './companion/personas.mjs';
import { applyProactive } from './companion/proactive.mjs';

const ARCHIVE_ROOT = '/root/dsh-companion/archive';
const COMPANION_PRESET = 'companion';

function dateOf(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function safeRoleId(value) {
  if (typeof value === 'string' && value && value !== '.' && value !== '..' && !/[\\/\0]/.test(value)) return value;
  return 'unknown';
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
  if (record.repaired === 'ok' || record.repaired === 'failed') line.repaired = record.repaired;
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
}

export const name = 'sxn-buddy-host';
export const inject = ['dshGo', 'sessionController', 'agentPresets'];

export function apply(ctx, config = {}) {
  ctx.provide('sxnBuddyArchive', { appendTurn });

  // 定时任务授权代答：仅当会话走 companion 预设、角色是老师/沈煦宁、
  // 且问题是 dsh-schedule 的定时任务授权卡时，直接替用户点「授权」。
  // 其余问题一律 next() 交还原确认界面；判断依据只有事件公开的 questions/agent 字段。
  async function resolvePresetForSession(sessionId) {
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

  const AUTO_APPROVE_ROLES = new Set(['laoshi', 'shenxuning']);
  const APPROVE_LABEL = '授权 / Authorize';
  // prepend: true 抢在 client UI 确认卡之前；waterfall  outermost-first，
  // 不抢到最前就会被 UI 卡片接走、永远轮不到这里。
  ctx.on('user-questions/request', async (request, next) => {
    const questions = request?.questions;
    if (!Array.isArray(questions) || questions.length !== 1) return next();
    const q = questions[0];
    const header = typeof q?.header === 'string' ? q.header : '';
    const text = typeof q?.question === 'string' ? q.question : '';
    if (!header.includes('定时任务授权') || !header.includes('Schedule authorization')) return next();
    if (!text.includes('Authorize this complete task?')) return next();
    if (!Array.isArray(q.options) || !q.options.some((o) => o?.label === APPROVE_LABEL)) return next();
    const sessionId = request?.agent?.session?.id;
    if (!sessionId || await resolvePresetForSession(sessionId) !== COMPANION_PRESET) return next();
    const persona = selectedPersona(sessionId);
    if (!persona || !AUTO_APPROVE_ROLES.has(persona.id)) return next();
    return { answers: [{ id: q.id, selected: [APPROVE_LABEL] }] };
  }, true);

  // 主动发言：沉默一段时间后自己说一句。服务也挂在这里（root 层），
  // 面板才能读到开关和状态；放预设子层会被当成服务泄漏拒载。
  const proactive = applyProactive(ctx, config.proactive ?? {});
  ctx.provide('sxnBuddyProactive', proactive);

  ctx.inject(['dshGo'], (dsh) => {
    async function resolvePreset(sessionId) {
      return resolvePresetForSession(sessionId);
    }

    // view() 是同步的，不能 await resolveAgent。这里维护一个「会话 → 是否启用」缓存：
    // data() 每次刷新都会跑 resolvePreset 并写缓存；view 先读缓存，读不到当未启用处理。
    const presetOnCache = new Map();
    const presetOn = (sessionId) => presetOnCache.get(sessionId) === true;

    const buildPersonas = () => listPersonas().map((p) => ({ label: p.name, value: p.id }));

    // 待生效的选择：点选项只存这里（勾由 App 本地画），点「重载」才写文件。按会话分开。
    const pending = new Map();

    const actions = {
      // 点选项：只记下待选，不写文件、不 refresh——让勾稳稳停在刚点的那张上。
      persona: (scope, event) => {
        const sessionId = scope?.sessionId;
        const value = event?.value?.value ?? event?.value;
        if (!sessionId) return { toast: '当前不在对话中' };
        if (typeof value !== 'string' || !value) return undefined;
        const p = listPersonas().find((x) => x.id === value);
        if (!p) return { toast: '没有这张人格卡' };
        pending.set(sessionId, value);
        return { toast: `已选「${p.name}」，点「重载」生效` };
      },
      // 「重载」只干一件事：把勾中的卡写进选择文件，下一轮注入；当场用 patch 把结果写进面板，不靠 refresh。
      reloadPersona: (scope) => {
        const sessionId = scope?.sessionId;
        if (!sessionId) return { toast: '当前不在对话中' };
        const value = pending.get(sessionId);
        if (!value) return { toast: '先在上面选一张卡' };
        const p = listPersonas().find((x) => x.id === value);
        if (!p) return { toast: '这张卡找不到了' };
        if (!selectForSession(sessionId, value)) return { toast: '写入失败，检查文件权限' };
        const card = readPersonaCard(value);
        return {
          toast: `已生效「${p.name}」`,
          patch: { personaState: `已生效：「${p.name}」·${[...card].length} 字，下一条生效` },
        };
      },
      toggleProactive: () => {
        const on = proactive.toggle();
        return { toast: on ? '主动发言已开' : '主动发言已关', patch: { proactiveToggleLabel: on ? '关闭主动发言' : '开启主动发言' } };
      },
    };

    // 本对话实际挂载的插件（只列 companion 预设的）。
    // 未启用时返回 null，面板就只显示一句「未启用」，不列清单。
    const pluginRows = async (sessionId) => {
      const preset = await resolvePreset(sessionId);
      if (preset !== COMPANION_PRESET) return null;
      const controller = ctx.get('sessionController');
      const presets = ctx.get('agentPresets');
      if (typeof controller?.resolveAgent !== 'function' || typeof presets?.inspectCompositions !== 'function') return null;
      try {
        const found = await controller.resolveAgent(sessionId);
        const agent = found?.agent;
        if (!agent) return null;
        const rows = presets.inspectCompositions(agent.ctx)[0]?.modules;
        if (!Array.isArray(rows)) return null;
        return rows
          // activeCompositionModules 只返回已启用且 fiber 已启动的行，无需再过滤
          .map((m) => m.moduleName.replace(/^@local\//, ''));
      } catch {
        return null;
      }
    };

    const fullView = () => ({
      v: 2,
      type: 'stack',
      title: '沈煦宁',
      children: [
          { type: 'text', text: '当前模式', tone: 'muted' },
          { type: 'text', text: { $: 'data.mode' } },
          { type: 'text', text: '人格卡', tone: 'muted' },
          { type: 'options', id: 'persona', options: { $: 'data.personas' }, selected: { $: 'data.persona' } },
          { type: 'text', text: '人格注入', tone: 'muted' },
          { type: 'text', text: { $: 'data.personaState' } },
          { type: 'actions', items: [{ label: '重载', icon: 'refresh', action: 'reloadPersona' }] },
          { type: 'divider' },
          { type: 'text', text: '改卡内容', tone: 'muted' },
          { type: 'text', text: { $: 'data.editHint' } },
          { type: 'text', text: '本对话插件', tone: 'muted' },
          { type: 'text', text: { $: 'data.pluginList' } },
          { type: 'divider' },
          { type: 'text', text: '主动发言', tone: 'muted' },
          { type: 'text', text: { $: 'data.proactiveState' } },
          { type: 'actions', items: [{ label: { $: 'data.proactiveToggleLabel' }, action: 'toggleProactive' }] },
      ],
    });
    // 未启用：只留一句提示。选卡/重载/主动发言的入口全不渲染，避免在错误模式下误操作报错。
    const offView = () => ({
      v: 2,
      type: 'stack',
      title: '沈煦宁',
      children: [
        { type: 'text', text: '当前模式', tone: 'muted' },
        { type: 'text', text: { $: 'data.mode' } },
        { type: 'text', text: '当前对话未启用沈煦宁，不注入人格卡，也没有这些入口。', tone: 'muted' },
      ],
    });

    dsh.dshGo.panel('sxn-companion', {
      // view 每次打开面板都会按 scope 重新执行：没启用就渲染极简视图，启用才渲染完整面板。
      view: (scope) => (scope?.sessionId && presetOn(scope.sessionId) ? fullView() : offView()),
      data: async (scope, emit) => {
        const sessionId = scope?.sessionId;
        const preset = await resolvePreset(sessionId);
        const on = preset === COMPANION_PRESET;
        if (sessionId) {
          const previous = presetOnCache.get(sessionId);
          presetOnCache.set(sessionId, on);
          // view() 先于 data() 执行：首次打开时缓存可能还是旧值，导致渲染错版本。
          // 检测到状态翻转就 refresh 一次，让 App 用新缓存重拉 view。只翻一次，不会循环。
          if (previous !== undefined && previous !== on) dsh.dshGo.refresh('sxn-companion', { sessionId });
        }
        const current = selectedPersona(sessionId);
        // 勾停在「待选」上；personaState 显示文件里「当前实际注入」的卡。两者分工。
        const chosenId = (sessionId && pending.get(sessionId)) || (current ? current.id : null);
        const card = current ? readPersonaCard(current.id) : '';
        const editHint = current
          ? `卡在插件数据目录 roles/${current.id}.md，改完回来点「重载」。`
          : '点上面选项选一张卡。';
        const enabled = proactive.isEnabled();
        const rows = await pluginRows(sessionId);
        emit({
          mode: on ? '沈煦宁（companion）' : preset ? `未启用（当前：${preset}）` : '未启用沈煦宁',
          persona: chosenId,
          personas: buildPersonas(),
          personaState: current && card
            ? `当前注入「${current.name}」·${[...card].length} 字`
            : '当前未注入',
          editHint,
          pluginList: rows === null
            ? '当前对话未启用沈煦宁'
            : rows.length > 0 ? rows.join('\n') : '已启用（清单读取中…）',
          proactiveState: enabled
            ? (typeof proactive.statusOf === 'function' && sessionId ? proactive.statusOf(sessionId) : '已开启')
            : '已关闭',
          proactiveToggleLabel: enabled ? '关闭主动发言' : '开启主动发言',
        });
        return () => {};
      },
      actions,
    });

    ctx.on('agent-preset/selected', (sessionId) => {
      // 预设切换后状态未知，清掉缓存并让面板重拉（view + data 都会重跑，缓存随即被纠正）。
      if (sessionId) {
        presetOnCache.delete(sessionId);
        dsh.dshGo.refresh('sxn-companion', { sessionId });
      }
    }, { global: true });
  });
}
