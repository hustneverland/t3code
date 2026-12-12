package expo.modules.t3agentnotifications

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import org.json.JSONObject

internal class PersonalEvent(val id: String, val path: String, val title: String, val message: String)

internal class PersonalSnapshot(json: JSONObject, environmentId: String) {
  init {
    require(json.getString("environmentId") == environmentId)
  }

  private val counts = json.getJSONObject("counts")
  private fun count(name: String) = counts.getInt(name).also { require(it >= 0) }
  val summary = "进行中 ${count("running")} · 待处理 ${count("waiting")} · " +
    "答完了 ${count("answered")} · 异常 ${count("problems")}"
  val events = buildList {
    val entries = json.getJSONArray("events")
    require(entries.length() <= 50)
    for (index in 0 until entries.length()) {
      val entry = entries.getJSONObject(index)
      val message = when (entry.getString("kind")) {
        "approval" -> "等你审批"
        "decision" -> "等你拍板"
        "input" -> "等你回复"
        "failed" -> "任务出问题了"
        "answer" -> "答完了"
        else -> continue
      }
      val id = entry.getString("id")
      val thread = entry.getString("threadId")
      require(EVENT_ID.matches(id) && thread.isNotBlank() && thread != "." && thread != "..")
      val path = "/threads/${Uri.encode(environmentId)}/${Uri.encode(thread)}"
      add(PersonalEvent(id, path, entry.getString("title").take(100), message))
    }
  }

  companion object {
    private val EVENT_ID = Regex("[0-9a-f]{64}")
  }
}

internal class PersonalAlerts(private val context: Context) {
  private val manager = requireNotNull(context.getSystemService(NotificationManager::class.java))
  private val prefs = context.getSharedPreferences("xingye.personal.alerts", Context.MODE_PRIVATE)

  fun prepareChannels() {
    if (Build.VERSION.SDK_INT >= 26) {
      manager.createNotificationChannels(
        listOf(
          NotificationChannel(ALERT, "会话提醒", NotificationManager.IMPORTANCE_HIGH),
          NotificationChannel(STATUS, "星野连接状态", NotificationManager.IMPORTANCE_LOW)
        )
      )
    }
  }

  fun permitted(): Boolean {
    if (!manager.areNotificationsEnabled()) return false
    if (Build.VERSION.SDK_INT < 26) return true
    val channel = manager.getNotificationChannel(ALERT) ?: return false
    return channel.importance != NotificationManager.IMPORTANCE_NONE
  }

  fun ongoing(summary: String): Notification = base(STATUS)
    .setContentTitle("星野")
    .setContentText(summary)
    .setStyle(NotificationCompat.BigTextStyle().bigText(summary))
    .setContentIntent(AgentNotifications.contentIntent(context, "t3code", null, STATUS_ID))
    .setOnlyAlertOnce(true)
    .setOngoing(true)
    .setSilent(true)
    .setPriority(NotificationCompat.PRIORITY_LOW)
    .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    .build()

  fun update(summary: String) = manager.notify(STATUS_ID, ongoing(summary))

  fun clear() {
    prefs.edit().clear().commit()
    manager.activeNotifications.filter { it.tag?.startsWith(TAG) == true }
      .forEach { manager.cancel(it.tag, it.id) }
  }

  // Android can silently drop a submitted notification (e.g. per-app limit).
  // Only a card that the system actually listed may suppress the backup channel.
  fun confirmed(ids: Set<String>): Set<String> {
    if (ids.isEmpty() || !permitted()) return emptySet()
    val previous = prefs.getStringSet("confirmed", emptySet()).orEmpty()
    val tags = manager.activeNotifications.mapTo(mutableSetOf()) { it.tag }
    val displayed = ids.filterTo(mutableSetOf()) { it in previous || TAG + it in tags }
    if (!previous.containsAll(displayed)) {
      check(prefs.edit().putStringSet("confirmed", previous + displayed).commit())
    }
    return displayed
  }

  private val handler = Handler(Looper.getMainLooper())
  private val pending = linkedMapOf<String, PersonalEvent>()
  private var nextBatchAt = 0L

  fun stopPending() {
    handler.removeCallbacksAndMessages(null)
    pending.clear()
  }

  // An acknowledged alert stays in the snapshot until the host resolves it. A user's
  // swipe dismisses the local notification without causing the next snapshot to repost it.
  fun reconcile(
    snapshot: PersonalSnapshot,
    scheme: String,
    current: () -> Boolean = { true }
  ): Set<String> {
    val visible = snapshot.events.mapTo(mutableSetOf()) { it.id }
    val previous = prefs.getStringSet("delivered", emptySet()).orEmpty()
    val delivered = previous.intersect(visible)
    for (id in previous - visible) manager.cancel(TAG + id, ALERT_ID)
    if (previous != delivered) {
      val confirmed = prefs.getStringSet("confirmed", emptySet()).orEmpty().intersect(delivered)
      check(prefs.edit().putStringSet("delivered", delivered).putStringSet("confirmed", confirmed).commit())
    }
    stopPending()
    if (!permitted()) return emptySet()
    for (event in snapshot.events) if (event.id !in delivered) pending[event.id] = event
    postBatch(scheme, current)
    return visible
  }

  // A reconnect may deliver a full inbox at once. Leave room for the foreground
  // notification and discard queued work as soon as its snapshot is superseded.
  private fun postBatch(scheme: String, current: () -> Boolean) {
    if (pending.isEmpty() || !current() || !permitted()) return
    val now = SystemClock.elapsedRealtime()
    if (now < nextBatchAt) {
      scheduleBatch(scheme, current, nextBatchAt - now)
      return
    }
    nextBatchAt = now + 1_000L
    val delivered = prefs.getStringSet("delivered", emptySet()).orEmpty().toMutableSet()
    for (event in pending.values.take(3)) {
      pending.remove(event.id)
      val intent = AgentNotifications.contentIntent(context, scheme, event.path, ALERT_ID) ?: continue
      val alert = base(ALERT)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setDefaults(Notification.DEFAULT_ALL)
        .setContentTitle(event.title.ifBlank { "星野" })
        .setContentText(event.message)
        .setContentIntent(intent)
        .setAutoCancel(true)
        .setOnlyAlertOnce(true)
        .build()
      manager.notify(TAG + event.id, ALERT_ID, alert)
      delivered.add(event.id)
    }
    prefs.edit().putStringSet("delivered", delivered).apply()
    if (pending.isNotEmpty()) scheduleBatch(scheme, current, 1_000L)
  }

  private fun scheduleBatch(scheme: String, current: () -> Boolean, delayMs: Long) {
    handler.postDelayed({
      synchronized(PersonalMessaging) {
        runCatching { postBatch(scheme, current) }.onFailure { stopPending() }
      }
    }, delayMs)
  }

  private fun base(channel: String) = NotificationCompat.Builder(context, channel)
    .setSmallIcon(R.drawable.agent_activity_mark)
    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
    .setShowWhen(false)

  companion object {
    const val STATUS_ID = 73002
    private const val ALERT_ID = 73003
    private const val TAG = "xingye-message:"
    private const val ALERT = "xingye-alerts"
    private const val STATUS = "xingye-connection"
  }
}
