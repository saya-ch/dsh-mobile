package io.github.sayach.dshmobile

import java.io.IOException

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
    private data class CredentialKey(
        val deviceKey: String,
        val origin: String,
        val instanceId: String,
        val deviceId: String,
        val deviceToken: String,
        val certificate: List<Byte>?,
    )

    private fun keyOf(device: PairedDeviceRecord) = CredentialKey(
        deviceKey = device.key,
        origin = device.origin.serialized,
        instanceId = device.instanceId,
        deviceId = device.deviceId,
        deviceToken = device.deviceToken,
        certificate = device.caCertificate?.toList(),
    )

    private val stateLock = Any()
    private var generation = 0L
    private val entries = HashMap<CredentialKey, NativeSession>()
    private val deviceLocks = HashMap<CredentialKey, Any>()

    fun session(device: PairedDeviceRecord, minRemainingMs: Long = MIN_REMAINING_MS): NativeSession {
        val key = keyOf(device)
        val owner: Long
        val lock: Any
        synchronized(stateLock) {
            owner = generation
            lock = deviceLocks.getOrPut(key) { Any() }
        }
        // A slow renewal for one credential (including an old address of the same
        // computer) must not hold up a different credential or overwrite its cache.
        synchronized(lock) {
            val existing = synchronized(stateLock) {
                if (generation == owner) entries[key] else null
            }
            if (existing != null && existing.sessionExpiresAt - now() > minRemainingMs) {
                return existing
            }
            val renewed = renew(device)
            // A local unpair/clear may race this network call; never repopulate a
            // cache that was explicitly cleared while the renewal was in flight.
            synchronized(stateLock) {
                if (generation == owner) entries[key] = renewed
            }
            return renewed
        }
    }

    /** Clear only the exact Session that a request found rejected, never a newer replacement. */
    fun invalidate(session: NativeSession) {
        synchronized(stateLock) {
            for ((key, entry) in entries) if (entry === session) entries.remove(key, entry)
        }
    }

    fun clear() {
        clearMatching { true }
    }

    fun clear(device: PairedDeviceRecord) {
        val key = keyOf(device)
        clearMatching { it == key }
    }

    fun clearForDeviceKey(deviceKey: String) {
        clearMatching { it.deviceKey == deviceKey }
    }

    private fun clearMatching(predicate: (CredentialKey) -> Boolean) {
        synchronized(stateLock) {
            generation += 1
            for (key in entries.keys.filter(predicate)) entries.remove(key)
            for (key in deviceLocks.keys.filter(predicate)) deviceLocks.remove(key)
        }
    }

    private companion object {
        const val MIN_REMAINING_MS = 5_000L
    }
}

internal val taskProgressSessionReuse = NativeSessionReuse()
