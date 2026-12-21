package io.github.sayach.dshmobile

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Exercises the actual framework builder and publisher, not a map of expected notification keys. */
@RunWith(AndroidJUnit4::class)
class TaskProgressLiveUpdateTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val stored = listOf("dsh_mobile_task_progress_widget", "dsh_mobile_island", LocalePreference.PREFERENCES_NAME)
    private lateinit var backup: Map<String, Map<String, *>>
    private val taskStartedAt = System.currentTimeMillis()
    private var snapshotClock = taskStartedAt
    private val store get() = TaskProgressWidgetStore(context)

    @Before
    fun prepare() {
        assumeTrue("the registered service must not own this manager fixture", !BackgroundNotificationService.isHosting())
        backup = stored.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        onMain { TaskProgressLiveUpdate.setAppRunning(context, false) }
        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName, android.Manifest.permission.POST_NOTIFICATIONS,
            )
            assertEquals(android.content.pm.PackageManager.PERMISSION_GRANTED,
                context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS))
        }
        TaskProgressLiveUpdate.ensureChannel(context, manager)
        stored.filter { it != LocalePreference.PREFERENCES_NAME }.forEach {
            assertTrue(context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit())
        }
        assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
            .edit().putString(LocalePreference.KEY, LocalePreference.ENGLISH).commit())
        onMain { TaskProgressLiveUpdate.cancelAll(context) }
    }

    @After
    fun restore() {
        if (!::backup.isInitialized) return
        onMain {
            TaskProgressLiveUpdate.setAppRunning(context, false)
            TaskProgressLiveUpdate.cancelAll(context)
        }
        manager.cancel(7911)
        backup.forEach { (name, values) ->
            val editor = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
            values.forEach { (key, value) ->
                when (value) {
                    is String -> editor.putString(key, value)
                    is Long -> editor.putLong(key, value)
                    is Int -> editor.putInt(key, value)
                    is Boolean -> editor.putBoolean(key, value)
                    is Float -> editor.putFloat(key, value)
                    is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
                }
            }
            assertTrue(editor.commit())
        }
    }

    @Test
    fun collapsedTitleShowsBothFailuresAndWaitingInput() {
        assertAttentionNotification(attentionProgress(WidgetTaskState.RUNNING, WidgetTaskState.WAITING,
            WidgetTaskState.FAILED, WidgetTaskState.DONE),
            "1 failed · 1 awaiting input", "1项失败 · 1项待决策", active = 2, unread = 1, failed = 1)
    }

    @Test
    fun collapsedTitleShowsFailuresWithoutInventingWaitingInput() {
        assertAttentionNotification(attentionProgress(WidgetTaskState.FAILED, WidgetTaskState.DONE),
            "1 task failed", "1项任务失败", active = 0, unread = 1, failed = 1)
    }

    @Test
    fun collapsedTitleShowsWaitingInputWithLocalizedPlural() {
        assertAttentionNotification(attentionProgress(WidgetTaskState.WAITING, WidgetTaskState.DONE),
            "1 task needs input", "1项任务等待输入", active = 1, unread = 1)
        assertAttentionNotification(attentionProgress(WidgetTaskState.WAITING, WidgetTaskState.WAITING),
            "2 tasks need input", "2项任务等待输入", active = 2, unread = 0)
    }

    @Test
    fun collapsedTitleUsesRecentTasksWithoutAttentionIncludingIdle() {
        assertAttentionNotification(attentionProgress(WidgetTaskState.RUNNING, WidgetTaskState.DONE),
            "Recent tasks", "最近任务", active = 1, unread = 1)
        assertAttentionNotification(attentionProgress(),
            "Recent tasks", "最近任务", active = 0, unread = 0)
    }

    private fun attentionProgress(vararg states: WidgetTaskState): WidgetProgress {
        val now = nextSnapshotTime()
        return WidgetProgress(now, states.mapIndexed { index, state ->
            WidgetTask("island-attention-$now-$index", null, "Private task $index", state, null,
                1, 1, now - 1_000, now)
        })
    }

    private fun assertAttentionNotification(
        progress: WidgetProgress, english: String, chinese: String, active: Int, unread: Int, failed: Int = 0,
    ) {
        listOf(LocalePreference.ENGLISH to english, LocalePreference.CHINESE to chinese).forEach { (locale, title) ->
            assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
                .edit().putString(LocalePreference.KEY, locale).commit())
            val resources = LocalePreference.resources(context)
            val notification = TaskProgressLiveUpdate.islandNotification(context, progress,
                "dsh-mobile-live-v2", connected = true, focusEligible = false)
            assertEquals(title, notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            val counts = resources.getString(R.string.live_update_counts, active, unread)
            val detail = if (failed > 0)
                resources.getString(R.string.widget_task_counts_failed, failed) + " · " + counts else counts
            assertEquals(detail, notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            val expanded = notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
            assertTrue(expanded.startsWith(detail))
            progress.tasks.forEach { assertTrue("expanded task detail survives", expanded.contains(it.title)) }
            assertFalse("the persistent summary has no timestamp", notification.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
            assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
            val publicRecord = requireNotNull(notification.publicVersion)
            assertEquals(resources.getString(R.string.live_update_recent_tasks),
                publicRecord.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(counts, publicRecord.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertNull("private expanded tasks are not copied to the lock screen", publicRecord.extras.getCharSequence(Notification.EXTRA_BIG_TEXT))
            assertFalse(publicRecord.extras.toString().contains("Private task"))
            assertFalse(publicRecord.extras.containsKey(XiaomiFocusNotification.PARAM_KEY))
        }
    }

    @Test
    fun islandSummaryFollowsTheAppMarkWithRunningAndKeepsAttentionRight() {
        val progress = attentionProgress(WidgetTaskState.RUNNING, WidgetTaskState.WAITING,
            WidgetTaskState.FAILED, WidgetTaskState.DONE)
        val notification = TaskProgressLiveUpdate.islandNotification(context, progress,
            "dsh-mobile-live-v2", focusEligible = true)
        val island = JSONObject(notification.extras.getString(XiaomiFocusNotification.PARAM_KEY)!!)
            .getJSONObject("param_v2").getJSONObject("param_island").getJSONObject("bigIslandArea")
        val left = island.getJSONObject("imageTextInfoLeft")
        assertEquals("▶2", "▶" + left.getJSONObject("textInfo").getString("title"))
        assertTrue("A must carry an icon, otherwise HyperOS falls back to the App icon", left.has("picInfo"))
        assertEquals(5, left.getInt("type"))
        assertEquals("?1 ✕1   ✓1", island.getJSONObject("textInfo").getString("title"))
        // The AOSP field exists only from API 36; older hosts still get the Xiaomi payload above.
        if (Build.VERSION.SDK_INT >= 36) {
            assertEquals("▶2   ?1 ✕1   ✓1", notification.extras.getCharSequence("android.shortCriticalText").toString())
        }
        assertFalse("private task titles must not widen the summary island", island.toString().contains("Private task"))
        assertNull(notification.contentView)
        assertNull(notification.bigContentView)
        assertNull(notification.headsUpContentView)
        if (Build.VERSION.SDK_INT >= 36) assertTrue(notification.hasPromotableCharacteristics())
    }

    private fun base(ongoing: Boolean = true): Notification =
        NotificationCompat.Builder(context, "dsh-mobile-live-v2")
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle("Island QA")
            .setContentText("1 running")
            .setOngoing(ongoing)
            .setSilent(true)
            .setProgress(3, 1, false)
            .setContentIntent(PendingIntent.getActivity(
                context, 7911, Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            ))
            .build()

    private fun candidate(colorized: Boolean): Notification =
        Notification.Builder.recoverBuilder(context, base())
            .setStyle(Notification.BigTextStyle().bigText("1 running"))
            .setColorized(colorized)
            .addExtras(android.os.Bundle().apply { putBoolean("android.requestPromotedOngoing", true) })
            .build()

    @Test
    fun decorationSelectsTheShapeAcceptedByThisFramework() {
        assumeTrue(Build.VERSION.SDK_INT >= 36)
        val plain = candidate(false)
        val colorized = candidate(true)
        val decorated = TaskProgressLiveUpdate.decorate(context, base(), "A1·D0", "Island QA")
        val qualifies = plain.hasPromotableCharacteristics() || colorized.hasPromotableCharacteristics()
        assertEquals(qualifies, decorated.hasPromotableCharacteristics())
        assertEquals(
            !plain.hasPromotableCharacteristics() && colorized.hasPromotableCharacteristics(),
            decorated.extras.getBoolean("android.colorized"),
        )
        assertTrue(decorated.extras.getBoolean("android.requestPromotedOngoing"))
        assertTrue(decorated.flags and Notification.FLAG_ONGOING_EVENT != 0)
        assertEquals("Island QA", decorated.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals("1 running", decorated.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        assertEquals("A1·D0", decorated.extras.getCharSequence("android.shortCriticalText").toString())
        assertEquals(3, decorated.extras.getInt(Notification.EXTRA_PROGRESS_MAX))
        assertEquals(1, decorated.extras.getInt(Notification.EXTRA_PROGRESS))
        assertEquals(Notification.BigTextStyle::class.java.name, decorated.extras.getString(Notification.EXTRA_TEMPLATE))
        assertNotNull(decorated.contentIntent)
        assertNull(decorated.contentView)
        assertNull(decorated.bigContentView)
        assertNull(decorated.headsUpContentView)

        // Retain the original failure as an API 37 AOSP fixture control. OEMs
        // may accept both shapes, which remains valid for the adaptive path.
        if (Build.VERSION.SDK_INT == 37 && Build.FINGERPRINT.startsWith("google/sdk_gphone")) {
            assertTrue(plain.hasPromotableCharacteristics())
            assertFalse(colorized.hasPromotableCharacteristics())
        }
        manager.notify(7911, decorated)
        val posted = awaitRecords { it.any { record -> record.id == 7911 } }.single { it.id == 7911 }
        Log.i("DshIslandTest", "sdk=${Build.VERSION.SDK_INT} structural=${decorated.hasPromotableCharacteristics()} " +
            "canPromote=${manager.canPostPromotedNotifications()} flags=${posted.notification.flags}")
        if (InstrumentationRegistry.getArguments().getString("captureIsland") == "true") {
            capture("island-status.png", "input keyevent KEYCODE_HOME")
            capture("island-notification.png", "cmd statusbar expand-notifications")
        }
    }

    /** Opt-in emulator evidence, saved only in the isolated debug app's external files. */
    private fun capture(name: String, command: String) {
        instrumentation.uiAutomation.executeShellCommand(command).use { descriptor ->
            android.os.ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes() }
        }
        android.os.SystemClock.sleep(750)
        val image = requireNotNull(instrumentation.uiAutomation.takeScreenshot())
        java.io.File(context.getExternalFilesDir(null), name).outputStream().use {
            assertTrue(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
        }
        image.recycle()
    }

    @Test
    @Suppress("DEPRECATION")
    fun xiaomiAttachmentSurvivesParcelingWithResolvableIconAndExistingExtras() {
        val notification = base().apply { extras.putString("qa-existing", "preserved") }
        assertTrue(XiaomiFocusNotification.attach(context, notification, "运行 1", "会话 QA"))
        val parcel = android.os.Parcel.obtain()
        try {
            notification.writeToParcel(parcel, 0)
            parcel.setDataPosition(0)
            val restored = Notification.CREATOR.createFromParcel(parcel)
            assertEquals("preserved", restored.extras.getString("qa-existing"))
            val params = JSONObject(restored.extras.getString(XiaomiFocusNotification.PARAM_KEY)!!)
                .getJSONObject("param_v2")
            assertEquals("运行 1", params.getString("ticker"))
            val pictures = restored.extras.getBundle(XiaomiFocusNotification.PICTURES_KEY)!!
            val icon = pictures.getParcelable<android.graphics.drawable.Icon>(XiaomiFocusNotification.PICTURE_KEY)!!
            assertNotNull(icon.loadDrawable(context))
        } finally {
            parcel.recycle()
        }
    }

    @Test
    fun ineligibleNotificationRemainsUnpromotableWithoutColorization() {
        assumeTrue(Build.VERSION.SDK_INT >= 36)
        val decorated = TaskProgressLiveUpdate.decorate(context, base(false), "Done", "Island QA")
        assertFalse(decorated.hasPromotableCharacteristics())
        assertFalse(decorated.extras.getBoolean("android.colorized"))
        assertFalse(decorated.flags and Notification.FLAG_ONGOING_EVENT != 0)
    }

    private fun awaitRecords(ready: (List<android.service.notification.StatusBarNotification>) -> Boolean):
        List<android.service.notification.StatusBarNotification> {
        val deadline = android.os.SystemClock.elapsedRealtime() + 5_000
        do {
            val records = manager.activeNotifications.toList()
            if (ready(records)) return records
            android.os.SystemClock.sleep(25)
        } while (android.os.SystemClock.elapsedRealtime() < deadline)
        throw AssertionError("notification manager did not reach the expected state")
    }

    @Test
    fun renderIdentityIncludesTargetsLocaleThemeOemAndSemanticGenerationButNotWhen() {
        fun marked(record: Notification = base(), content: String = "same", source: Context = context) =
            NotificationRenderIdentity.mark(source, record, content)
        val original = marked()
        manager.notify(7911, original)
        awaitRecords { records -> records.any { it.id == 7911 } }
        assertTrue(NotificationRenderIdentity.matchesActive(manager, 7911, marked(base().apply { `when` = 99L })))
        assertFalse(NotificationRenderIdentity.matchesActive(manager, 7911, marked(content = "new generation")))
        val retargeted = base().apply {
            // A distinct action keeps the same Activity while changing the tap destination.
            contentIntent = PendingIntent.getActivity(context, 7912,
                Intent(context, MainActivity::class.java).setAction("io.github.sayach.dshmobile.test.RETARGETED"),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
        assertFalse("tap destination participates even when text is identical",
            NotificationRenderIdentity.matchesActive(manager, 7911, marked(retargeted)))
        val deleted = base().apply {
            deleteIntent = PendingIntent.getBroadcast(context, 7912, Intent(context, TaskIslandDismissReceiver::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
        assertFalse("a replacement delete generation cannot be suppressed",
            NotificationRenderIdentity.matchesActive(manager, 7911, marked(deleted)))
        val oem = base()
        assertTrue(XiaomiFocusNotification.attach(context, oem, "▶1   ✓0", "Island QA"))
        assertFalse(NotificationRenderIdentity.matchesActive(manager, 7911, marked(oem)))
        assertTrue("base identity excludes only the OEM decoration",
            NotificationRenderIdentity.matchesBaseActive(manager, 7911, marked(oem)))
        assertFalse(NotificationRenderIdentity.matchesBaseActive(manager, 7911, marked(content = "new task")))
        val config = android.content.res.Configuration(context.resources.configuration)
        config.uiMode = (config.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK.inv()) or
            if (config.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES)
                android.content.res.Configuration.UI_MODE_NIGHT_NO else android.content.res.Configuration.UI_MODE_NIGHT_YES
        assertFalse(NotificationRenderIdentity.matchesActive(manager, 7911,
            marked(source = context.createConfigurationContext(config))))
        val prefs = context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
        assertTrue(prefs.edit().putString(LocalePreference.KEY, LocalePreference.CHINESE).commit())
        try {
            assertFalse(NotificationRenderIdentity.matchesActive(manager, 7911, marked()))
        } finally {
            assertTrue(prefs.edit().putString(LocalePreference.KEY, LocalePreference.ENGLISH).commit())
        }
        manager.cancel(7911)
        awaitRecords { records -> records.none { it.id == 7911 } }
        assertFalse("no persistent suppression after OS removal",
            NotificationRenderIdentity.matchesActive(manager, 7911, marked()))
    }

    @Test
    fun expiredFocusDecisionRetainsPostedRecordUntilWorkerResolvesWithoutOffOnGap() {
        val cache = XiaomiFocusNotification::class.java.getDeclaredField("permissionCache").apply { isAccessible = true }
            .get(XiaomiFocusNotification)
        val snapshot = cache.javaClass.getDeclaredField("snapshot").apply { isAccessible = true }
        val queryLock = cache.javaClass.getDeclaredField("queryLock").apply { isAccessible = true }.get(cache)
        val constructor = snapshot.type.getDeclaredConstructor(Long::class.javaPrimitiveType, Boolean::class.javaPrimitiveType)
            .apply { isAccessible = true }
        fun decision(allowed: Boolean, expired: Boolean = false) {
            snapshot.set(cache, constructor.newInstance(SystemClock.elapsedRealtime() - if (expired) 60_000L else 0L, allowed))
        }
        val previous = snapshot.get(cache)
        try {
            // These are controlled cache fixtures, independent of the device's Xiaomi provider.
            waitResolved()
            decision(true)
            onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
            awaitIsland(0, 0)
            val focused = islandRecord()
            assertTrue(focused.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY))
            synchronized(queryLock) {
                decision(true, expired = true)
                onMain { TaskProgressLiveUpdate.update(context) }
                assertTrue(pending())
                assertIslandUnchanged(focused, 400)
                // The delayed query reuses this just-completed fresh approval on acquiring its lock.
                decision(true)
            }
            waitResolved()
            assertIslandUnchanged(focused, 1_100)
            synchronized(queryLock) {
                decision(true, expired = true)
                onMain { TaskProgressLiveUpdate.update(context) }
                assertTrue(pending())
                assertTrue(store.save(snapshot("running")))
                onMain { TaskProgressLiveUpdate.update(context) }
                awaitIsland(1, 0)
                val fallback = islandRecord()
                assertTrue("real task content updates before the provider returns", fallback.postTime > focused.postTime)
                assertFalse(fallback.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY))
                onMain { TaskProgressLiveUpdate.update(context) }
                assertIslandUnchanged(fallback, 1_100)
                decision(true)
            }
            waitResolved()
            val changed = awaitRecords { records -> records.any {
                it.id == 7101 && it.tag == null && it.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY)
            } }.single { it.id == 7101 && it.tag == null }
            assertIslandUnchanged(requireNotNull(changed), 1_100)
            synchronized(queryLock) {
                decision(true, expired = true)
                onMain { TaskProgressLiveUpdate.update(context) }
                assertTrue(pending())
                assertIslandUnchanged(requireNotNull(changed), 400)
                decision(false)
            }
            waitResolved()
            val denied = awaitRecords { records -> records.any {
                it.id == 7101 && it.tag == null && it.postTime > focused.postTime &&
                    !it.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY)
            } }.single { it.id == 7101 && it.tag == null }
            assertIslandUnchanged(denied, 1_100)
            synchronized(queryLock) {
                decision(true, expired = true)
                manager.cancel(7101)
                assertNoIsland()
                onMain { TaskProgressLiveUpdate.update(context) }
                awaitIsland(1, 0)
                assertFalse("missing record restores immediately without a stale focus grant",
                    islandRecord().notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY))
                decision(false)
            }
            waitResolved()
        } finally {
            // Restore the cache even when the wait itself fails, so one test cannot
            // leak its fixture into the next.
            try {
                waitResolved()
            } finally {
                snapshot.set(cache, previous)
            }
        }
    }

    /** postTime changes for a framework enqueue even when the text on screen stays identical. */
    @Test
    fun repeatedAndTimestampOnlyRefreshesDoNotRepostButRenderedChangesDo() {
        assertTrue(store.save(snapshot("running")))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        awaitIsland(1, 0)
        // Bounded wait for the initial off-main OEM eligibility callback; a timeout
        // fails instead of leaving a cached decision to be mistaken for a repaint.
        waitResolved()
        var record = islandRecord()
        val delete = record.notification.deleteIntent
        val lock = InstrumentationRegistry.getArguments().getString("dedupLocked") == "true"
        val power = context.getSystemService(android.os.PowerManager::class.java)
        val wakeAfter = lock && power.isInteractive
        try {
            if (wakeAfter) {
                shell("input keyevent KEYCODE_SLEEP")
                val deadline = SystemClock.elapsedRealtime() + 3_000
                while (power.isInteractive && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(25)
                assertFalse("optional locked regression has the display off", power.isInteractive)
            }
            repeat(3) {
                assertTrue(store.save(snapshot("running"))) // Only generatedAt / updatedAt advance.
                onMain { TaskProgressLiveUpdate.update(context) }
                assertIslandUnchanged(record, 2_100) // Exercise repeated periodic render intervals.
            }
            assertEquals("unchanged refresh retains the actual swipe token", delete, islandRecord().notification.deleteIntent)
        } finally {
            if (wakeAfter) shell("input keyevent KEYCODE_WAKEUP")
        }

        fun change(raw: String, active: Int, completed: Int, waiting: Int = 0) {
            SystemClock.sleep(1_100) // Stay below the platform enqueue budget, including completion records.
            val before = record.postTime
            assertTrue(store.save(raw))
            onMain { TaskProgressLiveUpdate.update(context) }
            awaitIsland(active, completed, waiting)
            record = awaitRecords { records -> records.any { it.id == 7101 && it.tag == null && it.postTime > before } }
                .single { it.id == 7101 && it.tag == null }
        }
        val renamed = JSONObject(snapshot("running")).apply {
            getJSONArray("tasks").getJSONObject(0).put("title", "Renamed island QA")
        }.toString()
        change(renamed, 1, 0)
        assertTrue(record.notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString().contains("Renamed island QA"))
        change(snapshot("waiting"), 1, 0, waiting = 1)
        change(snapshot("completed"), 0, 1)
        SystemClock.sleep(1_100)
        val beforeRead = record.postTime
        assertTrue(TaskCompletionReadStore(context).markRead(requireNotNull(store.load()).tasks))
        onMain { TaskProgressLiveUpdate.update(context) }
        awaitIsland(0, 0)
        record = awaitRecords { records -> records.any { it.id == 7101 && it.tag == null && it.postTime > beforeRead } }
            .single { it.id == 7101 && it.tag == null }
        assertIslandUnchanged(record, 1_200)

        // OS removal is different from the registered deleteIntent's manual suppression.
        manager.cancel(7101)
        assertNoIsland()
        onMain { TaskProgressLiveUpdate.update(context) }
        awaitIsland(0, 0)
        assertTrue(islandRecord().postTime > record.postTime)
    }

    private fun islandRecord() = manager.activeNotifications.single { it.id == 7101 && it.tag == null }

    private fun assertIslandUnchanged(before: android.service.notification.StatusBarNotification, duration: Long) {
        val deadline = SystemClock.elapsedRealtime() + duration
        do {
            assertEquals("unchanged content must not reach NotificationManager", before.postTime, islandRecord().postTime)
            SystemClock.sleep(25)
        } while (SystemClock.elapsedRealtime() < deadline)
    }

    private fun shell(command: String) {
        instrumentation.uiAutomation.executeShellCommand(command).use { descriptor ->
            android.os.ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes() }
        }
    }

    @Test
    fun pollingDoesNotCreateAnOngoingRecordWhileTheServiceHostsOne() {
        val field = BackgroundNotificationService::class.java.getDeclaredField("hosting").apply { isAccessible = true }
        val original = field.getBoolean(null)
        try {
            field.setBoolean(null, true)
            assertTrue(TaskProgressWidgetStore(context).save(snapshot("running")))
            onMain { TaskProgressLiveUpdate.update(context) }
            assertNoIsland()
        } finally {
            field.setBoolean(null, original)
        }
    }

    private fun nextSnapshotTime(): Long {
        snapshotClock = maxOf(snapshotClock + 1, System.currentTimeMillis())
        return snapshotClock
    }

    private fun snapshot(
        state: String,
        updatedAt: Long = nextSnapshotTime(),
        startedAt: Long = taskStartedAt,
        sessionId: String = "island-qa",
        turn: Int = 42,
        step: Int = 0,
        tool: String? = null,
    ): String {
        val task = JSONObject()
            .put("sessionId", sessionId).put("title", "Island QA")
            .put("state", state).put("turn", turn).put("step", step)
            .put("startedAt", startedAt).put("updatedAt", updatedAt)
        if (tool != null) task.put("tool", tool)
        return JSONObject().put("version", 1).put("generatedAt", updatedAt)
            .put("tasks", JSONArray().put(task)).toString()
    }

    private fun pending(): Boolean {
        var value = false
        onMain { value = TaskProgressLiveUpdate::class.java.getDeclaredField("eligibilityPending")
            .apply { isAccessible = true }.getBoolean(TaskProgressLiveUpdate) }
        return value
    }

    /** Bounded wait for the off-main OEM eligibility callback; a timeout fails the test. */
    private fun waitResolved() {
        val deadline = SystemClock.elapsedRealtime() + 5_000
        while (pending() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(25)
        assertFalse("eligibility callback has finished", pending())
        instrumentation.waitForIdleSync()
    }

    private fun awaitIsland(active: Int, completed: Int, waiting: Int = 0): Notification {
        val resources = LocalePreference.resources(context)
        val counts = resources.getString(R.string.live_update_counts, active, completed)
        val detail = if (TaskProgressForegroundSync.isConnected()) counts
            else "$counts · " + resources.getString(R.string.widget_task_status_disconnected)
        val critical = "▶$active" + (if (waiting > 0) "   ?$waiting" else "") + "   ✓$completed"
        return awaitRecords { records -> records.any {
            it.tag == null && it.id == 7101 &&
                it.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == detail &&
                (Build.VERSION.SDK_INT < 36 || it.notification.extras.getCharSequence("android.shortCriticalText")?.toString() == critical)
        } }.single { it.tag == null && it.id == 7101 }.notification.also {
            assertTrue(it.flags and Notification.FLAG_ONGOING_EVENT != 0)
            assertNotNull("registered receiver is attached to the real manager record", it.deleteIntent)
        }
    }

    private fun deliverDelete(notification: Notification) {
        val delivered = CountDownLatch(1)
        requireNotNull(notification.deleteIntent).send(context, 0, null,
            PendingIntent.OnFinished { _, _, _, _, _ -> delivered.countDown() }, Handler(Looper.getMainLooper()))
        assertTrue("asynchronous deleteIntent broadcast completes", delivered.await(5, TimeUnit.SECONDS))
        instrumentation.waitForIdleSync()
    }

    private fun dismiss(notification: Notification) {
        deliverDelete(notification)
        val deadline = SystemClock.elapsedRealtime() + 5_000
        while (!TaskProgressLiveUpdate.isDismissed(context, store.load()) && SystemClock.elapsedRealtime() < deadline) {
            SystemClock.sleep(25)
        }
        assertTrue("the real delete receiver persists suppression", TaskProgressLiveUpdate.isDismissed(context, store.load()))
        manager.cancel(7101)
        assertNoIsland()
    }

    private fun assertNoIsland() {
        awaitRecords { records -> records.none { it.tag == null && it.id == 7101 } }
        instrumentation.waitForIdleSync()
        assertFalse(manager.activeNotifications.any { it.tag == null && it.id == 7101 })
    }

    @Test
    fun appSessionImmediatelyPostsResidentZeroCountsWithoutAProgressSave() {
        assertNull(store.load())
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        awaitIsland(0, 0)
        assertNull("idle launch does not fabricate a task snapshot", store.load())
        val eligibilityDeadline = SystemClock.elapsedRealtime() + 5_000
        while (XiaomiFocusNotification.cachedEligibility() == null && SystemClock.elapsedRealtime() < eligibilityDeadline)
            SystemClock.sleep(25)
        instrumentation.waitForIdleSync()
        val idle = islandRecord()
        assertTrue(store.save(JSONObject().put("version", 1).put("generatedAt", nextSnapshotTime())
            .put("tasks", JSONArray()).toString()))
        onMain { TaskProgressLiveUpdate.update(context) }
        assertIslandUnchanged(idle, 1_200)
        assertEquals("first equivalent empty snapshot retains the idle swipe generation",
            idle.notification.deleteIntent, islandRecord().notification.deleteIntent)
    }

    @Test
    fun leavingVisibleAppCancelsResidentIslandAndVisibleResumeRestoresImmediately() {
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        awaitIsland(0, 0)
        onMain { TaskProgressLiveUpdate.setAppRunning(context, false) }
        assertNoIsland()
        assertTrue(store.save(snapshot("running")))
        onMain { TaskProgressLiveUpdate.update(context) }
        assertNoIsland()
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        awaitIsland(1, 0)
    }

    @Test
    fun firstEmptySnapshotDoesNotUndoAnIdleSwipe() {
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        dismiss(awaitIsland(0, 0))
        val empty = JSONObject().put("version", 1).put("generatedAt", nextSnapshotTime()).put("tasks", JSONArray()).toString()
        assertTrue(store.save(empty))
        onMain { TaskProgressLiveUpdate.update(context) }
        assertNoIsland()
        assertTrue("the first empty snapshot has the same idle content", TaskProgressLiveUpdate.isDismissed(context, store.load()))
    }

    @Test
    fun actualSwipeSuppressesIdenticalSavesAndResumeUntilContentChanges() {
        assertTrue(store.save(snapshot("running")))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        val original = awaitIsland(1, 0)
        dismiss(original)

        repeat(3) {
            // Only transport clocks advance: this is the same root attempt and content.
            assertTrue(store.save(snapshot("running")))
            onMain {
                TaskProgressLiveUpdate.update(context)
                TaskProgressLiveUpdate.setAppRunning(context, false)
                TaskProgressLiveUpdate.setAppRunning(context, true)
                TaskProgressForegroundSync.refresh(context)
            }
            assertNoIsland()
            assertTrue(TaskProgressLiveUpdate.isDismissed(context, store.load()))
        }

        assertTrue(store.save(snapshot("waiting")))
        onMain { TaskProgressLiveUpdate.update(context) }
        awaitIsland(1, 0, waiting = 1)
        assertFalse(TaskProgressLiveUpdate.isDismissed(context, store.load()))
        deliverDelete(original)
        onMain { TaskProgressLiveUpdate.update(context) }
        assertFalse("a stale delete cannot suppress the newer waiting record", TaskProgressLiveUpdate.isDismissed(context, store.load()))
        awaitIsland(1, 0, waiting = 1)
    }

    @Test
    fun stepAndToolProgressDoNotRepostIslandOrRotateItsDeleteToken() {
        assertTrue(store.save(snapshot("running", step = 1, tool = "read")))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        awaitIsland(1, 0)
        waitResolved()
        val before = islandRecord()
        val beforeToken = before.notification.deleteIntent

        assertTrue(store.save(snapshot("running", step = 2, tool = "edit")))
        onMain { TaskProgressLiveUpdate.update(context) }
        assertIslandUnchanged(before, 1_200)
        assertEquals("same-turn step/tool progress keeps the delete token",
            beforeToken, islandRecord().notification.deleteIntent)

        assertTrue(store.save(snapshot("waiting", step = 3, tool = "ask_user_question")))
        onMain { TaskProgressLiveUpdate.update(context) }
        val waitingTitle = LocalePreference.resources(context).getQuantityString(R.plurals.live_update_waiting_title, 1, 1)
        awaitRecords { records -> records.any { it.id == 7101 && it.tag == null &&
            it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == waitingTitle } }
        awaitIsland(1, 0, waiting = 1)
        assertTrue("a visible waiting-state change still republishes the record",
            islandRecord().postTime > before.postTime)
    }

    @Test
    fun legacyDismissedFingerprintSurvivesUpgradeAndStepProgress() {
        assertTrue(store.save(snapshot("running", step = 1, tool = "read")))
        val progress = requireNotNull(store.load())
        val legacy = TaskIslandPolicy.legacyFingerprint(progress, BackgroundNotificationService.activeDevice(context)?.key)
        val prefs = context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
        assertTrue(prefs.edit().putString("dismissed_content", legacy)
            .putString("observed_content", legacy).commit())

        assertTrue("the previous release's swipe dismissal is recognised", TaskProgressLiveUpdate.isDismissed(context, progress))
        assertTrue(store.save(snapshot("running", step = 2, tool = "edit")))
        val next = requireNotNull(store.load())
        assertTrue("migrated dismissal survives later step/tool progress", TaskProgressLiveUpdate.isDismissed(context, next))
        assertEquals(TaskProgressLiveUpdate.contentFingerprint(context, next), prefs.getString("dismissed_content", null))
        assertEquals(TaskProgressLiveUpdate.contentFingerprint(context, next), prefs.getString("observed_content", null))

        assertTrue(store.save(snapshot("waiting", step = 3, tool = "ask_user_question")))
        assertFalse("a real state change still expires the migrated dismissal",
            TaskProgressLiveUpdate.isDismissed(context, store.load()))
    }

    @Test
    fun swipedAReappearsAfterBThenA() {
        assertTrue(store.save(snapshot("running")))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        dismiss(awaitIsland(1, 0))
        assertTrue(store.save(snapshot("waiting")))
        onMain { TaskProgressLiveUpdate.update(context) }
        awaitIsland(1, 0, waiting = 1)
        assertTrue(store.save(snapshot("running")))
        onMain { TaskProgressLiveUpdate.update(context) }
        awaitIsland(1, 0)
        assertFalse("B expires the swipe even when content returns to A", TaskProgressLiveUpdate.isDismissed(context, store.load()))
    }

    @Test
    fun coalescedBThenADuringOneMainTurnExpiresTheSwipeBeforeAnyRender() {
        assertTrue(store.save(snapshot("running")))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        val oldA = awaitIsland(1, 0)
        dismiss(oldA)
        onMain {
            assertTrue(store.save(snapshot("waiting")))
            assertTrue(store.save(snapshot("running")))
            TaskProgressLiveUpdate.update(context)
        }
        awaitIsland(1, 0)
        assertFalse("accepted B expires A suppression before the coalesced A render", TaskProgressLiveUpdate.isDismissed(context, store.load()))
        deliverDelete(oldA)
        onMain { TaskProgressLiveUpdate.update(context) }
        assertFalse("the old A token cannot suppress the new A generation", TaskProgressLiveUpdate.isDismissed(context, store.load()))
        awaitIsland(1, 0)
    }

    @Test
    fun switchingOffCancelsAndSwitchingOnImmediatelyRestoresTheCurrentCounts() {
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        dismiss(awaitIsland(0, 0))
        onMain { TaskProgressLiveUpdate.setEnabled(context, false) }
        assertNoIsland()
        assertFalse(TaskProgressLiveUpdate.isEnabled(context))
        onMain { TaskProgressLiveUpdate.setEnabled(context, true) }
        awaitIsland(0, 0)
        onMain { TaskProgressLiveUpdate.setEnabled(context, false) }
        assertNoIsland()
        onMain { TaskProgressLiveUpdate.setEnabled(context, true) }
        awaitIsland(0, 0)
    }

    @Test
    fun completionReplacesThePerTurnRecordAndDoesNotResurrectAfterDismissal() {
        val tag = BackgroundTaskNotification.tag("island-qa", 42)
        try {
            manager.notify(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID, base(false))
            assertTrue(TaskProgressWidgetStore(context).save(snapshot("completed")))
            TaskProgressLiveUpdate.update(context)
            val records = awaitRecords { records ->
                records.count { it.tag == tag } == 1 && records.single { it.tag == tag }.notification
                    .extras.getCharSequence(Notification.EXTRA_TITLE).toString() != "Island QA"
            }.filter { it.tag == tag }
            assertEquals(1, records.size)
            assertEquals(NativeBridgePolicy.TASK_NOTIFICATION_ID, records.single().id)
            assertEquals("Island QA", records.single().notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
            awaitRecords { records -> records.none { it.tag == tag } }
            onMain { TaskProgressLiveUpdate.update(context) }
            assertFalse(manager.activeNotifications.any { it.tag == tag })

            // This is a genuinely newer retry of the same turn, not a delayed copy.
            val retryStartedAt = nextSnapshotTime()
            assertTrue(store.save(snapshot("running", retryStartedAt, retryStartedAt)))
            onMain { TaskProgressLiveUpdate.update(context) }
            // A new running attempt no longer withdraws the unread completion record.
            assertEquals(tag, context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).getString("completion", null))
            assertTrue(store.save(snapshot("completed", startedAt = retryStartedAt)))
            TaskProgressLiveUpdate.update(context)
            assertEquals(1, awaitRecords { records -> records.count { it.tag == tag } == 1 }.count { it.tag == tag })
        } finally {
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
    }

    @Test
    fun aNewRunningTaskKeepsAnUnreadCompletionRecord() {
        val tag = BackgroundTaskNotification.tag("island-qa", 42)
        try {
            assertTrue(store.save(snapshot("completed")))
            onMain { TaskProgressLiveUpdate.update(context) }
            awaitRecords { records -> records.any { it.tag == tag } }
            val retryStartedAt = nextSnapshotTime()
            assertTrue(store.save(snapshot("running", retryStartedAt, retryStartedAt)))
            onMain { TaskProgressLiveUpdate.update(context) }
            assertTrue("a running retry must not withdraw the unread record",
                manager.activeNotifications.any { it.tag == tag && it.id == NativeBridgePolicy.TASK_NOTIFICATION_ID })
        } finally {
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
    }

    @Test
    fun aNewerTerminalAttemptPublishesWithoutAnObservedRunningSnapshot() {
        val tag = BackgroundTaskNotification.tag("island-qa", 42)
        try {
            store.clear()
            onMain { TaskProgressLiveUpdate.cancelAll(context) }
            assertTrue(store.save(snapshot("completed")))
            onMain { TaskProgressLiveUpdate.update(context) }
            awaitRecords { records -> records.any { it.tag == tag } }
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
            awaitRecords { records -> records.none { it.tag == tag } }

            // A stream gap hides the retry's running state; only its newer terminal arrives.
            val retryStartedAt = nextSnapshotTime()
            assertTrue(store.save(snapshot("completed", updatedAt = nextSnapshotTime(), startedAt = retryStartedAt)))
            onMain { TaskProgressLiveUpdate.update(context) }
            assertTrue("a newer terminal attempt must be published",
                awaitRecords { records -> records.any { it.tag == tag } }.any { it.tag == tag })

            // The same attempt repeated after dismissal stays suppressed.
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
            awaitRecords { records -> records.none { it.tag == tag } }
            assertTrue(store.save(snapshot("completed", updatedAt = nextSnapshotTime(), startedAt = retryStartedAt)))
            onMain { TaskProgressLiveUpdate.update(context) }
            assertFalse("the same attempt must not be reposted",
                manager.activeNotifications.any { it.tag == tag })
        } finally {
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
    }

    @Test
    fun legacyCompletionStateDoesNotSuppressARetry() {
        // Values written by an older version: only the outcome, or nothing at all.
        for (legacy in listOf("DONE", null)) {
            // A private Session keeps this record out of every other test's tag.
            val session = "legacy-qa-" + (legacy ?: "missing")
            val tag = BackgroundTaskNotification.tag(session, 43)
            try {
                store.clear()
                onMain { TaskProgressLiveUpdate.cancelAll(context) }
                assertTrue(store.save(snapshot("completed", sessionId = session, turn = 43)))
                onMain { TaskProgressLiveUpdate.update(context) }
                awaitRecords { records -> records.any { it.tag == tag } }
                // An older version wrote only this state; the attempt marker did not exist.
                context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).edit()
                    .putString("completion_state", legacy).remove("completion_attempt").commit()
                manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
                awaitRecords { records -> records.none { it.tag == tag } }

                val retryStartedAt = nextSnapshotTime()
                assertTrue(store.save(snapshot("running", retryStartedAt, retryStartedAt, session, 43)))
                onMain { TaskProgressLiveUpdate.update(context) }
                // The retry ends with the same outcome the legacy record described.
                assertTrue(store.save(snapshot("completed", startedAt = retryStartedAt, sessionId = session, turn = 43)))
                onMain { TaskProgressLiveUpdate.update(context) }
                assertTrue("legacy state $legacy must not suppress the retry",
                    awaitRecords { records -> records.any { it.tag == tag } }.any { it.tag == tag })
            } finally {
                manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
                context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).edit()
                    .remove("completion").remove("completion_state").remove("completion_attempt").commit()
            }
        }
    }
}
