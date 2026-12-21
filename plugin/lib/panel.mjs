// 线5 · dsh-go 原生面板：切角色 / 切模式 / 看最近存档 / 清空上下文。
// 声明式：App 只画 JSON 视图、不执行插件代码；逻辑（读 state、调用 archive/modes）在引擎侧。
// 字段与点按处理按 dsh-go docs/plugins/slots.md、components.md、actions.md 校对：
//   - 清单用 dshGo.contributes.panels（无 entry 字段），宿主半侧用 ctx.dshGo.panel(id, { view, data, actions }) 注册；
//   - 视图是 (scope, caps) => JSON 树；数据用 data(scope, emit) 推完整快照；点按落到 actions 同名 handler。
export function registerPanel(ctx, deps) {
  const { state, persona, archive, modes } = deps;

  // 只有装了 dsh-go 桥接的主机才注册面板；写 ['dshGo']，不写 ['dshGo?']。
  ctx.inject(['dshGo'], (dsh) => {
    const readService = (name) => {
      try {
        if (typeof ctx?.get === 'function') return ctx.get(name);
      } catch {
        // 某些宿主半侧没有 get，退回属性访问。
      }
      return ctx?.[name];
    };

    const setRole = (sessionKey, roleId) => {
      // 线0 契约：state.setRole(sessionKey, roleId)。并行开发期间可能尚未实现，退化到直接写 sessions 映射。
      if (typeof state?.setRole === 'function') {
        state.setRole(sessionKey, roleId);
        return;
      }
      const current = state?.sessions?.get(sessionKey) ?? { mode: 'social', enabled: true };
      state?.sessions?.set(sessionKey, { ...current, roleId, enabled: true });
    };

    const view = (_scope, caps = {}) => {
      const en = (caps.locale ?? '').startsWith('en') === true;
      const t = (zh, english) => (en ? english : zh);
      return {
        v: 1,
        type: 'stack',
        title: t('伴侣', 'Companion'),
        children: [
          { type: 'text', text: t('角色', 'Role'), tone: 'muted' },
          { type: 'options', id: 'role', options: { $: 'data.roles' }, selected: { $: 'data.role' } },
          { type: 'text', text: t('模式', 'Mode'), tone: 'muted' },
          {
            type: 'options',
            id: 'mode',
            options: [
              { label: t('聊天', 'Chat'), value: 'social' },
              { label: t('办公', 'Work'), value: 'assistant' },
            ],
            selected: { $: 'data.mode' },
          },
          { type: 'text', text: t('最近存档', 'Recent archive'), tone: 'muted' },
          { type: 'list', items: { $: 'data.recent' } },
          { type: 'confirm', id: 'clear', confirmLabel: t('清空上下文', 'Clear context') },
        ],
      };
    };

    const snapshot = (scope) => {
      const sessionKey = scope?.sessionId;
      const roles = (persona.listRoles(state) ?? []).map((role) => ({
        label: typeof role?.name === 'string' && role.name ? role.name : role?.id,
        value: role?.id,
      }));
      const binding = sessionKey ? state?.sessions?.get(sessionKey) : null;
      const role = binding?.roleId ?? null;
      const mode = sessionKey ? modes.read(state, sessionKey) : 'social';
      const recent = (archive.query(state, { limit: 10 }) ?? []).map((record) => ({
        title: typeof record?.output === 'string' && record.output ? record.output : record?.input ?? '',
        subtitle: `${record?.roleId ?? ''} · ${record?.mode ?? ''}`.trim().replace(/^ · | · $/, ''),
        trailing: Number.isFinite(record?.ts) ? new Date(record.ts).toISOString().slice(5, 10) : '',
      }));
      return { roles, role, mode, recent };
    };

    const data = (scope, emit) => {
      emit(snapshot(scope));
      // 视图本身是纯 JSON、数据只读；后续状态变化由 actions 里的 refresh 触发重取。
      return () => {};
    };

    const actions = {
      role: (scope, event) => {
        const sessionKey = scope?.sessionId;
        const roleId = event?.value?.value;
        if (!sessionKey) return { toast: '当前不在对话中' };
        if (typeof roleId !== 'string' || !roleId) return undefined;
        setRole(sessionKey, roleId);
        return { refresh: true, toast: '已切换角色' };
      },
      mode: (scope, event) => {
        const sessionKey = scope?.sessionId;
        const mode = event?.value?.value;
        if (!sessionKey) return { toast: '当前不在对话中' };
        if (mode !== 'social' && mode !== 'assistant') return undefined;
        modes.switchMode(state, sessionKey, mode);
        return { refresh: true, toast: mode === 'assistant' ? '已切换到办公模式' : '已切换到聊天模式' };
      },
      clear: (scope, event) => {
        if (event?.value?.confirmed !== true) return undefined;
        const sessionKey = scope?.sessionId;
        if (!sessionKey) return { toast: '当前不在对话中' };
        // 先本地留档（线4），只写 JSON，不动 DSH 上下文。
        try {
          archive.archiveSession(sessionKey);
        } catch {
          // 留档失败不阻塞清空。
        }
        const agents = readService('agents');
        const agent = typeof agents?.get === 'function' ? agents.get(sessionKey) : null;
        const agentPresets = readService('agentPresets');
        const compaction = readService('compaction');
        const compactor = (typeof agentPresets?.serviceFor === 'function' ? agentPresets.serviceFor(agent, 'compaction') : null) ?? compaction;
        if (agent && typeof compactor?.compactNow === 'function') {
          // 官方压缩（清理模型可见的旧内容）；历史长要异步，用延后效果（≤60s）。
          return {
            pending: { label: '正在清空', timeoutMs: 60_000 },
            result: async () => {
              const result = await compactor.compactNow(agent, AbortSignal.timeout(120_000));
              const sessions = readService('sessions');
              if (agent.session && typeof sessions?.flush === 'function') await sessions.flush(agent.session);
              return { toast: result === null ? '没有可压缩的内容' : '已清空上下文（原始日志已留档）' };
            },
          };
        }
        // 没有可用的压缩服务时，回退宿主斜杠命令；命令效果必须当场点按返回，不能延后。
        return { command: 'compact', toast: '已留档；请用压缩命令精简上下文' };
      },
    };

    dsh.dshGo.panel('companion', { view, data, actions });
  });
}
