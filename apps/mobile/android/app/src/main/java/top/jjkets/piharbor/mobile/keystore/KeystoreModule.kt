package top.jjkets.piharbor.mobile.keystore

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The Android Keystore bridge (android app design §3.4).
 *
 * One AES-256-GCM key per purpose, generated inside the Keystore — in StrongBox
 * when the device has one. Key material never leaves the keystore; JavaScript
 * only ever sees sealed bytes. The app refuses to sign in when this module
 * cannot produce a key, rather than falling back to a weaker protector
 * (T-MC-17), so `isAvailable` performs a real seal/open round trip.
 */
class KeystoreModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = NAME

  @ReactMethod
  fun isAvailable(promise: Promise) {
    promise.resolve(
        try {
          val probe = byteArrayOf(0x50, 0x49)
          val sealed = sealBytes(PROBE_ALIAS, probe)
          openBytes(PROBE_ALIAS, sealed)?.contentEquals(probe) == true
        } catch (error: Throwable) {
          false
        })
  }

  /** Seals `plaintextBase64` under the key for `name`; resolves to base64. */
  @ReactMethod
  fun seal(name: String, plaintextBase64: String, promise: Promise) {
    try {
      val plaintext = Base64.decode(plaintextBase64, Base64.NO_WRAP)
      promise.resolve(Base64.encodeToString(sealBytes(name, plaintext), Base64.NO_WRAP))
    } catch (error: Throwable) {
      promise.reject(ERROR_SEAL_FAILED, error.message, error)
    }
  }

  /** Opens `sealedBase64` under the key for `name`; resolves to base64 or null. */
  @ReactMethod
  fun open(name: String, sealedBase64: String, promise: Promise) {
    try {
      val sealed = Base64.decode(sealedBase64, Base64.NO_WRAP)
      val plaintext = openBytes(name, sealed)
      promise.resolve(plaintext?.let { Base64.encodeToString(it, Base64.NO_WRAP) })
    } catch (error: Throwable) {
      // A key that was invalidated (lock-screen change, restore to a new phone)
      // cannot open old bytes; that is a re-login, not a crash.
      promise.resolve(null)
    }
  }

  /**
   * Stores `json` under `name` as a sealed blob (design §3.4): the account
   * document and the phone's own settings live here, encrypted by the same
   * Keystore key, so a copied data directory yields ciphertext.
   */
  @ReactMethod
  fun putDocument(name: String, json: String, promise: Promise) {
    try {
      val sealed = sealBytes(SLOT_ALIAS_PREFIX + name, json.toByteArray(Charsets.UTF_8))
      val encoded = Base64.encodeToString(sealed, Base64.NO_WRAP)
      // `commit` (not `apply`): the caller awaits this promise before it treats
      // the document as saved, and a queued async write can be lost with the
      // process.
      val written = preferences().edit().putString(slotKey(name), encoded).commit()
      if (!written) {
        promise.reject(ERROR_WRITE_FAILED, "the document slot could not be written")
        return
      }
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_WRITE_FAILED, error.message, error)
    }
  }

  /** Returns the stored JSON, or `null` when absent or no longer openable. */
  @ReactMethod
  fun getDocument(name: String, promise: Promise) {
    try {
      val encoded = preferences().getString(slotKey(name), null)
      if (encoded == null) {
        promise.resolve(null)
        return
      }
      val sealed = Base64.decode(encoded, Base64.NO_WRAP)
      val plaintext = openBytes(SLOT_ALIAS_PREFIX + name, sealed)
      // Undecryptable means this is a new device (key gone) or a corrupt slot:
      // either way the app starts signed out instead of failing to boot.
      promise.resolve(plaintext?.toString(Charsets.UTF_8))
    } catch (error: Throwable) {
      promise.resolve(null)
    }
  }

  /** Removes a slot; used on sign-out and when a document cannot be parsed. */
  @ReactMethod
  fun deleteDocument(name: String, promise: Promise) {
    try {
      preferences().edit().remove(slotKey(name)).commit()
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject(ERROR_WRITE_FAILED, error.message, error)
    }
  }

  private fun preferences() =
      reactContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

  private fun sealBytes(name: String, plaintext: ByteArray): ByteArray {
    val key = secretKey(name)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, key)
    val ciphertext = cipher.doFinal(plaintext)
    val iv = cipher.iv
    val sealed = ByteArray(iv.size + ciphertext.size)
    System.arraycopy(iv, 0, sealed, 0, iv.size)
    System.arraycopy(ciphertext, 0, sealed, iv.size, ciphertext.size)
    return sealed
  }

  private fun openBytes(name: String, sealed: ByteArray): ByteArray? {
    if (sealed.size <= GCM_IV_BYTES) return null
    val key = secretKey(name)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(
        Cipher.DECRYPT_MODE,
        key,
        GCMParameterSpec(GCM_TAG_BITS, sealed, 0, GCM_IV_BYTES),
    )
    return try {
      cipher.doFinal(sealed, GCM_IV_BYTES, sealed.size - GCM_IV_BYTES)
    } catch (error: Throwable) {
      null
    }
  }

  private fun secretKey(name: String): SecretKey {
    val alias = aliasOf(name)
    val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
    (keyStore.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }

    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEY_STORE)
    val spec =
        KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val strongBoxSpec =
          KeyGenParameterSpec.Builder(
                  alias,
                  KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
              )
              .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
              .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
              .setKeySize(256)
              .setIsStrongBoxBacked(true)
              .build()
      try {
        generator.init(strongBoxSpec)
        return generator.generateKey()
      } catch (error: StrongBoxUnavailableException) {
        // Fall through to the ordinary Keystore: still hardware-backed on most
        // devices, and the port has no weaker tier below this one.
      } catch (error: java.security.ProviderException) {
        // Some StrongBox implementations report failure this way.
      }
    }

    generator.init(spec)
    return generator.generateKey()
  }

  private fun aliasOf(name: String): String = "$ALIAS_PREFIX$name"

  /** A document slot's key in the preferences file; the name is caller-chosen. */
  private fun slotKey(name: String): String = "$SLOT_KEY_PREFIX$name"

  companion object {
    const val NAME = "KeystoreModule"
    private const val ERROR_SEAL_FAILED = "E_KEYSTORE_SEAL"
    private const val ANDROID_KEY_STORE = "AndroidKeyStore"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val ALIAS_PREFIX = "pi-harbor:"
    private const val PROBE_ALIAS = "availability"
    private const val GCM_IV_BYTES = 12
    private const val GCM_TAG_BITS = 128
    private const val ERROR_WRITE_FAILED = "E_KEYSTORE_WRITE"
    private const val PREFERENCES = "pi-harbor-documents"
    private const val SLOT_KEY_PREFIX = "slot:"
    /**
     * One Keystore alias per slot: a key invalidated for one document (a
     * re-enrolled lock screen, say) must not take the others with it.
     */
    private const val SLOT_ALIAS_PREFIX = "document:"
  }
}
