package top.jjkets.piharbor.mobile.notifications

import android.content.Context

/**
 * A-12's “后台保持连接” switch, mirrored natively so the boot receiver can read
 * it before any JavaScript runs (android app design §6.2).
 *
 * The JS layer owns the stored setting (it lives in the sealed settings
 * document); the bridge writes this mirror whenever the service is started or
 * stopped, and the notification's “暂停后台连接” action clears it.
 */
object BackgroundPreference {
  private const val PREFERENCES = "pi-harbor-notifications"
  private const val KEY_KEEP_CONNECTED = "keepConnected"

  fun enabled(context: Context): Boolean =
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getBoolean(KEY_KEEP_CONNECTED, false)

  fun setEnabled(context: Context, enabled: Boolean) {
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
      .edit()
      .putBoolean(KEY_KEEP_CONNECTED, enabled)
      .apply()
  }
}
