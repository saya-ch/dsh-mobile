package io.github.sayach.dshmobile

import android.content.Context
import android.content.Intent

/** A task belongs to one paired computer; its opaque Session ID is never a URL. */
internal object TaskSessionNavigation {
    const val EXTRA_DEVICE_KEY = "dsh_task_device_key"

    fun intent(context: Context, sessionId: String, deviceKey: String): Intent? {
        if (deviceKey.isEmpty() || PairedDeviceStore(context).load().none { it.key == deviceKey }) return null
        val route = runCatching { BackgroundNotificationService.sessionRoute(sessionId) }.getOrNull()
            ?.let(NativeBridgePolicy::sanitizeNotificationNavigate)?.takeIf { it.isNotEmpty() } ?: return null
        return Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE, route)
            putExtra(EXTRA_DEVICE_KEY, deviceKey)
        }
    }
}
