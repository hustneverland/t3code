package expo.modules.t3agentnotifications

import android.app.Notification
import android.net.Uri
import android.os.Looper
import java.time.Duration
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33, 36], manifest = Config.NONE)
class PersonalNotificationsTest : AgentNotificationsFixture() {
  private val first = "a".repeat(64)
  private val second = "b".repeat(64)

  private fun event(id: String, thread: String = "thread") = JSONObject()
    .put("id", id).put("threadId", thread).put("kind", "decision").put("title", "Review")

  private fun snapshot(vararg events: JSONObject, environment: String = "mac"): PersonalSnapshot {
    val counts = JSONObject().put("running", 3).put("waiting", 2).put("answered", 1).put("problems", 0)
    val input = JSONObject().put("environmentId", environment)
      .put("counts", counts).put("events", JSONArray(events.toList()))
    return PersonalSnapshot(input, "mac")
  }

  @Test
  fun summaryAndAlertIntentsAreBoundToTheRightThreads() {
    val alerts = PersonalAlerts(context)
    alerts.prepareChannels()
    val snapshot = snapshot(event(first, "one/with?query#"), event(second, "two"))
    assertEquals("进行中 3 · 待处理 2 · 答完了 1 · 异常 0", snapshot.summary)
    assertEquals(setOf(first, second), alerts.reconcile(snapshot, "t3code"))
    val intents = manager.activeNotifications.associate {
      it.tag to shadowOf(it.notification.contentIntent).savedIntent.data
    }
    assertEquals(Uri.parse("t3code://threads/mac/one%2Fwith%3Fquery%23"), intents["xingye-message:$first"])
    assertEquals(Uri.parse("t3code://threads/mac/two"), intents["xingye-message:$second"])
    assertEquals(setOf(first, second), alerts.confirmed(setOf(first, second)))
    assertEquals(
      "等你拍板",
      manager.activeNotifications.first().notification.extras.getString(Notification.EXTRA_TEXT)
    )
  }

  @Test
  fun resendingReceiptsDoesNotRepostDismissedCardsAndResolvedCardsDisappear() {
    val alerts = PersonalAlerts(context)
    alerts.prepareChannels()
    val snapshot = snapshot(event(first), event(second))
    val posted = alerts.reconcile(snapshot, "t3code")
    assertEquals(posted, alerts.confirmed(posted))
    manager.activeNotifications.first().let { manager.cancel(it.tag, it.id) }
    val restarted = PersonalAlerts(context)
    assertEquals(posted, restarted.confirmed(restarted.reconcile(snapshot, "t3code")))
    assertEquals(1, manager.activeNotifications.size)
    restarted.reconcile(snapshot(), "t3code")
    assertTrue(manager.activeNotifications.isEmpty())
    assertTrue(restarted.confirmed(posted).isEmpty())
  }

  @Test
  fun aNewSnapshotCancelsTheRemainderOfABurst() {
    val alerts = PersonalAlerts(context)
    alerts.prepareChannels()
    val events = (1..5).map { event(it.toString().repeat(64), "thread-$it") }
    val ids = alerts.reconcile(snapshot(*events.toTypedArray()), "t3code")
    assertEquals(3, alerts.confirmed(ids).size)
    alerts.reconcile(snapshot(events.first()), "t3code")
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
    assertEquals(1, manager.activeNotifications.size)
    assertEquals(setOf("1".repeat(64)), alerts.confirmed(ids))
  }

  @Test
  fun rapidSnapshotsShareTheSameBatchLimit() {
    val alerts = PersonalAlerts(context)
    alerts.prepareChannels()
    alerts.reconcile(snapshot(event(first)), "t3code")
    val ids = alerts.reconcile(snapshot(event(first), event(second)), "t3code")
    assertEquals(setOf(first), alerts.confirmed(ids))
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
    assertEquals(ids, alerts.confirmed(ids))
  }

  @Test
  fun disabledOrDroppedNotificationsNeverAcknowledge() {
    val alerts = PersonalAlerts(context)
    alerts.prepareChannels()
    val snapshot = snapshot(event(first))
    shadowOf(manager).setNotificationsEnabled(false)
    assertTrue(alerts.reconcile(snapshot, "t3code").isEmpty())
    shadowOf(manager).setNotificationsEnabled(true)
    val posted = alerts.reconcile(snapshot, "t3code")
    manager.cancelAll()
    assertTrue(alerts.confirmed(posted).isEmpty())
    alerts.clear()
    assertEquals(setOf(first), alerts.reconcile(snapshot, "t3code"))
  }

  @Test
  fun rejectsWrongEnvironmentInvalidIdAndUnsafeTargets() {
    assertThrows(IllegalArgumentException::class.java) { snapshot(event(first), environment = "other") }
    assertThrows(IllegalArgumentException::class.java) { snapshot(event("invalid")) }
    for (url in listOf("http://example.test", "https://user@example.test", "https://example.test/?token")) {
      assertThrows(IllegalArgumentException::class.java) { PersonalConnection("mac", url, "test", "t3code") }
    }
  }
}
