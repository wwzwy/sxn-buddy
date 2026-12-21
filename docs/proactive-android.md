# 线8 · 安卓原生提醒（定时主动关心的"手"）

> 目标：App 后台/锁屏时，把线7 生成的主动消息通过系统通知送达；前台走软件内消息（已自动）。
> 位置：dsh-go 的 Android 宿主（Kotlin），**不在本插件目录**。参照 dsh-go 现有后台保活与通知通道。

## 职责划分

- **脑（线7，引擎插件）**：到点生成一句（或 SILENT），把 `{sessionKey, text}` 交给桥接。
- **手（线8，Android）**：`AlarmManager`/`WorkManager` 准点唤醒 → 触发插件 `proactive.tick` → 发通知。

## 关键点

1. **前台**：主动轮的结果已经被 interceptor 的 `llm/stream` 过滤后直接显示在聊天里，**无需额外处理**；此时不要重复弹通知。
2. **后台/锁屏**：引擎内的 `setInterval` 可能被系统冻结，必须用系统闹钟（`AlarmManager.setInexactRepeating` 或 `WorkManager`）在时间点唤醒，再调插件 `proactive.tick`。
3. **唤醒后**：若 `tick` 返回 `action='send'` 且 App 在后台 → 发系统通知；点通知进对应会话。若 `action='silent'` → 什么都不做。

## Kotlin 参考骨架（按 dsh-go 工程结构落位，接口名以其桥接为准）

```kotlin
// ProactiveScheduler.kt
object ProactiveScheduler {
    fun schedule(intervalMinutes: Int) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val intent = Intent(context, ProactiveReceiver::class.java)
        val pi = PendingIntent.getBroadcast(
            context, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        am.setInexactRepeating(
            AlarmManager.ELAPSED_REALTIME_WAKEUP,
            SystemClock.elapsedRealtime(),
            intervalMinutes * 60_000L,
            pi
        )
    }
}

class ProactiveReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        // 1. 连接/唤醒引擎桥接
        // 2. 调插件 proactive.tick(sessionKey) -> {action, text}
        // 3. 若 action == "send" 且 App 在后台 -> 发系统通知（NotificationManager）
        // 4. 若前台 -> 不通知（聊天里已显示）
    }
}
```

## 验收

- 锁屏状态到点能收到通知；点通知能进对应会话。
- App 前台时不重复通知（主动消息已在聊天里显示）。
- 安静时段（quietHours）不触发通知。
