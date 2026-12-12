package expo.modules.t3agentnotifications

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.IBinder
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

class PersonalMessagingReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
      PersonalMessaging.resume(context)
    }
  }
}

internal object PersonalMessaging {
  @Volatile var statusChanged: (() -> Unit)? = null
  @Volatile var status = "stopped"
    private set

  private fun prefs(context: Context) = context.getSharedPreferences("xingye.personal.connection", Context.MODE_PRIVATE)

  fun environment(context: Context): String? = prefs(context).getString("environment", null)

  fun configuration(context: Context): String? = prefs(context).getString("connection", null)

  fun update(state: String) {
    if (status == state) return
    status = state
    statusChanged?.invoke()
  }

  @Synchronized
  fun configure(context: Context, connection: PersonalConnection, enable: Boolean): Boolean {
    if (context.packageName != "io.github.hustneverland.t3code") return false
    val selected = environment(context)
    if (!enable && selected != connection.environmentId) return false
    val current = configuration(context)?.let { runCatching { PersonalConnection.open(it) }.getOrNull() }
    if (selected != null && selected != connection.environmentId) clear(context, selected)
    val alerts = PersonalAlerts(context)
    alerts.prepareChannels()
    if (!alerts.permitted()) {
      if (selected != null) {
        context.stopService(Intent(context, PersonalMessagingService::class.java))
        update("blocked")
      }
      return false
    }
    if (current?.matches(connection) == true && status !in setOf("blocked", "signerBlocked", "stopped")) return true
    val saved = prefs(context).edit()
      .putString("environment", connection.environmentId)
      .putString("connection", connection.seal())
      .commit()
    if (!saved) return false
    val started = resume(context)
    if (enable && !started) clear(context, connection.environmentId)
    return started
  }

  @Synchronized
  fun resume(context: Context): Boolean {
    if (environment(context) == null) return false
    // Android can refuse background starts. Reopening the app retries the same opt-in.
    return runCatching {
      ContextCompat.startForegroundService(context, Intent(context, PersonalMessagingService::class.java))
      update("connecting")
      true
    }.getOrElse {
      update("blocked")
      false
    }
  }

  @Synchronized
  fun clear(context: Context, environmentId: String) {
    if (environment(context) != environmentId) return
    check(prefs(context).edit().clear().commit())
    context.stopService(Intent(context, PersonalMessagingService::class.java))
    PersonalAlerts(context).clear()
    update("stopped")
  }
}

class PersonalMessagingService : Service() {
  private val worker = Executors.newSingleThreadExecutor()
  private val alerts by lazy { PersonalAlerts(this) }
  @Volatile private var client: PersonalStream? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    try {
      alerts.prepareChannels()
      startForeground(PersonalAlerts.STATUS_ID, alerts.ongoing("正在连接…"))
    } catch (_: RuntimeException) {
      // The OS may deny promotion when restarting a sticky service in the background.
      PersonalMessaging.update("blocked")
      stopSelf(startId)
      return START_NOT_STICKY
    }
    PersonalMessaging.update("connecting")
    val sealed = PersonalMessaging.configuration(this)
    if (sealed == null || !alerts.permitted()) {
      PersonalMessaging.update(if (sealed == null) "stopped" else "blocked")
      stopSelf(startId)
      return START_NOT_STICKY
    }
    client?.close()
    val stream = PersonalStream(applicationContext)
    client = stream
    worker.execute {
      val connection = runCatching { PersonalConnection.open(sealed) }.getOrNull()
      if (connection == null) {
        handleFailure(stream, sealed, startId, "invalid")
        return@execute
      }
      stream.listen(
        connection,
        disconnected = { state ->
          synchronized(PersonalMessaging) {
            if (!current(stream, sealed)) {
              stream.close()
            } else {
              PersonalMessaging.update(state)
              alerts.update(if (state == "unavailable") "电脑端通知服务未就绪" else "连接中断，正在重连…")
            }
          }
        },
        stopped = { state -> handleFailure(stream, sealed, startId, state) },
        displayed = { ids ->
          synchronized(PersonalMessaging) {
            if (current(stream, sealed)) alerts.confirmed(ids) else emptySet()
          }
        },
        receive = { snapshot ->
          synchronized(PersonalMessaging) {
            if (!current(stream, sealed)) {
              stream.close()
              emptySet()
            } else if (!alerts.permitted()) {
              handleFailure(stream, sealed, startId, "blocked")
              emptySet()
            } else {
              val ids = alerts.reconcile(snapshot, connection.scheme) {
                current(stream, sealed)
              }
              alerts.update(snapshot.summary)
              PersonalMessaging.update("connected")
              ids
            }
          }
        }
      )
    }
    return START_STICKY
  }

  private fun current(stream: PersonalStream, sealed: String) =
    client === stream && PersonalMessaging.configuration(this) == sealed

  private fun handleFailure(stream: PersonalStream, sealed: String, startId: Int, state: String) {
    synchronized(PersonalMessaging) {
      if (!current(stream, sealed)) return
      stream.close()
      if (state == "invalid") {
        PersonalMessaging.environment(this)?.let { PersonalMessaging.clear(this, it) }
      }
      PersonalMessaging.update(state)
      stopSelf(startId)
    }
  }

  override fun onDestroy() {
    synchronized(PersonalMessaging) {
      client?.close()
      client = null
      alerts.stopPending()
    }
    worker.shutdown()
    if (PersonalMessaging.status !in setOf("invalid", "blocked", "signerBlocked")) PersonalMessaging.update("stopped")
    super.onDestroy()
  }
}
