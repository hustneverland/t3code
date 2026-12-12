package expo.modules.t3agentnotifications

import android.net.Uri
import android.util.Base64
import expo.modules.t3nativecontrols.T3DpopKeys
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.math.BigInteger
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.AlgorithmParameters

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33, 36], manifest = Config.NONE)
class PersonalDpopTest {
  private val flags = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
  private val key = T3DpopKeys.generate().let { bytes ->
    JSONObject()
      .put("d", Base64.encodeToString(bytes.copyOfRange(0, 32), flags))
      .put("x", Base64.encodeToString(bytes.copyOfRange(33, 65), flags))
      .put("y", Base64.encodeToString(bytes.copyOfRange(65, 97), flags))
  }

  private fun json(part: String) = JSONObject(String(Base64.decode(part, flags)))

  @Test
  fun signsEachResourceRequestWithAFreshProofAndOnlyThePublicCoordinates() {
    val endpoint = "https://mac.example.test:18444/api/personal-notifications/stream"
    val parts = PersonalDpop.proof(key, "GET", endpoint, "sample").split('.')
    val header = json(parts[0])
    assertEquals("ES256", header.getString("alg"))
    assertEquals("dpop+jwt", header.getString("typ"))
    assertEquals(key.getString("x"), header.getJSONObject("jwk").getString("x"))
    assertFalse(header.getJSONObject("jwk").has("d"))
    val claims = json(parts[1])
    assertEquals("GET", claims.getString("htm"))
    assertEquals(endpoint, claims.getString("htu"))
    val digest = MessageDigest.getInstance("SHA-256").digest("sample".toByteArray())
    assertEquals(Base64.encodeToString(digest, flags), claims.getString("ath"))
    val next = PersonalDpop.proof(key, "GET", endpoint, "sample").split('.')
    assertNotEquals(claims.getString("jti"), json(next[1]).getString("jti"))
    val point = ECPoint(
      BigInteger(1, Base64.decode(key.getString("x"), flags)),
      BigInteger(1, Base64.decode(key.getString("y"), flags))
    )
    val curve = AlgorithmParameters.getInstance("EC").apply {
      init(ECGenParameterSpec("secp256r1"))
    }.getParameterSpec(ECParameterSpec::class.java)
    val publicKey = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(point, curve))
    val verifier = Signature.getInstance("SHA256withECDSAinP1363Format")
    verifier.initVerify(publicKey)
    verifier.update((parts[0] + "." + parts[1]).toByteArray())
    org.junit.Assert.assertTrue(verifier.verify(Base64.decode(parts[2], flags)))
  }

  @Test
  fun renewalProofDoesNotExposeTheSubjectToken() {
    val endpoint = "https://mac.example.test/oauth/token"
    val proof = PersonalDpop.proof(key, "POST", endpoint, null)
    val claims = json(proof.split('.')[1])
    assertEquals("POST", claims.getString("htm"))
    assertEquals(endpoint, claims.getString("htu"))
    assertFalse(claims.has("ath"))
    val form = Uri.parse("https://local.test/?" + String(PersonalDpop.renewalBody("sample+&/=")))
    assertEquals("sample+&/=", form.getQueryParameter("subject_token"))
    assertEquals("urn:ietf:params:oauth:grant-type:token-exchange", form.getQueryParameter("grant_type"))
    assertEquals("urn:ietf:params:oauth:token-type:access_token", form.getQueryParameter("subject_token_type"))
    assertEquals(form.getQueryParameter("subject_token_type"), form.getQueryParameter("requested_token_type"))
  }
}
