package io.github.sayach.dshmobile

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import android.util.Log
import java.net.HttpURLConnection
import java.util.concurrent.TimeUnit

/**
 * WorkManager-backed progress refresh: no resident service and no external push.
 *
 * The widget is passive, so this is the only thing that keeps it current when
 * the App is closed. Android's floor for periodic work is 15 minutes; a tap on
 * the widget's refresh action enqueues an immediate one-shot instead.
 */
internal object TaskProgressPolling {
    private const val PERIODIC_WORK = "dsh-mobile-task-progress-periodic"
    private const val ONE_SHOT_WORK = "dsh-mobile-task-progress-now"

    private val NETWORK_CONSTRAINT: Constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()

    /** Idempotent: called from Application.onCreate and from the widget's first placement. */
    fun schedule(context: Context) {
        val request = PeriodicWorkRequestBuilder<TaskProgressWorker>(15, TimeUnit.MINUTES)
            .setConstraints(NETWORK_CONSTRAINT)
            .build()
        WorkManager.getInstance(context)
            .enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.KEEP, request)
    }

    /** User tapped refresh: replace any queued one-shot with a fresh attempt. */
    fun refreshNow(context: Context) {
        if (TaskProgressForegroundSync.requestSnapshotRefresh()) return
        val request = OneTimeWorkRequestBuilder<TaskProgressWorker>()
            .setConstraints(NETWORK_CONSTRAINT)
            .build()
        WorkManager.getInstance(context)
            .enqueueUniqueWork(ONE_SHOT_WORK, ExistingWorkPolicy.REPLACE, request)
    }
}

/**
 * One bounded read of the Host task snapshot.
 *
 * It reuses the App's native pairing credential, the same renewal endpoint and
 * the same pinned TLS as the background stream, so polling adds no new trust
 * surface. Failures are classified: a revoked or expired device stops quietly
 * (the user must re-pair), everything else retries with WorkManager's backoff.
 */
internal class TaskProgressWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = refresh(applicationContext)

    companion object {
        /** Also used by the running-session 60s fallback; never 60s periodic WorkManager work. */
        fun refresh(context: Context, allowSave: () -> Boolean = { true }): Result {
            if (!allowSave()) return Result.success()
            val device = BackgroundNotificationService.activeDevice(context)
            if (device == null) {
                Log.i(LOG_TAG, "poll: no paired device")
                return Result.success()
            }
            if (device.iroh != null) {
                Log.i(LOG_TAG, "poll: iroh transport is unsupported")
                return Result.success()
            }
            val store = TaskProgressWidgetStore(context)
            // Capture before the network read: a teardown during it must reject this answer.
            val source = store.capture(device)
            return try {
                var session = taskProgressSessionReuse.session(device)
                if (!allowSave()) return Result.success()
                var fetched = fetch(device, session)
                if (fetched.rejectedSession) {
                    // The cached short Session expired or was evicted server-side. Rotate it
                    // once; a valid cached Session is reused by all following 15s polls.
                    taskProgressSessionReuse.invalidate(session)
                    if (!allowSave()) return Result.success()
                    session = taskProgressSessionReuse.session(device)
                    if (!allowSave()) return Result.success()
                    fetched = fetch(device, session)
                    if (fetched.rejectedSession) taskProgressSessionReuse.invalidate(session)
                }
                val payload = fetched.payload
                if (payload == null) {
                    Log.i(LOG_TAG, "poll: snapshot unavailable")
                    return Result.retry()
                }
                if (!allowSave()) return Result.success()
                val saved = store.save(payload, source = source, replay = true)
                if (saved) {
                    TaskProgressWidgetUpdater.refreshAll(context)
                    TaskProgressLiveUpdate.update(context)
                }
                Log.i(LOG_TAG, "poll: saved=$saved")
                Result.success()
            } catch (failure: NativeAuthFailure) {
                Log.i(LOG_TAG, "poll: auth failure ${failure.kind}")
                when (failure.kind) {
                    NativeAuthFailureKind.DEVICE_REVOKED,
                    NativeAuthFailureKind.DEVICE_EXPIRED,
                    NativeAuthFailureKind.PAIRING_EXPIRED,
                        -> {
                            taskProgressSessionReuse.clear(device)
                            clearRevokedCopy(context, device, source, failure.kind)
                            Result.success()
                        }
                    else -> Result.retry()
                }
            } catch (error: Exception) {
                Log.i(LOG_TAG, "poll: failed ${error.javaClass.simpleName}")
                Result.retry()
            }
        }

        /**
         * A revoked or expired pairing can no longer own the cached task copy.
         *
         * Clear it only when this request still owns the copy: a newer pairing must keep
         * its own snapshot and notifications. Marking the exact row terminal also makes
         * later reads and writes reject it.
         */
        private fun clearRevokedCopy(
            context: Context,
            device: PairedDeviceRecord,
            source: TaskProgressWidgetStore.Source,
            kind: NativeAuthFailureKind,
        ) {
            val store = TaskProgressWidgetStore(context)
            if (!store.isCurrent(source)) return
            if (!DeviceBindingPolicy.authorizes(device, BackgroundNotificationService.activeDevice(context))) return
            val terminal = if (kind == NativeAuthFailureKind.DEVICE_REVOKED) {
                PairedDeviceStatus.REVOKED
            } else {
                PairedDeviceStatus.EXPIRED
            }
            runCatching {
                PairedDeviceStore(context.applicationContext).update(device.key) { row ->
                    if (row.sameCredential(device)) row.copy(status = terminal) else row
                }
            }
            store.clear()
            TaskProgressWidgetUpdater.refreshAll(context)
            TaskProgressLiveUpdate.update(context)
        }

        private data class FetchResult(val payload: String?, val rejectedSession: Boolean = false)

        private fun fetch(device: PairedDeviceRecord, session: NativeSession): FetchResult {
            val connection = LocalTransport.open(device.origin, TASKS_PATH)
            device.caCertificate?.let { connection.sslSocketFactory = PinnedTls.socketFactory(it) }
            connection.requestMethod = "GET"
            connection.connectTimeout = 15_000
            connection.readTimeout = 20_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Cache-Control", "no-cache")
            connection.setRequestProperty("Origin", device.origin.serialized)
            connection.setRequestProperty(
                "Cookie",
                "dsh_ma_session=${session.sessionToken}; __Host-dsh_ma_session=${session.sessionToken}",
            )
            return try {
                val status = connection.responseCode
                if (status == HttpURLConnection.HTTP_UNAUTHORIZED) return FetchResult(null, rejectedSession = true)
                if (status != HttpURLConnection.HTTP_OK) return FetchResult(null)
                val payload = connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    readBounded(reader)
                }
                FetchResult(payload)
            } finally {
                connection.disconnect()
            }
        }

        /** Read at most the allowed payload plus one character, so an oversized body is never buffered whole. */
        private fun readBounded(reader: java.io.Reader): String? {
            val limit = TaskProgressWidgetModel.MAX_PAYLOAD_CHARS
            val buffer = CharArray(limit + 1)
            var total = 0
            while (total < buffer.size) {
                val read = reader.read(buffer, total, buffer.size - total)
                if (read < 0) break
                total += read
            }
            // Exactly the limit is a valid snapshot; one extra character proves it is too large.
            return if (total > limit) null else String(buffer, 0, total)
        }

        private const val TASKS_PATH = "/mobile-access/tasks"
        private const val LOG_TAG = "DshMobilePoll"
    }
}
