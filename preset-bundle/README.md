# sxn-buddy preset bundle（预设版骨架）

> 这是**新增的骨架**，与已验证的 `../plugin/` 并存，互不覆盖。
> 目的：让 sxn-buddy 出现在新建对话的**模式列表**里，选中后整个会话固定用这套工作方式。

## 目录结构

```
preset-bundle/
├── package.json                  bundle 清单，dsh.bundle.patch 是数组（Host patch + preset patch）
├── cordis.patch.yml              Host 层行：注册 host.js，提供面板 + 共享存档服务
├── preset-companion.patch.yml    预设声明行：让 "companion" 出现在模式列表
├── host.js                       Host 层代码（面板 + ctx.provide 共享服务）
├── companion/index.js            preset 子插件（llm/stream 过滤 + 存档，scope 隔离）
└── locale/{zh,en}.json           展示元数据
```

## 它怎么进模式列表

`preset-companion.patch.yml` 插了一行 `@deepseek-ai/dsh-agent-preset` 声明（`id: companion`）。
安装 bundle 时，这行调用 `ctx.agentPresets.register()` → registry 挂载子插件树 → 前端读出 roster → 出现在新建对话的模式列表。
样板来自 `dsh-web-app/presets/standard.patch.yml` 与官方 `dsh-doc` skill 的 `compositions.md:13-47`。

## 和旧 Host 插件的关键差异

| 项 | 旧 `plugin/` | 本 preset bundle |
|---|---|---|
| 进模式列表 | ❌ 没有预设声明 | ✅ 有 preset 声明行 |
| hook 作用域 | `ctx.on(..., {global:true})` 全局 | preset scope 内，不加 global |
| 会话隔离 | `state.sessions Map` 手工过滤 | 引擎按 preset scope 自动隔离 |
| 人设注入 | `agent/pre-step` 改 messages | `@deepseek-ai/dsh-persona` 走 systemPrompt.section |
| 面板 | 有 | 有（Host 层，用 `presetForSession` 判断当前预设） |

## 安装（真机，尚未验证）

```
# 通过 plugin_manager install_bundle，target 设为本目录绝对路径；
# 或在 DSH 里：把本目录作为本地 bundle 安装。
```

## 输出管线（RESPON 协议 + 格式校正重试）

`companion/index.js` 在 preset scope 内包住 `llm/stream`，参照 dsh-social-bridge-plugin 的
`decision-format.js` / `resolveSocialDecision` 实现四层：

1. **只取最终文本**：工具轮原样放行（工具调用的文字永远不是聊天回复）；只有 `finish.kind === 'stop'` 的最终文本轮才进入协议解析。
2. **严格解析** `analyzeReply`：整条输出必须以 `RESPON`（容忍 `RESPOND:` / 加粗 / 全角冒号）开头，或为 `SILENT`；正文中不得有思考链痕迹（`<think>` 标签、`思考过程：` 类行首标题等）。代码围栏里的示例不受影响。
3. **格式校正重试** `repairRound`：解析失败时不吞也不漏——用 `ctx.llm.stream()` 发起一次校正调用（复用原请求的 provider/model + 完整上下文，追加校正指令；不带 tools、不带 sessionId、30s 超时）。调用带 `purpose: 'sxn-buddy-format-repair'`，本插件监听器见到 purpose 就放行，避免递归。
4. **兑底提取** `lenientReply`：校正不可用或仍不合格时，取任意位置标记后的内容或全文（去掉思考块），保证绝不"已读不回"。

存档 `repaired` 字段：`ok` = 校正后成功；`failed` = 走的兑底。方便在手机上 grep 存档排查。

测试：`cd preset-bundle && node test/repair.test.mjs && node test/repair.integration.test.mjs`（前者纯函数，后者 mock 引擎跑完整 llm/stream 瀑布）。

## 诚实说明

- 声明格式、scope 规则、API 出处已逐行核对官方文档与源码。
- `preset 子插件 ctx.on('llm/stream') 不加 global 即按 scope 隔离`、`ctx.provide 的存档服务 preset 可见` 这两点**按文档推导，未经真机运行**。
- 本机 `sdk/plugin-kit` 的 check 只检查 dsh-go 原生面板清单，**不校验 agent-preset 声明**；预设行的最终有效性要看 `plugin_manager list_plugins` 里 `preset-companion` 行的激活状态。
