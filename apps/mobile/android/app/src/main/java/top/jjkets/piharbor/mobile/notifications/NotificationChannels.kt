package top.jjkets.piharbor.mobile.notifications

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import top.jjkets.piharbor.mobile.MainActivity
import top.jjkets.piharbor.mobile.R

/**
 * The three notification channels (android app design §6.5) and the posting
 * helpers of the `remoteMessaging` shell.
 *
 * - `pi-harbor-reply`: high importance, sound and heads-up — approvals, questions.
 * - `pi-harbor-done`: default importance — a turn finished or failed.
 * - `pi-harbor-service`: low importance, ongoing — the foreground service (§6.2).
 *
 * The copy (title and body) always comes from the JS layer, which resolves it
 * from decrypted events through @pi-harbor/i18n (§6.4, §7.2); the relay never
 * sees it. Only the channel names and the boot-restart fallback live in strings.
 */
object NotificationChannels {
  const val REPLY = "pi-harbor-reply"
  const val DONE = "pi-harbor-done"
  const val SERVICE = "pi-harbor-service"

  /** Idempotent: Android keeps a channel's user settings once it exists. */
  fun ensure(context: Context) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    manager.createNotificationChannel(
      NotificationChannel(REPLY, context.getString(R.string.notification_channel_reply), NotificationManager.IMPORTANCE_HIGH))
    manager.createNotificationChannel(
      NotificationChannel(DONE, context.getString(R.string.notification_channel_done), NotificationManager.IMPORTANCE_DEFAULT))
    manager.createNotificationChannel(
      NotificationChannel(SERVICE, context.getString(R.string.notification_channel_service), NotificationManager.IMPORTANCE_LOW))
  }

  private fun channelId(channel: String): String =
    when (channel) {
      "reply" -> REPLY
      "done" -> DONE
      else -> SERVICE
    }

  /**
   * “View”: an explicit Intent to MainActivity with `FLAG_IMMUTABLE` (§8).
   * The activity ignores outside extras, so the tap only brings the app back.
   */
  fun contentIntent(context: Context, requestCode: Int): PendingIntent {
    val intent = Intent(context, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    return PendingIntent.getActivity(
      context, requestCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  /**
   * Posts (or updates) one notification keyed by `id`. The JS id is
   * `<category>:<hostId>:<approvalId | inputId | turnId>` (§6.4); Android wants
   * an int, so its stable hash is the id. `alert=false` for a repeated id keeps
   * “the same id only updates, never pops again” (§6.4).
   */
  fun post(context: Context, id: String, channel: String, title: String, body: String, alert: Boolean) {
    ensure(context)
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val builder = Notification.Builder(context, channelId(channel))
      // A status-bar icon is a visual asset; the framework placeholder stands in
      // until the visual pass adds a dedicated silhouette.
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(body)
      .setAutoCancel(true)
      .setOnlyAlertOnce(!alert)
      .setContentIntent(contentIntent(context, id.hashCode()))
    manager.notify(id.hashCode(), builder.build())
  }

  fun cancel(context: Context, id: String) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    manager.cancel(id.hashCode())
  }
}
