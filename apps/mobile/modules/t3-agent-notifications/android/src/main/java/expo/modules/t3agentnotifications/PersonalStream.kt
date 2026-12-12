package expo.modules.t3agentnotifications

import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import kotlin.concurrent.thread
import kotlin.random.Random

internal class PersonalStream {
  private val closed = CountDownLatch(1)
  @Volatile private var stream: HttpsURLConnection? = null
  @Volatile private var receipt: HttpsURLConnection? = null

  fun close() {
    if (closed.count == 0L) return
    closed.countDown()
    // Disconnecting a blocked Android TLS socket may itself block the lifecycle thread.
    thread(name = "xingye-notification-close") {
      receipt?.disconnect()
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
    while (closed.count > 0L) {
      try {
        val request = request(connection, "stream")
        stream = request
        if (closed.count == 0L) return
        checkResponse(request)
        if (request.contentType?.substringBefore(';') != "text/event-stream") throw Unavailable()
        request.inputStream.bufferedReader().use { reader ->
          var confirmed = emptySet<String>()
          var submitted = emptySet<String>()
          while (closed.count > 0L) {
            val line = reader.readLine() ?: break
            require(line.length < 1_048_576)
            if (line.startsWith("data:")) {
              submitted = receive(PersonalSnapshot(JSONObject(line.substring(5)), connection.environmentId))
              confirmed = confirmed.intersect(submitted)
              retryMs = 1_000L
            }
            // A queued notification can become visible between SSE frames.
            val pending = displayed(submitted - confirmed)
            if (pending.isNotEmpty() && closed.count > 0L) {
              acknowledge(connection, pending)
              confirmed = confirmed + pending
            }
          }
        }
        if (closed.count > 0L) disconnected("offline")
      } catch (_: Unauthorized) {
        stopped("invalid")
        return
      } catch (_: Unavailable) {
        if (closed.count == 0L) return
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

  private fun acknowledge(connection: PersonalConnection, ids: Set<String>) {
    val request = request(connection, "ack")
    receipt = request
    try {
      if (closed.count == 0L) return
      request.requestMethod = "POST"
      request.setRequestProperty("Content-Type", "application/json")
      request.doOutput = true
      val body = JSONObject().put("ids", JSONArray(ids)).toString().toByteArray()
      request.setFixedLengthStreamingMode(body.size)
      request.outputStream.use { it.write(body) }
      checkResponse(request)
      val response = request.inputStream.bufferedReader().use { it.readLine() }
      check(response != null && JSONObject(response).optBoolean("ok"))
    } finally {
      request.disconnect()
      receipt = null
    }
  }

  private fun request(connection: PersonalConnection, path: String): HttpsURLConnection {
    val url = URL("${connection.baseUrl}/api/personal-notifications/$path")
    return (url.openConnection() as HttpsURLConnection).apply {
      instanceFollowRedirects = false
      useCaches = false
      connectTimeout = 5_000
      readTimeout = if (path == "stream") 50_000 else 5_000
      setRequestProperty("Authorization", "Bearer ${connection.token}")
      setRequestProperty("Accept", if (path == "stream") "text/event-stream" else "application/json")
      setRequestProperty("Accept-Encoding", "identity")
    }
  }

  private fun checkResponse(request: HttpsURLConnection) {
    when (request.responseCode) {
      200 -> return
      401, 403 -> throw Unauthorized()
      else -> throw Unavailable()
    }
  }

  private class Unauthorized : IOException()
  private class Unavailable : IOException()
}
