// 线8 · 定时主动关心的"手"（第 2 部分）：唤醒后调引擎 tick → 前台不通知、后台发通知
// 放置：dsh-go 的 android/app/src/main/kotlin/<包名>/proactive/ProactiveWorker.kt
//
// TODO(1)：package 改成 dsh-go 实际包名。
// TODO(2)：EngineBridge.proactiveTick() 换成 dsh-go 现有桥接调用（见文末注释）。
// TODO(3)：isAppForeground() 用 dsh-go 自己的前台状态（如 ProcessLifecycleOwner 或自建标志）。
// TODO(4)：setSmallIcon 换成 dsh-go 自己的通知小图标。

package <dsh-go包名>.proactive

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters

object ProactiveWorker {
    private const val UNIQUE = "dsh-companion-proactive"

    fun enqueue(context: Context) {
        val request = OneTimeWorkRequestBuilder<ProactiveWork>().build()
        WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE, ExistingWorkPolicy.REPLACE, request)
    }
}

class ProactiveWork(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        // 调用插件 proactive.tick(sessionKey)，拿到 {sessionKey, text, action}。
        val result = EngineBridge.proactiveTick()
        if (result.action == "send" && !isAppForeground()) {
            ProactiveNotify.show(applicationContext, result.text)
        }
        return Result.success()
    }

    private fun isAppForeground(): Boolean {
        // TODO(3)：返回 App 是否在前台。前台时主动消息已在聊天里显示，不要重复通知。
        return false
    }
}

/**
 * 引擎桥接调用点（插件侧已实现 RPC 端点 rpc.mjs）。
 * 直连 127.0.0.1:<rpcPort 默认 11230>，Bearer token 鉴权：
 *   POST /proactive/tick   body={"sessionKey":"..."}   header="Authorization: Bearer <rpcToken>"
 *   token 在 <root>/config.json 的 rpcToken 字段（插件首次启动自动生成）。
 * Android 端用 dsh-go 现有 DshCarrier/DshHttpCarrier 直连即可。
 */
object EngineBridge {
    data class ProactiveResult(val sessionKey: String, val text: String, val action: String)

    fun proactiveTick(): ProactiveResult {
        // TODO(2)：真正调用桥接并解析 JSON。此处返回 silent 保证不误发通知。
        return ProactiveResult("", "", "silent")
    }
}

object ProactiveNotify {
    private const val CHANNEL_ID = "dsh-companion-proactive"
    private const val NOTIFY_ID = 0x50F8

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "主动关心", NotificationManager.IMPORTANCE_DEFAULT)
            )
        }
    }

    fun show(context: Context, text: String) {
        ensureChannel(context)
        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info) // TODO(4)：换成 dsh-go 自己的小图标
            .setContentTitle("她在找你")
            .setContentText(text)
            .setAutoCancel(true)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
        try {
            NotificationManagerCompat.from(context).notify(NOTIFY_ID, builder.build())
        } catch (_: SecurityException) {
            // Android 13+ 没有通知权限时静默。
        }
    }
}
