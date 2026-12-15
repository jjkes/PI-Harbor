package top.jjkets.piharbor.mobile.notifications

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import top.jjkets.piharbor.mobile.MainActivity
import top.jjkets.piharbor.mobile.R

/**
 * The `remoteMessaging` foreground service (android app design §6.2).
 *
 * The service itself only keeps the low-importance persistent notification
 * alive and returns `START_STICKY`; whether it may run is decided in
 * `features/notifications/service.ts` — signed in, phone trusted, A-12's
 * “keep connected” switch on and POST_NOTIFICATIONS granted. Any one missing
 * stops it, and `NotificationBridge` is the only caller.
 *
 * The persistent notification says “已连接 N 台设备” or “正在重连” and offers
 * “暂停后台连接”; both strings are resolved by JS and passed as extras, with
 * resource fallbacks for the boot restart, where JS cannot run yet.
 *
 * Device-only behaviour — process death, task swipe, boot broadcasts on
 * Android 15 — is T-MC-18 and needs an emulator or phone; it is not verified by
 * the Node tests.
 */
class RemoteMessagingService : Service() {

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    NotificationChannels.ensure(this)
    running = true
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_PAUSE) {
      // “暂停后台连接” on the persistent notification: the JS layer clears the
      // switch the next time it runs; the native flag is cleared here too so a
      // boot cannot restart a paused service.
      BackgroundPreference.setEnabled(this, false)
      running = false
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      return START_NOT_STICKY
    }

    val title = intent?.getStringExtra(EXTRA_TITLE) ?: getString(R.string.notification_reconnecting)
    val body = intent?.getStringExtra(EXTRA_BODY) ?: getString(R.string.app_name)
    val pauseLabel = intent?.getStringExtra(EXTRA_PAUSE_LABEL)
      ?: getString(R.string.notification_pause_background)
    val notification = buildNotification(title, body, pauseLabel)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      // Android 14+: the type must match the manifest's remoteMessaging declaration.
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    running = true
    // §6.2: rebuilt and reconnected after the system kills the process.
    return START_STICKY
  }

  override fun onDestroy() {
    running = false
    stopForeground(STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }

  /** Every PendingIntent is explicit and immutable (§8). */
  private fun buildNotification(title: String, body: String, pauseLabel: String): Notification {
    val content = PendingIntent.getActivity(
      this, 0,
      Intent(this, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val pause = PendingIntent.getService(
      this, 1,
      Intent(this, RemoteMessagingService::class.java).setAction(ACTION_PAUSE),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val builder = Notification.Builder(this, NotificationChannels.SERVICE)
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(body)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(content)
      .addAction(Notification.Action.Builder(android.R.drawable.ic_media_pause, pauseLabel, pause).build())
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    return builder.build()
  }

  companion object {
    const val ACTION_PAUSE = "top.jjkets.piharbor.mobile.action.PAUSE_BACKGROUND"
    private const val NOTIFICATION_ID = 0x4242
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_BODY = "body"
    private const val EXTRA_PAUSE_LABEL = "pauseLabel"

    /** True while the service holds its foreground notification; read by the bridge. */
    @Volatile
    var running: Boolean = false
      private set

    fun start(context: Context, title: String, body: String, pauseLabel: String) {
      val intent = Intent(context, RemoteMessagingService::class.java)
        .putExtra(EXTRA_TITLE, title)
        .putExtra(EXTRA_BODY, body)
        .putExtra(EXTRA_PAUSE_LABEL, pauseLabel)
      try {
        context.startForegroundService(intent)
      } catch (error: Throwable) {
        // A background start restriction (Android 12+/15) leaves the service
        // stopped instead of crashing the app; T-MC-18 checks the device behaviour.
        running = false
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, RemoteMessagingService::class.java))
    }
  }
}
