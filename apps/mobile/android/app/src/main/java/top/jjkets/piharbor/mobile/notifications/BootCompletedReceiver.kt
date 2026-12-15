package top.jjkets.piharbor.mobile.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import top.jjkets.piharbor.mobile.R

/**
 * Restarts the `remoteMessaging` service after boot when A-12's switch is on
 * (android app design §6.2). `BOOT_COMPLETED` is a protected broadcast from the
 * system; the receiver is declared non-exported so no other app can reach it
 * (§8), and it only ever starts the service with an explicit Intent.
 *
 * Android 15 restricts which foreground service types may start from a boot
 * broadcast — whether `remoteMessaging` is allowed is T-MC-18 and must be
 * checked on a device.
 */
class BootCompletedReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
    if (!BackgroundPreference.enabled(context)) return
    RemoteMessagingService.start(
      context,
      context.getString(R.string.notification_reconnecting),
      context.getString(R.string.app_name),
      context.getString(R.string.notification_pause_background),
    )
  }
}
