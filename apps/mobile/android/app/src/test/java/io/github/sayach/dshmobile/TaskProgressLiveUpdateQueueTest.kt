package io.github.sayach.dshmobile

import java.io.File
import java.util.ArrayDeque
import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskProgressLiveUpdateQueueTest {
    private val worker = ArrayDeque<Runnable>()
    private val main = ArrayDeque<Runnable>()
    private val queue = TaskProgressLiveUpdateQueue(Executor { worker.add(it) }, Executor { main.add(it) })
    private val prepared = mutableListOf<String>()
    private val published = mutableListOf<String>()

    private fun update(device: String) {
        queue.submit {
            prepared.add(device)
            Runnable { published.add(device) }
        }
    }

    @Test
    fun deviceSwitchWhileWorkerIsBlockedPublishesOnlyTheLatestPreparationOnMain() {
        update("A")
        update("B")
        update("C")
        assertTrue(prepared.isEmpty())
        assertEquals(1, worker.size)
        worker.remove().run()
        assertEquals(listOf("A"), prepared)
        assertTrue(published.isEmpty())
        main.remove().run()
        assertTrue(published.isEmpty())
        worker.remove().run()
        assertEquals(listOf("A", "C"), prepared)
        assertTrue(published.isEmpty())
        main.remove().run()
        assertEquals(listOf("C"), published)
    }

    @Test
    fun nextRunningTurnCannotSupersedeAReadyCompletion() {
        val terminalQueue = TaskProgressLiveUpdateQueue(
            Executor { worker.add(it) }, Executor { main.add(it) }, retainAll = true,
        )
        terminalQueue.submit { Runnable { published.add("A completed") } }
        worker.remove().run()
        terminalQueue.submit { Runnable { published.add("B running") } }
        main.remove().run()
        worker.remove().run()
        main.remove().run()
        assertEquals(listOf("A completed", "B running"), published)
    }

    @Test
    fun losslessQueueRetainsWaitingTransitionsAndCancellationFencesAllOfThem() {
        val terminalQueue = TaskProgressLiveUpdateQueue(
            Executor { worker.add(it) }, Executor { main.add(it) }, retainAll = true,
        )
        for (name in listOf("A", "B", "C")) terminalQueue.submit { Runnable { published.add(name) } }
        repeat(3) { worker.remove().run(); main.remove().run() }
        assertEquals(listOf("A", "B", "C"), published)
        terminalQueue.submit { Runnable { published.add("ready") } }
        worker.remove().run()
        terminalQueue.submit { Runnable { published.add("waiting") } }
        terminalQueue.cancel()
        main.remove().run()
        assertTrue(worker.isEmpty())
        assertEquals(listOf("A", "B", "C"), published)
    }

    @Test
    fun lateCompletionReplayAfterTheNextTerminalStillRunsExactlyOnce() {
        val terminalQueue = TaskProgressLiveUpdateQueue(
            Executor { worker.add(it) }, Executor { main.add(it) }, retainAll = true,
        )
        val observed = mutableSetOf<String>()
        var latest = 0
        fun terminal(name: String, time: Int, retry: Boolean = false): Unit = terminalQueue.submit {
            Runnable {
                if (retry) {
                    terminal(name, time)
                } else if (observed.add(name)) {
                    published.add(name)
                    latest = maxOf(latest, time)
                }
            }
        }
        terminal("A", 1, retry = true)
        worker.remove().run()
        terminal("B", 2)
        main.remove().run()
        repeat(2) { worker.remove().run(); main.remove().run() }
        assertEquals(listOf("B", "A"), published)
        assertEquals(2, latest)
        terminal("A", 1)
        terminal("B", 2)
        repeat(2) { worker.remove().run(); main.remove().run() }
        assertEquals(listOf("B", "A"), published)
    }

    @Test
    fun reconnectSnapshotAndDelayedAnnouncementsDeliverOneRecordAndFailedPostRetries() {
        val terminalQueue = TaskProgressLiveUpdateQueue(
            Executor { worker.add(it) }, Executor { main.add(it) }, retainAll = true,
        )
        val running = WidgetTask("s", null, "Private title", WidgetTaskState.RUNNING, null, 1, 1, 100L, 102L)
        val done = running.copy(state = WidgetTaskState.DONE, updatedAt = 105L)
        val previous = WidgetProgress(102L, listOf(running))
        var state: String? = null
        var attempt = -1L
        var posts = 0
        fun snapshot(fail: Boolean = false) = terminalQueue.submit {
            Runnable {
                if (!BackgroundTaskNotification.isHistoricalReplay(done, previous) &&
                    !(state != null && BackgroundTaskNotification.alreadyDelivered(done, state, attempt, -1L)) && !fail
                ) {
                    posts++
                    state = BackgroundTaskNotification.completionToken(done)
                    attempt = done.startedAt
                }
            }
        }
        fun announcement() = terminalQueue.submit {
            Runnable {
                val decision = BackgroundTaskNotification.decideBackgroundCompletionRecord(
                    "lan:a", done, state != null, state, attempt, 105L, -1L,
                )
                if (decision is BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write) {
                    posts++
                    state = decision.token
                    attempt = decision.attempt
                }
            }
        }
        snapshot(fail = true)
        repeat(1) { worker.remove().run(); main.remove().run() }
        assertEquals(0, posts)
        assertEquals(null, state)
        assertEquals(-1L, attempt)
        // Reconnect has only a progress snapshot; no task-notify replay is needed.
        snapshot()
        repeat(1) { worker.remove().run(); main.remove().run() }
        assertEquals(1, posts)
        assertEquals("DONE:100", state)
        assertEquals(100L, attempt)
        announcement()
        snapshot()
        announcement()
        repeat(3) { worker.remove().run(); main.remove().run() }
        assertEquals(1, posts)
    }

    @Test
    fun acceptedTerminalDeliveryDoesNotDependOnRenderOrLatestSnapshotPublication() {
        val live = File("src/main/java/io/github/sayach/dshmobile/TaskProgressLiveUpdate.kt").readText()
        val store = File("src/main/java/io/github/sayach/dshmobile/TaskProgressWidgetStore.kt").readText()
        val terminal = live.substringAfter("internal fun prepareCompletions(").substringBefore("/** Drop only")
        assertTrue(live.contains("retainAll = true"))
        assertTrue(store.contains("TaskProgressLiveUpdate.onAcceptedProgress(app, TaskProgressWidgetModel.parse(merged), acceptedSource)"))
        assertTrue(store.contains("TaskProgressLiveUpdate.onAcceptedProgress(app, TaskProgressWidgetModel.parse(updated), acceptedSource)"))
        assertFalse(terminal.contains("active == 0"))
        assertFalse(terminal.contains("islandGeneration"))
        assertTrue(terminal.contains("DeviceBindingPolicy.authorizes(source.device, selected)"))
        assertTrue(terminal.contains("receipts.isRead(task"))
        assertTrue(terminal.contains("store.isGenerationCurrent(source)"))
        val post = live.substringAfter("private fun postCompletion(").substringBefore("private fun completionToken(")
        assertTrue(post.contains("completion_state:$" + "key"))
        assertTrue(post.contains("completion_attempt:$" + "key"))
        assertTrue(post.contains("recent.updatedAt >= latestUpdatedAt"))
        assertFalse("late A must not withdraw B", post.contains("manager.cancel(previousKey"))
        assertTrue(post.contains("TaskNotificationPublisher.ensureChannel(context, manager)"))
        assertTrue(post.indexOf("TaskNotificationPublisher.ensureChannel(context, manager)") < post.indexOf("if (!TaskNotificationPublisher.canPost(context)) return"))
        assertTrue(live.contains("internal fun deliverBackgroundCompletion("))
        val recordBackground = live.substringAfter("internal fun deliverBackgroundCompletion(").substringBefore("private fun postCompletion(")
        assertTrue(recordBackground.contains("if (deviceKey.isEmpty()) return"))
        assertTrue(recordBackground.contains("val epoch = completionGeneration"))
        assertTrue(recordBackground.contains("if (epoch != completionGeneration || !store.isGenerationCurrent(source)) return@Runnable"))
        assertTrue(recordBackground.contains("mainHandler.post(work)"))
        assertTrue(recordBackground.contains("loadSnapshot()"))
        assertTrue(recordBackground.contains("BackgroundTaskNotification.decideBackgroundCompletionRecord("))
        assertTrue(recordBackground.contains("legacy_completion"))
        assertTrue(recordBackground.contains("KEY_COMPLETION_STATE"))
        assertTrue(recordBackground.contains("if (!post()) return@Runnable"))
        assertTrue(recordBackground.indexOf("if (!post()) return@Runnable") < recordBackground.indexOf("prefs.edit().apply"))
        assertTrue(terminal.contains("store.isHistorical(task,"))
        assertTrue(store.contains("fun clear(forgetHistory: Boolean = true)"))
        assertTrue(store.contains("if (forgetHistory) remove(KEY_HISTORY)"))
        assertFalse("recordBackgroundCompletion must not touch publishedCompletions", recordBackground.contains("publishedCompletions"))
        val service = File("src/main/java/io/github/sayach/dshmobile/BackgroundNotificationService.kt").readText()
        assertTrue(service.contains("mainHandler.post { foregroundQueue.cancel() }"))
        assertTrue(service.contains("TaskProgressWidgetStore(context).clear(forgetHistory = forgetCompletion)"))
        assertTrue(store.contains("TaskProgressLiveUpdate.recordRetryAttempt(app, TaskProgressWidgetModel.parse(merged), selected?.key)"))
        val publish = terminal.substringAfter("// Revalidate on a worker")
        for (forbidden in listOf("activeDevice(", "store.load(", "store.isCurrent(", "TaskCompletionReadStore("))
            assertFalse(forbidden, publish.contains(forbidden))
    }

    @Test
    fun teardownDropsBothAReadyResultAndWaitingWorkButAllowsNewUpdates() {
        update("before")
        worker.remove().run()
        update("pending")
        queue.cancel()
        main.remove().run()
        assertTrue(worker.isEmpty())
        assertTrue(published.isEmpty())
        update("after")
        worker.remove().run()
        main.remove().run()
        assertEquals(listOf("after"), published)
    }

    @Test
    fun prepareFailureResetsBusyAndAllowsSubsequentUpdates() {
        val errors = mutableListOf<Throwable>()
        val failingQueue = TaskProgressLiveUpdateQueue(
            Executor { worker.add(it) },
            Executor { main.add(it) },
            onError = { errors.add(it) },
        )
        val boom = RuntimeException("boom")
        failingQueue.submit { throw boom }
        worker.remove().run()
        assertEquals(listOf(boom), errors)
        main.remove().run()
        failingQueue.submit { Runnable { published.add("recovered") } }
        worker.remove().run()
        main.remove().run()
        assertEquals(listOf("recovered"), published)
    }

    @Test
    fun rejectedWorkerResetsBusyWithoutStallingQueue() {
        val errors = mutableListOf<Throwable>()
        var failNext = true
        val failingQueue = TaskProgressLiveUpdateQueue(
            Executor { task ->
                if (failNext) {
                    failNext = false
                    throw IllegalStateException("executor stopped")
                }
                worker.add(task)
            },
            Executor { main.add(it) },
            onError = { errors.add(it) },
        )
        failingQueue.submit { Runnable { published.add("dropped") } }
        assertEquals(1, errors.size)
        failingQueue.submit { Runnable { published.add("after-reject") } }
        worker.remove().run()
        main.remove().run()
        assertEquals(listOf("after-reject"), published)
    }

    @Test
    fun updateUsesPreparedSummaryAndFingerprintsWithoutLoadingDevicesDuringPublication() {
        val source = File("src/main/java/io/github/sayach/dshmobile/TaskProgressLiveUpdate.kt").readText()
        val update = source.substringAfter("fun update(context: Context)").substringBefore("val generation = islandGeneration")
        val islandUpdate = source.substringAfter("val generation = islandGeneration").substringBefore("internal data class RenderedIsland")
        val prepare = source.substringAfter("private fun prepareUpdate(").substringBefore("return Runnable {")
        val publish = source.substringAfter("private fun prepareUpdate(").substringAfter("return Runnable {")
            .substringBefore("/** Accepted terminal transitions")
        assertTrue(update.contains("completionQueue.submit"))
        assertTrue(islandUpdate.contains("renderQueue.submit"))
        assertTrue(prepare.contains(".loadSnapshot()"))
        assertTrue(prepare.contains(".summary(progress, key.orEmpty())"))
        assertTrue(publish.contains("inputs != renderInputs(app)"))
        assertTrue(publish.contains("generation != islandGeneration"))
        assertTrue(publish.contains("summary, recent, tokenFingerprint"))
        for (mainBody in listOf(islandUpdate, publish)) {
            assertFalse(mainBody.contains("activeDevice("))
            assertFalse(mainBody.contains("loadSnapshot("))
            assertFalse(mainBody.contains("TaskCompletionReadStore("))
        }
    }
}
