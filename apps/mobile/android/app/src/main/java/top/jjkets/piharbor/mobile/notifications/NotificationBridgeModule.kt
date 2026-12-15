package top.jjkets.piharbor.mobile.notifications

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * The JS bridge of the notification shell (android app design §6.2, §6.5, §7.1
 * A-12). `src/platform/notifications-native.ts` is its only caller, and it
 * degrades to "not available" when this module is missing.
 *
 * The bridge is deliberately thin: whether the service may run, what is
 * posted and which ids are deduped are decided in TypeScript and tested in
 * Node (`features/notifications`). Nothing here logs notification content.
 */
class NotificationBridgeModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = NAME

  /** Notification permission, battery-optimization exemption and service state for A-12. */
  @ReactMethod
  fun permission(promise: Promise) {
    try {
      val manager = reactContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      val allowed = (manager?.areNotificationsEnabled() ?: false) && postNotificationsGranted()
      val power = reactContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
      val ignoring = power?.isIgnoringBatteryOptimizations(reactContext.packageName) ?: false
      promise.resolve(
        Arguments.createMap().apply {
          putBoolean("notificationsAllowed", allowed)
          putBoolean("ignoringBatteryOptimizations", ignoring)
          putBoolean("serviceRunning", RemoteMessagingService.running)
        })
    } catch (error: Throwable) {
      promise.reject(ERROR_PERMISSION, error.message, error)
    }
  }

  private fun postNotificationsGranted(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      reactContext.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
          PackageManager.PERMISSION_GRANTED
    } else {
      true
    }

  /** Starts (or updates) the remoteMessaging foreground service and mirrors the switch. */
  @ReactMethod
  fun startService(title: String, body: String, pauseLabel: String, promise: Promise) {
    try {
      BackgroundPreference.setEnabled(reactContext, true)
      RemoteMessagingService.start(reactContext, title, body, pauseLabel)
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_SERVICE, error.message, error)
    }
  }

  @ReactMethod
  fun stopService(promise: Promise) {
    try {
      BackgroundPreference.setEnabled(reactContext, false)
      RemoteMessagingService.stop(reactContext)
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_SERVICE, error.message, error)
    }
  }

  @ReactMethod
  fun postNotification(
      id: String,
      channel: String,
      title: String,
      body: String,
      alert: Boolean,
      promise: Promise,
  ) {
    try {
      NotificationChannels.post(reactContext, id, channel, title, body, alert)
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_POST, error.message, error)
    }
  }

  @ReactMethod
  fun cancelNotification(id: String, promise: Promise) {
    try {
      NotificationChannels.cancel(reactContext, id)
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_POST, error.message, error)
    }
  }

  /**
   * Opens this app's system settings page. The app-details screen carries both
   * the notification switch and the battery-optimization entry (§6.2, A-12).
   * No `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` dialog is used: that permission
   * depends on the distribution decision (§11).
   */
  @ReactMethod
  fun openSystemSettings(promise: Promise) {
    try {
      val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
        .setData(Uri.fromParts("package", reactContext.packageName, null))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      reactContext.startActivity(intent)
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_SETTINGS, error.message, error)
    }
  }

  companion object {
    const val NAME = "NotificationBridge"
    private const val ERROR_PERMISSION = "E_NOTIFICATION_PERMISSION"
    private const val ERROR_SERVICE = "E_NOTIFICATION_SERVICE"
    private const val ERROR_POST = "E_NOTIFICATION_POST"
    private const val ERROR_SETTINGS = "E_NOTIFICATION_SETTINGS"
  }
}
