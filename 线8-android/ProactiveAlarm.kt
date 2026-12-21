// 线8 · 定时主动关心的"手"（第 1 部分）：系统闹钟 + 唤醒接收器
// 放置：dsh-go 的 android/app/src/main/kotlin/<包名>/proactive/ProactiveAlarm.kt
// 注册：AndroidManifest.xml 里声明 ProactiveReceiver（exported=false）
//
// TODO(1)：把 package 改成 dsh-go 实际包名。

package <dsh-go包名>.proactive

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock

object ProactiveAlarm {
    private const val REQUEST_CODE = 0x50F7

    /** 按 intervalMinutes 注册一个不精确重复闹钟；App 进程被杀也能到点唤醒。 */
    fun schedule(context: Context, intervalMinutes: Int) {
        if (intervalMinutes <= 0) return
        val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        am.setInexactRepeating(
            AlarmManager.ELAPSED_REALTIME_WAKEUP,
            SystemClock.elapsedRealtime(),
            intervalMinutes * 60_000L,
            pendingIntent(context),
        )
    }

    fun cancel(context: Context) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        am.cancel(pendingIntent(context))
    }

    private fun pendingIntent(context: Context): PendingIntent {
        val intent = Intent(context, ProactiveReceiver::class.java)
        return PendingIntent.getBroadcast(
            context, REQUEST_CODE, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}

class ProactiveReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        // Android 8+ 后台执行受限，这里只把活儿转给 WorkManager（见 ProactiveWorker.kt）。
        ProactiveWorker.enqueue(context)
    }
}
