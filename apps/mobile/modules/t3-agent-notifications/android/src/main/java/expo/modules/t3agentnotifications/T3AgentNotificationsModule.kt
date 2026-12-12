package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    Events("personalStatusChanged")
    OnStartObserving {
      PersonalMessaging.statusChanged = { sendEvent("personalStatusChanged", emptyMap<String, Any>()) }
    }
    OnStopObserving { PersonalMessaging.statusChanged = null }
    OnDestroy { PersonalMessaging.statusChanged = null }

    Function("personalEnvironment") {
      appContext.reactContext?.let { PersonalMessaging.environment(it) }
    }

    Function("personalStatus") { PersonalMessaging.status }

    AsyncFunction("configurePersonal") {
        environmentId: String,
        baseUrl: String,
        token: String,
        scheme: String,
        enable: Boolean,
        dpop: Boolean
      ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      PersonalMessaging.configure(context, PersonalConnection(environmentId, baseUrl, token, scheme, dpop), enable)
    }

    AsyncFunction("clearPersonal") { environmentId: String ->
      appContext.reactContext?.let { PersonalMessaging.clear(it, environmentId) }
    }

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }
  }
}
