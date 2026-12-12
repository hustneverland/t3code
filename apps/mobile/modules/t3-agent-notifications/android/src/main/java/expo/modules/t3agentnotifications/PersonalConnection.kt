package expo.modules.t3agentnotifications

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Keep credentials out of intents, extras, exception messages and the JS status channel.
internal class PersonalConnection(
  val environmentId: String,
  baseUrl: String,
  val token: String,
  val scheme: String,
  val dpop: Boolean = false
) {
  val baseUrl = baseUrl.trimEnd('/')

  init {
    val url = URI(this.baseUrl)
    require(url.scheme == "https" && !url.host.isNullOrBlank() && url.rawUserInfo == null)
    require(url.rawQuery == null && url.rawFragment == null && url.normalize() == url)
    require(token.isNotBlank() && token.all { it.code in 33..126 })
    require(environmentId.isNotBlank() && scheme in setOf("t3code", "t3code-preview", "t3code-dev"))
  }

  fun matches(other: PersonalConnection) =
    environmentId == other.environmentId && baseUrl == other.baseUrl && token == other.token &&
      scheme == other.scheme && dpop == other.dpop

  fun seal(): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key() ?: createKey())
    val json = JSONObject()
      .put("environment", environmentId).put("base", baseUrl).put("token", token).put("scheme", scheme)
      .put("dpop", dpop)
    return Base64.encodeToString(cipher.iv + cipher.doFinal(json.toString().toByteArray()), Base64.NO_WRAP)
  }

  companion object {
    private const val ALIAS = "xingye.personal.messaging"
    private const val STORE = "AndroidKeyStore"

    private fun key() = KeyStore.getInstance(STORE).apply { load(null) }.getKey(ALIAS, null) as? SecretKey

    private fun createKey(): SecretKey {
      val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build()
      return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).apply { init(spec) }.generateKey()
    }

    fun open(sealed: String): PersonalConnection {
      val bytes = Base64.decode(sealed, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, checkNotNull(key()), GCMParameterSpec(128, bytes, 0, 12))
      val json = JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
      return PersonalConnection(
        json.getString("environment"),
        json.getString("base"),
        json.getString("token"),
        json.getString("scheme"),
        json.optBoolean("dpop", false)
      )
    }
  }
}
