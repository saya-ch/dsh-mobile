package io.github.sayach.dshmobile

import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/** A session was rejected with HTTP 401, as opposed to a network or server failure. */
internal class NativeSessionRejectedException : IOException("native session rejected")

/** Long-lived SSE connections need more headroom than a one-shot poll. */
internal const val TASK_PROGRESS_STREAM_SESSION_MARGIN_MS = 60_000L

/**
 * In-process reuse of a short native Session for task-progress polling.
 *
 * Renewing every 15 seconds creates a new server Session each time and can
 * eventually evict another client's Session from the bounded gateway pool.
 * Keep only the latest credential-bound Session in memory, renew it shortly
 * before expiry, and let a caller invalidate it after a 401 so the next read
 * gets a fresh Session. The token is never persisted.
 */
internal class NativeSessionReuse(
    private val now: () -> Long = System::currentTimeMillis,
    private val renew: (PairedDeviceRecord) -> NativeSession = { device ->
        NativeAuthClient.renew(
            device.origin,
            device.deviceToken,
            device.caCertificate,
            device.instanceId,
        )
    },
) {
    private val entries = ConcurrentHashMap<String, Pair<PairedDeviceRecord, NativeSession>>()
    private val deviceLocks = ConcurrentHashMap<String, Any>()

    fun session(device: PairedDeviceRecord, minRemainingMs: Long = MIN_REMAINING_MS): NativeSession {
        // A slow renewal for one computer must not hold up a different paired computer.
        synchronized(deviceLocks.computeIfAbsent(device.key) { Any() }) {
            val existing = entries[device.key]
            if (existing != null && existing.first.sameCredential(device) &&
                existing.second.sessionExpiresAt - now() > minRemainingMs) {
                return existing.second
            }
            val renewed = renew(device)
            entries[device.key] = device to renewed
            return renewed
        }
    }

    /** Clear only the exact Session that a request found rejected, never a newer replacement. */
    fun invalidate(session: NativeSession) {
        for ((key, entry) in entries) if (entry.second === session) entries.remove(key, entry)
    }

    fun clear() {
        entries.clear()
    }

    private companion object {
        const val MIN_REMAINING_MS = 5_000L
    }
}

internal val taskProgressSessionReuse = NativeSessionReuse()
