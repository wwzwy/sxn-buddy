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

## 诚实说明

- 声明格式、scope 规则、API 出处已逐行核对官方文档与源码。
- `preset 子插件 ctx.on('llm/stream') 不加 global 即按 scope 隔离`、`ctx.provide 的存档服务 preset 可见` 这两点**按文档推导，未经真机运行**。
- 本机 `sdk/plugin-kit` 的 check 只检查 dsh-go 原生面板清单，**不校验 agent-preset 声明**；预设行的最终有效性要看 `plugin_manager list_plugins` 里 `preset-companion` 行的激活状态。
