// sxn-buddy preset bundle · Host 层插件
// 职责：提供一个独立的原生面板（id: sxn-companion，避免与旧插件 companion 冲突）。
// 存档服务暂不通过 ctx.provide 暴露：companion/index.js 里的 sxnBuddyArchive 调用是可选的，
// 取不到就静默跳过，不影响回复与 RESPON 过滤。

export const name = 'sxn-buddy-host';

export function apply(ctx, config = {}) {
  // 原生面板：只在装了 dsh-go 桥接的主机上注册。
  ctx.inject(['dshGo'], (dsh) => {
    dsh.dshGo.panel('sxn-companion', {
      view: () => ({
        v: 1,
        type: 'stack',
        title: '伴侣预设',
        children: [
          { type: 'text', text: '当前模式', tone: 'muted' },
          { type: 'text', text: { $: 'data.preset' } },
        ],
      }),
      data: (scope, emit) => {
        let preset = '未启用伴侣预设';
        try {
          const session = ctx.sessions?.get?.(scope?.sessionId);
          if (session) preset = ctx.agentPresets?.presetForSession?.(session) ?? '未选择';
        } catch { /* 服务未就绪时保留默认文案 */ }
        emit({ preset: preset === 'companion' ? '伴侣（companion）' : preset });
        return () => {};
      },
    });
  });
}
