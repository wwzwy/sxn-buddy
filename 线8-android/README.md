# 线8 · 安卓原生提醒（代码已写完，待你贴进 dsh-go 跑）

> 这目录里是**可直接粘进 dsh-go 的 Kotlin**。线8 的"手"在 dsh-go 的 Android 宿主工程里，
> 不在本插件目录，所以需要你把它放进 dsh-go 仓库、补 4 个 TODO、然后构建跑真机。

## 一、放哪

把这两个 `.kt` 放到 dsh-go 的 Android 宿主工程里（路径以实际为准）：
```
android/app/src/main/kotlin/<包名>/proactive/
├── ProactiveAlarm.kt
└── ProactiveWorker.kt
```

## 二、要按 dsh-go 改的 4 个 TODO（都在代码里标了）

1. **包名**：两个文件的 `package <dsh-go包名>.proactive` → 换成 dsh-go 实际包名。
2. **EngineBridge.proactiveTick()**：插件侧已经加了本地 RPC 端点（`plugin/lib/rpc.mjs`），监听 `127.0.0.1:<rpcPort 默认 11230>`，Bearer token 鉴权。Android 端用 dsh-go 现有的 `DshCarrier` 直连即可：
   - `POST /proactive/tick`，body `{"sessionKey": "..."}`，header `Authorization: Bearer <rpcToken>`；
   - token 在 `<root>/config.json` 的 `rpcToken` 字段（插件首次启动自动生成）。
3. **isAppForeground()**：用 dsh-go 自己的前台状态判断（前台时不重复通知，主动消息已在聊天里显示）。
4. **通知小图标**：`setSmallIcon` 换成 dsh-go 自己的图标。

## 三、注册

在 `AndroidManifest.xml` 里注册接收器：
```xml
<receiver android:name=".<包名>.proactive.ProactiveReceiver" android:exported="false" />
```

## 四、怎么跑（这一步我这个环境做不了，得你来做）

1. 克隆 dsh-go 仓库，按它 README 装工具链（JDK 17 + Flutter 3.47.7 + Android SDK/NDK）。
2. 把上面两个 `.kt` 放进去、补 4 个 TODO、注册 receiver。
3. 在插件里补 `proactive.tick` 的 HTTP 端点（TODO 2）。
4. `bash tooling/build-apk.sh -f arm64` 构建，装到 Android 真机。
5. 打开"伴侣"面板 → 打开主动关心开关 → 锁屏等一个周期，看是否收到通知。

## 五、验收

- 锁屏到点能收通知；点通知进对应会话。
- App 前台时不重复通知（消息已在聊天里显示）。
- 安静时段（quietHours）不触发。

## 诚实说明

这个工作区没有 dsh-go 源码、没有 Flutter/Android 构建环境、也没有手机/模拟器，所以我只能把
Kotlin 写好、把落点和跑法写清楚，**实际"跑一次"需要你在 dsh-go 工程 + 真机上做**。
