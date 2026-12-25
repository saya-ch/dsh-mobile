package io.github.sayach.dshmobile

import android.content.Context
import android.net.ConnectivityManager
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
    private val task = Runnable { if (active) check() }
    private val networkChangeTask = Runnable { if (active) onNetworkChanged() }
    private val periodic = object : Runnable {
        override fun run() { if (active) { signal(networkChanged = false); handler.postDelayed(this, 30_000) } }
    }
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val transports = runCatching { connectivity.getNetworkCapabilities(network)?.let(::transportMask) }.getOrNull() ?: 0
            handler.post {
                if (!active) return@post
                lastNetwork = network
                lastTransports = transports
                scheduleChecks(networkChanged = true)
            }
        }
        override fun onLost(network: Network) {
            handler.post {
                if (!active) return@post
                if (network == lastNetwork) {
                    lastNetwork = null
                    lastTransports = 0
                }
                scheduleChecks(networkChanged = true)
            }
        }
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val transports = transportMask(capabilities)
            handler.post {
                if (!active) return@post
                val changed = network != lastNetwork || transports != lastTransports
                if (changed) {
                    lastNetwork = network
                    lastTransports = transports
                }
                scheduleChecks(networkChanged = changed)
            }
        }
    }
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
        handler.removeCallbacks(task)
        handler.postDelayed(task, 750)
        if (networkChanged) {
            handler.removeCallbacks(networkChangeTask)
            handler.postDelayed(networkChangeTask, 750)
        }
    }
    private fun signal(networkChanged: Boolean = false) {
        handler.post {
            if (!active) return@post
            scheduleChecks(networkChanged)
        }
    }
    fun start() {
        if (active) return
        active = true
        runCatching { connectivity.registerDefaultNetworkCallback(callback) }
        handler.post(periodic)
    }
    fun stop() {
        active = false
        lastNetwork = null
        lastTransports = 0
        runCatching { connectivity.unregisterNetworkCallback(callback) }
        handler.removeCallbacksAndMessages(null)
    }

    private companion object {
        const val MASK_WIFI = 1 shl 0
        const val MASK_CELLULAR = 1 shl 1
        const val MASK_ETHERNET = 1 shl 2
        const val MASK_VPN = 1 shl 3
    }
}
