package top.jjkets.piharbor.mobile

import android.app.Application
import android.content.pm.ApplicationInfo
import android.util.Log
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import top.jjkets.piharbor.mobile.keystore.KeystorePackage
import top.jjkets.piharbor.mobile.notifications.NotificationPackage

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Not autolinked: the Keystore bridge belongs to this app alone (§3.4).
          add(KeystorePackage())
          // Not autolinked either: the notification shell and its foreground service (§6).
          add(NotificationPackage())
        },
      // Load from Metro in a debug build. React Native otherwise takes this from
      // the `react-android` artifact's own `ReactBuildConfig.DEBUG`, which is
      // false for the artifact this workspace resolves, and the app then looks
      // for a pre-bundled asset that a debug APK does not contain. The
      // debuggable flag is the runtime truth for the installed package.
      useDevSupport = isDebuggable(),
    )
  }

  override fun onCreate() {
    super.onCreate()
    Log.i(LOG_TAG, "dev support = " + isDebuggable())
    loadReactNative(this)
  }

  /** True for a debug APK; false for anything signed and shipped. */
  private fun isDebuggable(): Boolean =
      (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

  companion object {
    private const val LOG_TAG = "PiHarborMobile"
  }
}
