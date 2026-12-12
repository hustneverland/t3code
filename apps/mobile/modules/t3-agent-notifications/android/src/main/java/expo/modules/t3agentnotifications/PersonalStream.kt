package expo.modules.t3agentnotifications

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import kotlin.concurrent.thread
import kotlin.random.Random

internal class PersonalStream(private val context: Context) {
  private val closed = CountDownLatch(1)
  @Volatile private var stream: HttpsURLConnection? = null
  @Volatile private var posting: HttpsURLConnection? = null
  private var renewedToken: String? = null

  fun close() {
    if (closed.count == 0L) return
    closed.countDown()
    // Disconnecting a blocked Android TLS socket may itself block the lifecycle thread.
    thread(name = "xingye-notification-close") {
      posting?.disconnect()
      stream?.disconnect()
    }
  }

  fun listen(
    connection: PersonalConnection,
    disconnected: (String) -> Unit,
    stopped: (String) -> Unit,
    displayed: (Set<String>) -> Set<String>,
    receive: (PersonalSnapshot) -> Set<String>
  ) {
    var retryMs = 1_000L
    var renewalNeeded = false
    var retriedRenewal = false
    while (closed.count > 0L) {
      try {
        if (renewalNeeded) renew(connection)
        val request = request(connection, STREAM)
        stream = request
        if (closed.count == 0L) return
        checkResponse(request)
        if (request.contentType?.substringBefore(';') != "text/event-stream") throw Unavailable()
        renewalNeeded = false
        retriedRenewal = false
        readEvents(connection, request, displayed) { snapshot ->
          retryMs = 1_000L
          receive(snapshot)
        }
        if (closed.count > 0L) disconnected("offline")
      } catch (_: SignerUnavailable) {
        // Retry after unlock or a foreground resume without discarding the paired session.
        stopped("signerBlocked")
        return
      } catch (_: ExpiredToken) {
        if (!connection.dpop || retriedRenewal) {
          stopped("invalid")
          return
        }
        if (!renewalNeeded) {
          renewalNeeded = true
          continue
        }
        // Confirm a rejected renewal once after backoff before disabling delivery.
        retriedRenewal = true
      } catch (_: Forbidden) {
        stopped("invalid")
        return
      } catch (_: ReceiptSuperseded) {
        // The host removed an event while the OS was posting it. Reconcile a fresh snapshot.
        if (closed.await(250, TimeUnit.MILLISECONDS)) return
        continue
      } catch (_: Unavailable) {
        if (closed.count == 0L) return
        if (stream != null) renewalNeeded = false
        disconnected("unavailable")
      } catch (_: Exception) {
        if (closed.count == 0L) return
        disconnected("offline")
      } finally {
        stream?.disconnect()
        stream = null
      }
      if (closed.await(retryMs + Random.nextLong(250), TimeUnit.MILLISECONDS)) return
      retryMs = (retryMs * 2).coerceAtMost(30_000L)
    }
  }

  private fun readEvents(
    connection: PersonalConnection,
    request: HttpsURLConnection,
    displayed: (Set<String>) -> Set<String>,
    receive: (PersonalSnapshot) -> Set<String>
  ) {
    request.inputStream.bufferedReader().use { reader ->
      var confirmed = emptySet<String>()
      var submitted = emptySet<String>()
      while (closed.count > 0L) {
        val line = reader.readLine() ?: break
        require(line.length < 1_048_576)
        val snapshot = line.startsWith("data:")
        if (snapshot) {
          val json = JSONObject(line.substring(5))
          if (json.getString("environmentId") != connection.environmentId) throw Forbidden()
          submitted = receive(PersonalSnapshot(json, connection.environmentId))
          confirmed = confirmed.intersect(submitted)
        }
        // Android may list a submitted notification asynchronously. Recheck at
        // 200/500/1000 ms, then let subsequent updates or heartbeats cover larger batches.
        val delays = if (snapshot) REGISTRATION_DELAYS else IMMEDIATE
        for (delay in delays) {
          if (confirmed.size == submitted.size || closed.await(delay, TimeUnit.MILLISECONDS)) break
          val pending = displayed(submitted - confirmed)
          if (pending.isEmpty() || closed.count == 0L) continue
          val body = JSONObject().put("ids", JSONArray(pending)).toString().toByteArray()
          check(post(connection, ACK, body).optBoolean("ok"))
          confirmed = confirmed + pending
        }
      }
    }
  }

  private fun renew(connection: PersonalConnection) {
    // A renewable direct token can renew the same session even after its
    // short expiry. A restart can use the sealed original without touching JS storage.
    val body = PersonalDpop.renewalBody(renewedToken ?: connection.token)
    val response = post(connection, TOKEN, body)
    check(response.getString("token_type") == "DPoP")
    renewedToken = response.getString("access_token").also { token ->
      require(token.isNotEmpty() && token.all { it.code in 33..126 })
    }
  }

  private fun post(connection: PersonalConnection, path: String, body: ByteArray): JSONObject {
    val request = request(connection, path)
    posting = request
    try {
      check(closed.count > 0L)
      val type = if (path == TOKEN) "application/x-www-form-urlencoded" else "application/json"
      request.setRequestProperty("Content-Type", type)
      request.doOutput = true
      request.setFixedLengthStreamingMode(body.size)
      request.outputStream.use { it.write(body) }
      if (path == ACK && request.responseCode == 409) throw ReceiptSuperseded()
      checkResponse(request)
      return request.inputStream.bufferedReader().use { JSONObject(it.readText()) }
    } finally {
      request.disconnect()
      posting = null
    }
  }

  private fun request(connection: PersonalConnection, path: String): HttpsURLConnection {
    val url = URL(connection.baseUrl + path)
    val method = if (path == STREAM) "GET" else "POST"
    val token = renewedToken ?: connection.token
    return (url.openConnection() as HttpsURLConnection).apply {
      instanceFollowRedirects = false
      useCaches = false
      requestMethod = method
      connectTimeout = 5_000
      readTimeout = if (path == STREAM) 50_000 else 5_000
      if (connection.dpop) {
        val bound = token.takeUnless { path == TOKEN }
        val proof = try {
          PersonalDpop.proof(context, method, url.toExternalForm(), bound)
        } catch (_: Exception) {
          throw SignerUnavailable()
        }
        setRequestProperty("DPoP", proof)
        if (bound != null) setRequestProperty("Authorization", "DPoP $bound")
      } else {
        check(path != TOKEN)
        setRequestProperty("Authorization", "Bearer $token")
      }
      setRequestProperty("Accept", if (path == STREAM) "text/event-stream" else "application/json")
      setRequestProperty("Accept-Encoding", "identity")
    }
  }

  private fun checkResponse(request: HttpsURLConnection) {
    when (request.responseCode) {
      200 -> return
      401 -> throw ExpiredToken()
      403 -> throw Forbidden()
      else -> throw Unavailable()
    }
  }

  private class SignerUnavailable : IOException()
  private class ExpiredToken : IOException()
  private class Forbidden : IOException()
  private class ReceiptSuperseded : IOException()
  private class Unavailable : IOException()

  companion object {
    private const val STREAM = "/api/personal-notifications/stream"
    private const val ACK = "/api/personal-notifications/ack"
    private const val TOKEN = "/oauth/token"
    private val REGISTRATION_DELAYS = longArrayOf(0L, 200L, 300L, 500L)
    private val IMMEDIATE = longArrayOf(0L)
  }
}
