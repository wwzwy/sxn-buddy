# sxn-buddy · dsh-companion（手机 dsh-go 引擎内伴侣插件）

> 解决核心痛点：**一个能办公（用工具）、也能聊天（人设）、还有聊天记录存档、还能定时主动关心**的助手。
> 形态：**DSH 引擎内 cordis 插件（脑） + dsh-go 原生面板（脸） + 手机本地存档（数据） + 安卓原生提醒（手）**。
> 不是独立代理进程，不是新界面；复用 dsh-go 现成聊天界面。

## 一、为什么是它

四条硬要求 + 三个能力 + 主动关心，拦截点都在 **DSH 引擎的模型对话层**，不在 UI：

| 需求 | 由哪个模块满足 |
|---|---|
| 每轮注入人设 | persona + interceptor（agent/pre-step 注入 user 消息） |
| RESPON 硬过滤 | protocol + interceptor（只放标记后内容，拦思考链） |
| JSON 自动落盘 | archive + interceptor（每轮 appendTurn） |
| 全程同一人格 | persona（权威源 + 防篡改） |
| 办公（用工具） | work-modes(assistant) + tools |
| 聊天（人设） | work-modes(social) + persona |
| 聊天记录存档 | archive（jsonl + 归档 + 检索） |
| 定时主动关心 | proactive（脑）+ 安卓原生提醒（手） |

架构直接复用 `dsh-social-bridge-plugin` 已跑通的三件套：
`social 聊天模式 + assistant 办公模式（separate-assistant-session-v1）+ 会话归档`，
两者**共用同一人格、共用 RESPON 协议**。

## 二、数据流

```
dsh-go 聊天框（原生/网页，用户已选模型渠道）
   │  POST /api/session/prompt
   ▼
DSH 引擎（手机 PRoot Ubuntu+Node）
   │  agent/pre-step   ←—— 请求注入（interceptor.mjs，改 decision.messages）
   │  llm/stream       ←—— 输出过滤 + 存档（异步生成器包装下游流）
   │    1. resolveRole：该会话绑了角色才处理，否则原样放行
   │    2. injectRequest：人设(persona) + 模式指令(modes) + 协议(protocol) 拼进 user 消息
   │    3. 调真实模型（用户已选渠道，不新增渠道、不起代理端口）
   │    4. filterResponse：protocol.parse 只放 RESPON 后内容、拦思考链、透传工具
   │    5. archive.appendTurn 落盘
   ▼
模型提供方（用户自带 BYOP）
```

**关键**：不注册新模型渠道，因此彻底避开此前「角色代理渠道不显示」的断点。
（真机已核验：llm/stream 是响应流中间件，注入改到 agent/pre-step；两者都拦得住 UI 会话。）

## 三、目录

```
sxn-buddy/
├── README.md            本文件
├── 分工.md              8 条开发线的任务卡
├── docs/contracts.md    模块间接口契约
└── plugin/              cordis 插件工程
    ├── package.json     含 dshGo 面板清单
    ├── cordis.patch.yml 只注册插件 + proactive 配置
    ├── index.js         入口
    └── lib/
        ├── core.mjs        线0 装配/共享 state
        ├── persona.mjs     线1 人设
        ├── protocol.mjs    线1 RESPON 协议
        ├── interceptor.mjs 线2 拦截（枢纽）
        ├── work-modes.mjs  线3 双模式
        ├── tools.mjs       线3 工具集
        ├── archive.mjs     线4 存档
        ├── panel.mjs       线5 面板
        └── proactive.mjs   线7 定时主动关心（线8 在 dsh-go 原生层）
```

## 四、并行开发策略

契约先行：接口在 `lib/*.mjs` + `docs/contracts.md` 定死，8 条线全并行、只依赖接口不依赖实现。
集成顺序：core → persona+protocol → interceptor → archive → work-modes+tools → panel → proactive → 原生闹钟。

## 五、总验收标准

1. 选一个角色发一句话：回复第一人称（人设注入）、只显示 RESPON 后内容（过滤）、archive 新增一行（落盘）。
2. assistant 模式让它读文件/查资料：实际调用工具并回传结果（办公）。
3. social 模式：简短接话、不调用工具（双模式隔离）。
4. 面板能切角色/切模式/看日志/清空（UI）。
5. 定时主动关心：到点翻记忆，有话说就发一句（软件内/系统通知），没事就安静。

## 六、定时主动关心（两条送达通道）

- **脑（线7，引擎插件）**：定时器到点 → 读记忆 → 判断门（PROACTIVE_HINT）→ 有话说就 RESPON 一句，没事 SILENT。
- **手（线8，dsh-go Android 原生层）**：前台=软件内消息，后台/锁屏=系统闹钟唤醒 + 通知。
- **按记忆主动关心**：判断门让她翻 `memory/<roleId>.md` 与笔记，自己决定要不要发、发什么，不是死板闹钟。

## 七、数据/目录约定
- 角色卡 `<root>/roles/<roleId>.md`、存档 `<root>/archive/<roleId>/<日期>.jsonl`、
  记忆 `<root>/memory/<roleId>.md`、笔记 `<root>/notes/`、配置 `<root>/config.json`。
