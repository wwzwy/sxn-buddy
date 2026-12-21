// dsh-companion · 电脑侧自测
//
// 两个层次：
//   1) 官方检查器（无需装依赖）：node test/check.mjs
//      清单 + 面板视图的静态检查，措辞与手机 App 一致。
//   2) 官方测试宿主的逻辑用例（需 @deepseek-ai/dsh-llm）：node test/unit.mjs
//      人设注入、RESPON 过滤、存档、面板数据、切角色/切模式。
//      不启动 DSH 引擎，不模拟屏幕；只验证引擎里的 JS 逻辑。
//
// 依赖安装（在 plugin/ 目录执行）：npm install --ignore-scripts
// 官方测试宿主从 dsh-go 源码仓库引用（路径见 test/unit.mjs 里的 KIT 常量）。
