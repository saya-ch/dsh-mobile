package io.github.sayach.dshmobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper

/** Foreground-only hints. Network availability is not proof that a trusted endpoint is reachable. */
internal class SameHostNetworkMonitor(
    context: Context,
    private val check: () -> Unit,
    private val onNetworkChanged: () -> Unit = {},
) {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private var active = false
    private var lastNetwork: Network? = null
    private var lastTransports: Int = 0
    private var lastLinkSignature: String? = null
    @Volatile private var generation = 0
    private var networkChangePending = false
    private var checkScheduled = false
    private val task = Runnable {
        checkScheduled = false
        if (active) {
            // One coalesced event, native notification before any reachability work.
            if (networkChangePending) {
                networkChangePending = false
                onNetworkChanged()
            }
            check()
        }
    }
    private val periodic = object : Runnable {
        override fun run() { if (active) { signal(networkChanged = false); handler.postDelayed(this, 30_000) } }
    }
    private var callback: ConnectivityManager.NetworkCallback? = null
    private fun createCallback(owner: Int) = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val transports = runCatching { connectivity.getNetworkCapabilities(network)?.let(::transportMask) }.getOrNull() ?: 0
            val linkSignature = runCatching { connectivity.getLinkProperties(network)?.let(::linkPropertiesSignature) }.getOrNull()
            handler.post {
                val currentActive = runCatching { connectivity.activeNetwork }.getOrNull()
                if (!active || owner != generation || (currentActive != null && network != currentActive)) return@post
                val changed = network != lastNetwork || transports != lastTransports ||
                    (linkSignature != null && linkSignature != lastLinkSignature)
                lastNetwork = network
                lastTransports = transports
                lastLinkSignature = linkSignature
                scheduleChecks(networkChanged = changed)
            }
        }
        override fun onLost(network: Network) {
            handler.post {
                if (!active || owner != generation) return@post
                if (network != lastNetwork) return@post
                lastNetwork = null
                lastTransports = 0
                lastLinkSignature = null
                scheduleChecks(networkChanged = true)
            }
        }
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val transports = transportMask(capabilities)
            handler.post {
                val currentActive = runCatching { connectivity.activeNetwork }.getOrNull()
                if (!active || owner != generation || (currentActive != null && network != currentActive)) return@post
                val changed = network != lastNetwork || transports != lastTransports
                if (changed) {
                    if (network != lastNetwork) lastLinkSignature = null
                    lastNetwork = network
                    lastTransports = transports
                }
                scheduleChecks(networkChanged = changed)
            }
        }
        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            val linkSignature = linkPropertiesSignature(linkProperties)
            handler.post {
                val currentActive = runCatching { connectivity.activeNetwork }.getOrNull()
                if (!active || owner != generation || (currentActive != null && network != currentActive)) return@post
                val changed = network != lastNetwork || linkSignature != lastLinkSignature
                if (changed) {
                    if (network != lastNetwork) {
                        lastTransports = runCatching { connectivity.getNetworkCapabilities(network)?.let(::transportMask) }.getOrNull() ?: 0
                    }
                    lastNetwork = network
                    lastLinkSignature = linkSignature
                    scheduleChecks(networkChanged = true)
                }
            }
        }
    }
    private fun linkPropertiesSignature(linkProperties: LinkProperties): String =
        formatLinkPropertiesSignature(
            interfaceName = linkProperties.interfaceName,
            linkAddresses = linkProperties.linkAddresses.map { it.toString() },
            dnsServers = linkProperties.dnsServers.mapNotNull { it.hostAddress },
        )
    private fun transportMask(capabilities: NetworkCapabilities): Int {
        var mask = 0
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) mask = mask or MASK_WIFI
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) mask = mask or MASK_CELLULAR
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) mask = mask or MASK_ETHERNET
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) mask = mask or MASK_VPN
        return mask
    }
    /** Only an affirmative current Wi-Fi capability suppresses the proactive remote probe. */
    fun hasWifi(): Boolean = runCatching {
        connectivity.getNetworkCapabilities(connectivity.activeNetwork)
            ?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
    }.getOrDefault(false)

    private fun scheduleChecks(networkChanged: Boolean) {
        // Fixed window: a continuous event storm cannot postpone recovery forever.
        if (!checkScheduled) {
            checkScheduled = true
            handler.postDelayed(task, 750)
        }
        networkChangePending = networkChangePending || networkChanged
    }
    private fun signal(networkChanged: Boolean = false) {
        handler.post {
            if (!active) return@post
            scheduleChecks(networkChanged)
        }
    }
    fun start() {
        if (active) return
        generation++
        active = true
        callback = createCallback(generation).also { registered ->
            runCatching { connectivity.registerDefaultNetworkCallback(registered) }
        }
        handler.post(periodic)
    }
    fun stop() {
        active = false
        generation++
        networkChangePending = false
        checkScheduled = false
        lastNetwork = null
        lastTransports = 0
        lastLinkSignature = null
        callback?.let { registered -> runCatching { connectivity.unregisterNetworkCallback(registered) } }
        callback = null
        handler.removeCallbacksAndMessages(null)
    }

    private companion object {
        const val MASK_WIFI = 1 shl 0
        const val MASK_CELLULAR = 1 shl 1
        const val MASK_ETHERNET = 1 shl 2
        const val MASK_VPN = 1 shl 3
    }
}

/** Compact deterministic key for active-network interface, addresses, and DNS servers. */
internal fun formatLinkPropertiesSignature(
    interfaceName: String?,
    linkAddresses: List<String>,
    dnsServers: List<String>,
): String = buildString {
    append(interfaceName.orEmpty())
    append('|')
    append(linkAddresses.sorted().joinToString(","))
    append('|')
    append(dnsServers.sorted().joinToString(","))
}

/** Each coalesced network event owns one probe; cancellation and successors fence late results. */
internal class NetworkRecoveryGate {
    @Volatile private var generation = 0
    @Volatile var awaitingNotification = false
        private set
    fun changed(): Int { awaitingNotification = true; return ++generation }
    fun notified(owner: Int): Boolean {
        if (!current(owner) || !awaitingNotification) return false
        awaitingNotification = false
        return true
    }
    fun cancel() { generation++; awaitingNotification = false }
    fun current(owner: Int): Boolean = owner == generation
}

/** Runs probe work on a bounded executor while retaining only the newest rejected intent. */
internal class LatestProbeScheduler(
    private val delegate: java.util.concurrent.Executor,
    private val dispatch: (Runnable) -> Unit,
    private val isShutdown: () -> Boolean = {
        (delegate as? java.util.concurrent.ExecutorService)?.isShutdown == true
    },
    private val scheduleRetry: (Long, Runnable) -> Unit = { _, runnable -> dispatch(runnable) },
) {
    private class DeferredTask(val owner: Int, val seq: Long, val task: () -> Unit)

    private val lock = Any()
    private var generation = 0
    private var sequence = 0L
    private var acceptedSequence = 0L
    private var activeCount = 0
    private var deferred: DeferredTask? = null
    private var externalRetryScheduled = false

    /**
     * Ordinary work keeps its own ownership and rejection semantics, but must report physical exit.
     * Without this view, an occupied shared executor can outlast the bounded retry budget and leave
     * the final network event deferred forever. Cancelled work still owns its slot until it exits.
     */
    val externalExecutor = java.util.concurrent.Executor { task ->
        val entered = java.util.concurrent.atomic.AtomicBoolean(false)
        synchronized(lock) { activeCount++ }
        try {
            delegate.execute {
                entered.set(true)
                try { task.run() } finally { completed() }
            }
        } catch (error: Throwable) {
            if (!entered.get()) synchronized(lock) { activeCount-- }
            throw error
        }
    }

    fun submit(task: () -> Unit) {
        val (owner, seq) = synchronized(lock) { generation to ++sequence }
        submitInternal(owner, seq, task, externalAttempts = 0)
    }

    private fun completed() {
        val next = synchronized(lock) {
            activeCount--
            deferred.also { deferred = null }
        }
        if (next != null && !isShutdown()) {
            dispatch(Runnable { submitInternal(next.owner, next.seq, next.task, externalAttempts = 0) })
        }
    }

    private fun markAcceptedLocked(owner: Int, seq: Long) {
        if (owner == generation && seq >= acceptedSequence) {
            acceptedSequence = seq
            if (deferred?.let { it.owner == owner && it.seq < seq } == true) deferred = null
        }
    }

    private fun submitInternal(owner: Int, seq: Long, task: () -> Unit, externalAttempts: Int) {
        if (isShutdown()) return
        synchronized(lock) {
            if (owner != generation || seq < acceptedSequence) return
            activeCount++
        }
        val wrapped = Runnable {
            try {
                val shouldRun = synchronized(lock) {
                    if (owner != generation || seq < acceptedSequence) false else {
                        markAcceptedLocked(owner, seq)
                        true
                    }
                }
                if (shouldRun) task()
            } finally {
                completed()
            }
        }
        try {
            delegate.execute(wrapped)
            synchronized(lock) { markAcceptedLocked(owner, seq) }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            val retry = synchronized(lock) {
                activeCount--
                if (owner != generation || seq < acceptedSequence || isShutdown()) return
                if (deferred?.let { it.seq > seq } == true) return
                deferred = DeferredTask(owner, seq, task)
                if (activeCount == 0 && !externalRetryScheduled && externalAttempts < MAX_EXTERNAL_RETRIES) {
                    externalRetryScheduled = true
                    Runnable {
                        val next = synchronized(lock) {
                            if (owner != generation) return@Runnable
                            externalRetryScheduled = false
                            if (isShutdown()) {
                                deferred = null
                                return@Runnable
                            }
                            deferred.also { deferred = null }
                        }
                        if (next != null) {
                            submitInternal(next.owner, next.seq, next.task, externalAttempts + 1)
                        }
                    }
                } else {
                    null
                }
            }
            if (retry != null) scheduleRetry(EXTERNAL_RETRY_DELAY_MS, retry)
        } catch (error: Throwable) {
            synchronized(lock) { activeCount-- }
            throw error
        }
    }

    fun cancel() {
        synchronized(lock) {
            generation++
            deferred = null
            externalRetryScheduled = false
        }
    }

    companion object {
        const val EXTERNAL_RETRY_DELAY_MS = 250L
        const val MAX_EXTERNAL_RETRIES = 4
    }
}
