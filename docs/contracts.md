# 接口契约（所有线程共同遵守）

> 规则：**只依赖接口，不依赖实现。** 各模块导出签名以此为准，联调前不得改签名；
> 确需改动，先在群里同步并更新本文件。所有函数当前是 `TODO(线X)` 占位。

## 共享类型

```ts
type RoleId = string;                       // 角色 id，对应 <root>/roles/<RoleId>.md
type SessionKey = string;                   // 会话 key（dsh-go 会话标识）
type Mode = 'social' | 'assistant';         // 聊天 / 办公
interface RoleBinding { roleId: RoleId; mode: Mode; enabled: boolean; }
interface TurnRecord {                      // 存档记录（线4）
  ts: number; sessionKey: SessionKey; roleId: RoleId; mode: Mode;
  input: string; output: string;
}
interface SharedState {                     // 线0 提供，贯穿所有模块
  root: string;                             // 数据根目录
  config: Record<string, unknown>;
  sessions: Map<SessionKey, RoleBinding>;
  // 线0 还需实现：resolveRole(sessionKey)、setRole(sessionKey, roleId)、持久化 load/save
}
```

## core.mjs（线0）
- `name = 'dsh-companion'`
- `inject = ['agents','sessions','agentPresets','systemPrompt']`
- `apply(ctx, config)`：装配所有模块，`ctx.effect` 里销毁。
- `createSharedState(config): SharedState`

## persona.mjs（线1）
- `createPersona(state) -> { listRoles, getRole, buildInjection, assertNotOverridden }`
- `listRoles(state): Array<{id,name}>`
- `getRole(state, roleId): {id,name,card}`
- `buildInjection(state, roleId, {mode, now, memory}): string`  — 每轮注入文本（人设+时间+角色卡+记忆+协议）
- `assertNotOverridden(state, roleId, incoming): void`  — 试图改人格抛 `BEHAVIOR_CHANGE_NOT_ALLOWED`

## protocol.mjs（线1）
- `FINAL_OUTPUT_HINT: string`  — 拼进每条 user 消息末尾的发送协议
- `createProtocol(state) -> { hint, extractReply, parse }`
- `extractReply(message): string`  — 只取最终纯文本，滤 tool-call/思考块
- `parse(raw): {action:'send'|'silent', text:string}`

## interceptor.mjs（线2 · 枢纽）
- `attachInterceptor(ctx, {state, persona, protocol, archive, modes}): () => void`
  — 注册 `agent/pre-step`（请求注入）+ `llm/stream`（输出过滤/存档），返回解绑函数。
- 内部（不对外）：`injectRequest` / `filterResponse` / `currentMode`
- **调用关系**：注入用 persona.buildInjection + modes.instructions + protocol.hint；
  过滤用 protocol.extractReply/parse；落盘调 archive.appendTurn；角色查询用 state.resolveRole。

## work-modes.mjs（线3）
- `WORK_MODE_POLICY = 'single-session-mode-flag-v1'`
- `createWorkModes(state) -> { read, switchMode, instructions }`
- `read(state, sessionKey): Mode`
- `switchMode(state, sessionKey, mode): void`  — 只翻 binding.mode，不换会话
- `instructions(state, mode): string`  — 模式专属指令，供 injectRequest 使用

## tools.mjs（线3）
- `createTools(state) -> { bindFor, allowed }`
- `bindFor(state, sessionKey): Array`  — social 恒 `[]`；assistant 返回已授权工具
- `allowed(state, sessionKey, toolName): boolean`

## archive.mjs（线4）
- `createArchive(state) -> { appendTurn, query, archiveSession, close }`
- `appendTurn(state, record: TurnRecord): void`
- `query(state, {roleId?, mode?, date?, keyword?, limit?}): TurnRecord[]`
- `archiveSession(state, sessionKey): void`
- `close(state): void`

## panel.mjs（线5）
- `registerPanel(ctx, {state, persona, archive, modes}): void`
  — 声明 dsh-go 面板视图 + 点按处理；字段按 dsh-go `docs/plugins/slots.md` 校对。

## proactive.mjs（线7 · 定时主动关心）
- `PROACTIVE_HINT: string`  — 判断门：到点翻记忆，有值得说的才发，没事就 SILENT
- `createProactive(state, {ctx, persona, protocol, archive}) -> { configure, start, stop, tick, list }`
  — 接线：core 的 apply 里 `createProactive(state, {ctx, ...})` 后 `proactive.start()`；effect 里 `proactive.stop()`。
- `configure(state, rule): rule`  — rule={enabled, intervalMinutes, quietHours:{from,to}}
- `start(state) / stop(state): void`
- `tick(state, sessionKey): Promise<{sessionKey, text, action:'send'|'silent'}>`
  — 主动轮结果已由 llm/stream 过滤/落盘，本函数只负责判断要不要补系统通知。
- `list(state): rule`
- `memoryPath(state, roleId) / readMemory(state, roleId)`  — 记忆读写
- 送达路由（软件内消息 / 系统通知）在 **线8**（dsh-go Android 原生层），不在本模块。

## rpc.mjs（线8 · 插件本地 HTTP 端点）
- `createRpc(state, {ctx, proactive}) -> { start, stop }`
- `GET /health`  — 返回 {ok, proactive 规则}
- `POST /proactive/tick`  — body={sessionKey}，返回 {sessionKey, text, action:'send'|'silent'}
- `POST /proactive/configure`  — body=rule，返回 rule
- Bearer token 鉴权（rpcToken 缺省时自动生成并写入 config.json）；监听 127.0.0.1，端口 config.rpcPort（默认 11230）
- 供 dsh-go Android 用 DshCarrier 直连调用（线8 的 EngineBridge）

## 数据/目录约定
- 角色卡：`<root>/roles/<roleId>.md`（权威源，owner 生成）
- 存档：`<root>/archive/<roleId>/<YYYY-MM-DD>.jsonl`
- 旧会话归档：`<root>/archive/_sessions/`
- 记忆文件：`<root>/memory/<roleId>.md`（她对你的记忆；线1 注入、线7 翻看、她可用工具整理）
- 笔记目录：`<root>/notes/`（她整理笔记的落点）
- 共享配置：`<root>/config.json`
- 标记：`RESPON`（可在 cordis.patch.yml 的 config.outputMarker 改）
