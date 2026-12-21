// sxn-buddy preset bundle · Host 层插件
// 职责：提供面板（ctx.dshGo.panel）与共享存档服务（ctx.provide('sxnBuddyArchive')）。
// preset 子插件 companion/index.js 通过 ctx.sxnBuddyArchive 调用存档——这就是
// Host 与 preset 共用配置/状态的方式（registry 文档：preset 能看见 Host realm 服务）。
import fs from 'node:fs';
import path from 'node:path';

export const name = 'sxn-buddy-host';

export function apply(ctx, config = {}) {
  const root = path.resolve(config.projectRoot ?? '/root/dsh-companion');

  // 共享服务：preset 子插件通过 ctx.sxnBuddyArchive 拿到它（scope 向下继承可见）。
  const archive = {
    appendTurn(record) {
      if (!record?.sessionId) return;
      const day = new Date(record.ts ?? Date.now()).toISOString().slice(0, 10);
      const dir = path.join(root, 'archive', day);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(
        path.join(dir, `${record.sessionId}.jsonl`),
        `${JSON.stringify(record)}\n`,
        'utf8',
      );
    },
  };
  ctx.provide('sxnBuddyArchive', archive);

  // 原生面板：只在装了 dsh-go 桥接的主机上注册。
  ctx.inject(['dshGo'], (dsh) => {
    dsh.dshGo.panel('companion', {
      view: () => ({
        v: 1,
        type: 'stack',
        title: '伴侣',
        children: [
          { type: 'text', text: '当前模式', tone: 'muted' },
          { type: 'text', text: { $: 'data.preset' } },
        ],
      }),
      data: (scope, emit) => {
        // C9：用 agentPresets.presetForSession 判断当前会话用的预设。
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
