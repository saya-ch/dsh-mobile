package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundNotificationWiringTest {
    private fun source(path: String): String = File("src/main/$path").readText()

    @Test
    fun manifestAndBridgeExposeAnOptInNonExportedService() {
        val manifest = source("AndroidManifest.xml")
        assertTrue(manifest.contains("android.permission.FOREGROUND_SERVICE"))
        assertTrue(manifest.contains("android.permission.FOREGROUND_SERVICE_DATA_SYNC"))
        // Match the service element itself: other components in this manifest also declare exported="false".
        val serviceElement = manifest.substringAfter("<service").substringBefore(">")
        assertTrue(serviceElement.contains("android:name=\".BackgroundNotificationService\""))
        assertTrue(serviceElement.contains("android:exported=\"false\""))
        assertTrue(serviceElement.contains("android:foregroundServiceType=\"dataSync\""))

        val bridge = source("java/io/github/sayach/dshmobile/NativeBridge.kt")
        assertTrue(bridge.contains("notification.background.get"))
        assertTrue(bridge.contains("notification.background.set"))
        assertFalse(bridge.contains(".addJavascriptInterface("))
    }

    @Test
    fun serviceUsesPairedCredentialsAndTheDedicatedBackgroundRoute() {
        val service = source("java/io/github/sayach/dshmobile/BackgroundNotificationService.kt")
        val activity = source("java/io/github/sayach/dshmobile/MainActivity.kt")
        assertTrue(service.contains("taskProgressSessionReuse.session(record, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)"))
        assertTrue(service.contains("PinnedTls.socketFactory"))
        assertTrue(service.contains("\"/mobile-access/background-events\""))
        assertTrue(service.contains("__Host-dsh_ma_session"))
        assertTrue(service.contains("TaskNotificationPublisher.post"))
        assertTrue(service.contains("START_STICKY"))
        assertTrue(activity.contains("bridge.onSetBackgroundNotifications = ::setBackgroundNotifications"))
        assertTrue(activity.contains("BackgroundNotificationService.resumeIfEnabled(this, record.key)"))
        assertTrue(activity.contains("BackgroundNotificationService.disable(this)"))
    }

    @Test
    fun backgroundStatusAndFailureReasonsAreExposedWithoutSecrets() {
        val service = source("java/io/github/sayach/dshmobile/BackgroundNotificationService.kt")
        val notification = source("java/io/github/sayach/dshmobile/BackgroundTaskNotification.kt")
        val bridge = source("java/io/github/sayach/dshmobile/NativeBridge.kt")
        val activity = source("java/io/github/sayach/dshmobile/MainActivity.kt")
        assertTrue(service.contains("fun status(context: Context, sourceDeviceKey: String? = null): JSONObject"))
        assertTrue(service.contains("\"connected\""))
        assertTrue(service.contains("\"lastEventAt\""))
        assertTrue(service.contains("\"lastError\""))
        // The page-side completion tag and the background key share one namespace so the
        // same Session+turn stays a single record (issue #400).
        assertTrue(notification.contains("dsh-task-done-"))
        assertTrue(service.contains("BackgroundTaskNotification.tag(sessionId, turn)"))
        // The service is the only delivery decision-maker; the page yields on the published
        // `enabled && connected && canPost` status, and the OS-level gate lives in one helper.
        assertFalse(service.contains("AppProcessForeground"))
        assertTrue(service.contains("if (!TaskNotificationPublisher.canPost(this))"))
        assertTrue(service.contains("recordFailure(\"notify:blocked\")"))
        assertTrue(service.contains("\"canPost\""))
        assertTrue(service.contains("TaskNotificationPublisher.canPost(context)"))
        val publisher = source("java/io/github/sayach/dshmobile/TaskNotificationPublisher.kt")
        assertTrue(publisher.contains("fun canPost(context: Context): Boolean"))
        assertTrue(publisher.contains("NotificationManagerCompat.from(context).areNotificationsEnabled()"))
        assertTrue(publisher.contains("IMPORTANCE_NONE"))
        assertTrue(service.contains("BackgroundTaskNotification.eventText(event, \"title\")"))
        assertTrue(service.contains("BackgroundTaskNotification.eventText(event, \"body\")"))
        assertTrue(service.contains("Log.w(LOG_TAG"))
        assertTrue(bridge.contains("var onGetBackgroundNotificationStatus"))
        assertTrue(bridge.contains("status?.invoke()"))
        assertTrue(activity.contains("BackgroundNotificationService.status(this, browserDeviceKey.orEmpty())"))
        assertTrue(activity.contains("resumeIfEnabled"))
    }

    @Test
    fun warmNotificationTapUsesTheLivePageBeforeReloading() {
        val activity = source("java/io/github/sayach/dshmobile/MainActivity.kt")
        assertTrue(activity.contains("window.__dshMobileOpenSession"))
        assertTrue(activity.contains("evaluateJavascript(script)"))
        assertTrue(activity.contains("if (handled) clearPendingNotificationNavigation()"))
        assertTrue(activity.contains("else browser.loadUrl(full)"))
        assertTrue(activity.contains("notificationNavigationGeneration != requestGeneration"))
        // The cold-start path still owns its pending route through showBrowser().
        assertTrue(activity.contains("pendingNotificationNavigate"))
    }

    @Test
    fun serviceStopsOnAPlatformTimeoutWithoutDiscardingTheOptIn() {
        val service = source("java/io/github/sayach/dshmobile/BackgroundNotificationService.kt")
        // Android 14 delivers the bounded type through onTimeout(startId); Android 15+ for dataSync
        // through onTimeout(startId, fgsType). Both must stop the service, but a spent time budget
        // refills: withdrawing the opt-in there turned a temporary platform stop into a silent
        // "the user turned it off" (#442).
        assertTrue(service.contains("override fun onTimeout(startId: Int)"))
        assertTrue(service.contains("override fun onTimeout(startId: Int, fgsType: Int)"))
        assertTrue(service.contains("stopForeground(STOP_FOREGROUND_REMOVE)"))
        assertTrue(service.contains("withdrawOptInUnless(BackgroundStopReason.FOREGROUND_TIMEOUT)"))
        // The withdrawal decision is the policy's, not a bare write at each stop site.
        assertTrue(service.contains("private fun withdrawOptInUnless(reason: BackgroundStopReason)"))
        assertTrue(service.contains("if (!BackgroundOptInPolicy.keepsOptIn(reason)) setEnabled(this, false)"))
        // A rejected platform start keeps the opt-in: only an unreachable disk copy withdraws it.
        assertTrue(service.contains("recordStatusError(context, \"start:rejected\")"))

        val publisher = source("java/io/github/sayach/dshmobile/TaskNotificationPublisher.kt")
        assertTrue(publisher.contains("data = Uri.parse(NativeBridgePolicy.notificationIntentData(tag))"))
    }

    @Test
    fun taskReminderPrivacyAndDedupeAreWiredAcrossAllPublishers() {
        val publisher = source("java/io/github/sayach/dshmobile/TaskNotificationPublisher.kt")
        assertTrue(publisher.contains(".setOnlyAlertOnce(true)"))
        val publishing = publisher.substringAfter("fun post(").substringBefore("internal fun cancelLegacyRecord")
        assertTrue(publishing.contains("if (!canPost(context)) return false"))
        assertTrue(publishing.indexOf("ensureChannel(context, manager)") < publishing.indexOf("if (!canPost(context)) return false"))
        assertTrue(publishing.indexOf("manager.notify(") < publishing.indexOf("return true"))

        val live = source("java/io/github/sayach/dshmobile/TaskProgressLiveUpdate.kt")
        val post = live.substringAfter("private fun postCompletion(").substringBefore("private fun completionToken(")
        assertFalse(post.contains("isConnectedFor("))
        assertTrue(post.contains("BackgroundTaskNotification.alreadyDelivered("))
        assertTrue(post.contains(".setVisibility(NotificationCompat.VISIBILITY_PRIVATE)"))
        assertTrue(post.contains("BackgroundTaskNotification.progressBody("))
        assertTrue(live.contains("service.getBoolean(\"generic_text\", false)"))

        val service = source("java/io/github/sayach/dshmobile/BackgroundNotificationService.kt")
        val notifyTask = service.substringAfter("private fun notifyTask(").substringBefore("private val localeResources")
        assertTrue(notifyTask.contains("val genericOnly = isGenericReminderText(this)"))
        assertTrue(notifyTask.contains("genericOnly,"))
        assertTrue(notifyTask.contains("stillBound = { canDeliverTask(record, source) }"))
        assertTrue(notifyTask.contains("TaskProgressLiveUpdate.deliverBackgroundCompletion(this, sessionId, turn, record, source,"))
        assertTrue(service.contains("replay = event == \"task-progress-snapshot\""))
        assertTrue(notifyTask.contains("recordFailure(\"notify:failed\")"))

        val activity = source("java/io/github/sayach/dshmobile/MainActivity.kt")
        assertTrue(activity.contains("showTaskReminderPrivacySettings()"))
        assertTrue(activity.contains("private fun showTaskReminderPrivacySettings()"))
        assertTrue(activity.contains("R.string.task_reminder_privacy_on"))
        assertTrue(activity.contains("R.string.task_reminder_privacy_off"))
        assertTrue(activity.contains("BackgroundNotificationService.setGenericReminderText(this, index == 1)"))

        val bridge = source("java/io/github/sayach/dshmobile/NativeBridge.kt")
        assertTrue(bridge.contains("BackgroundTaskNotification.bridgeNotificationText("))
    }
}
