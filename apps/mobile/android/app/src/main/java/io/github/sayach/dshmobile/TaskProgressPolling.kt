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
    override fun doWork(): Result {
        val context = applicationContext
        // Temporary differential probe (debug only): compare AOSP with HyperOS.
        if (BuildConfig.DEBUG) TaskProgressLiveUpdate.probe(context)
        val device = BackgroundNotificationService.activeDevice(context)
        if (device == null) {
            Log.i(LOG_TAG, "poll: no paired device")
            return Result.success()
        }
        if (device.iroh != null) {
            Log.i(LOG_TAG, "poll: iroh transport is unsupported")
            return Result.success()
        }
        return try {
            val session = NativeAuthClient.renew(device.origin, device.deviceToken, device.caCertificate, device.instanceId)
            val payload = fetch(device, session)
            if (payload == null) {
                Log.i(LOG_TAG, "poll: snapshot unavailable")
                return Result.retry()
            }
            val saved = TaskProgressWidgetStore(context).save(payload)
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
                    -> Result.success()
                else -> Result.retry()
            }
        } catch (error: Exception) {
            Log.i(LOG_TAG, "poll: failed ${error.javaClass.simpleName}")
            Result.retry()
        }
    }

    private fun fetch(device: PairedDeviceRecord, session: NativeSession): String? {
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
            if (connection.responseCode != HttpURLConnection.HTTP_OK) return null
            connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                reader.readText().takeIf { it.length <= TaskProgressWidgetModel.MAX_PAYLOAD_CHARS }
            }
        } finally {
            connection.disconnect()
        }
    }

    private companion object {
        const val TASKS_PATH = "/mobile-access/tasks"
        const val LOG_TAG = "DshMobilePoll"
    }
}
