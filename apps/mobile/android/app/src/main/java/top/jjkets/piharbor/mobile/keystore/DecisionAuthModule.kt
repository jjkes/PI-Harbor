package top.jjkets.piharbor.mobile.keystore

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.RequiresApi
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.common.LifecycleState
import top.jjkets.piharbor.mobile.R

/** One OS prompt per response. Only Android sees credentials, never the bridge. */
class DecisionAuthModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context), LifecycleEventListener {

  private val main = Handler(Looper.getMainLooper())
  private class Attempt(val owner: Activity, val id: String, val promise: Promise) {
    val signal = CancellationSignal()
    val started = SystemClock.elapsedRealtime()
    var requestCode: Int? = null
  }
  private var pending: Attempt? = null
  private var invalidated = false
  private val timeout = Runnable { pending?.let { finish(it, false) } }
  private val results = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      val attempt = pending ?: return
      if (attempt.owner === activity && attempt.requestCode == requestCode) {
        finish(attempt, resultCode == Activity.RESULT_OK)
      }
    }
  }

  init {
    context.addActivityEventListener(results)
    context.addLifecycleEventListener(this)
  }

  override fun getName() = "DecisionAuth"

  @ReactMethod
  fun verify(id: String, promise: Promise) {
    main.post {
      val owner = context.currentActivity
      if (invalidated || pending != null || owner == null || owner.isFinishing || owner.isDestroyed ||
          context.lifecycleState != LifecycleState.RESUMED || !owner.hasWindowFocus()) {
        promise.resolve(false)
        return@post
      }
      val attempt = Attempt(owner, id, promise)
      pending = attempt
      main.postDelayed(timeout, TIMEOUT_MS)
      try {
        val keyguard = owner.getSystemService(KeyguardManager::class.java)
        if (keyguard?.isDeviceSecure != true) {
          finish(attempt, false, unavailable = true)
        } else if (keyguard.isDeviceLocked) {
          finish(attempt, false)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          prompt(attempt)
        } else {
          legacyCredential(attempt, keyguard)
        }
      } catch (_: RuntimeException) {
        finish(attempt, false)
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun prompt(attempt: Attempt) {
    val owner = attempt.owner
    val prompt = BiometricPrompt.Builder(owner)
        .setTitle(owner.getString(R.string.app_name))
        .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
        .build()
    prompt.authenticate(attempt.signal, owner.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
      override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
        finish(attempt, true)
      }
      // A mismatch keeps the OS prompt open for another attempt; only
      // success or a terminal error settles this response.
      override fun onAuthenticationFailed() = Unit
      override fun onAuthenticationError(errorCode: Int, errString: CharSequence) = finish(attempt, false)
    })
  }

  @Suppress("DEPRECATION")
  private fun legacyCredential(attempt: Attempt, keyguard: KeyguardManager) {
    val intent = keyguard.createConfirmDeviceCredentialIntent(attempt.owner.getString(R.string.app_name), null)
    // Never recycle a code while an older Activity result could still arrive, including a JS reload.
    if (intent == null || nextCode > 0xffff) return finish(attempt, false)
    val code = nextCode++
    attempt.requestCode = code
    attempt.owner.startActivityForResult(intent, code)
  }

  private fun finish(attempt: Attempt, authenticated: Boolean, unavailable: Boolean = false) {
    if (pending !== attempt) return
    pending = null
    main.removeCallbacks(timeout)
    if (unavailable) {
      attempt.signal.cancel()
      attempt.promise.reject(ERROR_DEVICE_AUTH_UNAVAILABLE, "device authentication unavailable")
      return
    }
    if (!authenticated) attempt.signal.cancel()
    attempt.promise.resolve(authenticated && !invalidated && context.currentActivity === attempt.owner &&
        !attempt.owner.isFinishing && !attempt.owner.isDestroyed &&
        SystemClock.elapsedRealtime() - attempt.started < TIMEOUT_MS)
  }

  @ReactMethod
  fun cancel(id: String) {
    main.post { pending?.takeIf { it.id == id }?.let { finish(it, false) } }
  }

  // A system credential Activity can itself pause the React Activity.
  override fun onHostPause() = Unit
  override fun onHostResume() = Unit
  override fun onHostDestroy() { pending?.let { finish(it, false) } }

  override fun invalidate() {
    context.removeActivityEventListener(results)
    context.removeLifecycleEventListener(this)
    main.post {
      invalidated = true
      pending?.let { finish(it, false) }
    }
    super.invalidate()
  }

  companion object {
    private const val TIMEOUT_MS = 60_000L
    private const val ERROR_DEVICE_AUTH_UNAVAILABLE = "DEVICE_AUTH_UNAVAILABLE"
    private var nextCode = 0x5000
  }
}
