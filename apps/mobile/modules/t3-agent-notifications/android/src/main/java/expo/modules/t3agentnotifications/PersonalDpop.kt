package expo.modules.t3agentnotifications

import android.content.Context
import android.util.Base64
import expo.modules.core.ModuleRegistry
import expo.modules.securestore.AuthenticationHelper
import expo.modules.securestore.SecureStoreModule
import expo.modules.securestore.SecureStoreOptions
import expo.modules.securestore.encryptors.AESEncryptor
import expo.modules.t3nativecontrols.T3DpopKeys
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import java.net.URLEncoder
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID

internal object PersonalDpop {
  private const val KEY = "t3code.cloud.dpop-proof-key"
  private const val ACCESS_TYPE = "urn:ietf:params:oauth:token-type:access_token"
  private const val GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange"
  private const val FLAGS = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

  // At boot there is no React bridge for getItemAsync. Use the installed Expo
  // SecureStore AES reader, for this one non-biometric app entry only. Never
  // generate, copy, replace or delete the pairing's signing key here.
  private fun readKey(context: Context): JSONObject {
    val options = SecureStoreOptions()
    val prefs = context.getSharedPreferences("SecureStore", Context.MODE_PRIVATE)
    val value = prefs.getString("${options.keychainService}-$KEY", null) ?: prefs.getString(KEY, null)
    val item = JSONObject(checkNotNull(value))
    require(item.getString("scheme") == AESEncryptor.NAME)
    require(!item.optBoolean(AuthenticationHelper.REQUIRE_AUTHENTICATION_PROPERTY))
    val reader = AESEncryptor()
    val alias = if (item.optBoolean(SecureStoreModule.USES_KEYSTORE_SUFFIX_PROPERTY)) {
      reader.getExtendedKeyStoreAlias(options, false)
    } else {
      reader.getKeyStoreAlias(options)
    }
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val entry = store.getEntry(alias, null) as KeyStore.SecretKeyEntry
    val auth = AuthenticationHelper(context, ModuleRegistry(emptyList(), emptyList()))
    val encoded = runBlocking { reader.decryptItem(KEY, item, entry, options, auth) }
    return JSONObject(encoded)
  }

  fun proof(context: Context, method: String, address: String, token: String?) =
    proof(readKey(context), method, address, token)

  fun proof(key: JSONObject, method: String, address: String, token: String?): String {
    val publicKey = JSONObject().put("kty", "EC").put("crv", "P-256")
      .put("x", key.getString("x")).put("y", key.getString("y"))
    val header = JSONObject().put("typ", "dpop+jwt").put("alg", "ES256").put("jwk", publicKey)
    val payload = JSONObject().put("htm", method).put("htu", address)
      .put("jti", UUID.randomUUID().toString()).put("iat", System.currentTimeMillis() / 1000)
    if (token != null) payload.put("ath", encode(MessageDigest.getInstance("SHA-256").digest(token.toByteArray())))
    val input = encode(header.toString().toByteArray()) + "." + encode(payload.toString().toByteArray())
    val privateKey = Base64.decode(key.getString("d"), FLAGS)
    return try {
      input + "." + encode(T3DpopKeys.sign(privateKey, input.toByteArray()))
    } finally {
      privateKey.fill(0)
    }
  }

  fun renewalBody(token: String): ByteArray = listOf(
    "grant_type" to GRANT_TYPE,
    "subject_token" to token,
    "subject_token_type" to ACCESS_TYPE,
    "requested_token_type" to ACCESS_TYPE
  ).joinToString("&") { (key, value) -> "$key=${URLEncoder.encode(value, "UTF-8")}" }.toByteArray()

  private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, FLAGS)
}
