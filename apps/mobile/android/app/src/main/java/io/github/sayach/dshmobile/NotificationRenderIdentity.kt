package io.github.sayach.dshmobile

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import android.os.Bundle
import java.security.MessageDigest

/** Identity of the rendered record, never of a poll, snapshot clock or elapsed age. */
internal object NotificationRenderIdentity {
    private const val KEY = "io.github.sayach.dshmobile.renderIdentity.v1"
    private const val BASE_KEY = "io.github.sayach.dshmobile.renderBaseIdentity.v1"

    fun mark(context: Context, notification: Notification, content: String? = null): Notification {
        val fields = mutableListOf(
            content,
            LocalePreference.resources(context).configuration.locales.toLanguageTags(),
            (Resources.getSystem().configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK).toString(),
            (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK).toString(),
        )
        val oemFields = mutableListOf<String?>()
        fun rendered(record: Notification) {
            val extras = record.extras ?: Bundle()
            fields += listOf(
                record.channelId, record.category, record.visibility.toString(), record.priority.toString(),
                record.color.toString(), record.group, record.sortKey,
                (record.flags and (Notification.FLAG_ONGOING_EVENT or Notification.FLAG_ONLY_ALERT_ONCE or
                    Notification.FLAG_AUTO_CANCEL or Notification.FLAG_GROUP_SUMMARY)).toString(),
                record.defaults.toString(), record.sound?.toString(), record.vibrate?.joinToString(","),
                extras.getCharSequence(Notification.EXTRA_TITLE)?.toString(),
                extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
                extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString(),
                extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString(),
                extras.getString(Notification.EXTRA_TEMPLATE),
                extras.getCharSequence("android.shortCriticalText")?.toString(),
                extras.getBoolean("android.requestPromotedOngoing").toString(),
                extras.getBoolean("android.colorized").toString(),
            )
            oemFields += listOf(
                extras.getString(XiaomiFocusNotification.PARAM_KEY),
                extras.containsKey(XiaomiFocusNotification.PICTURES_KEY).toString(),
            )
        }
        rendered(notification)
        fields += (notification.publicVersion != null).toString()
        notification.publicVersion?.let(::rendered)
        fun identity(values: List<String?>): String {
            val digest = MessageDigest.getInstance("SHA-256")
            values.forEach { value ->
                // Length framing keeps titles containing separators unambiguous.
                val bytes = value.orEmpty().toByteArray(Charsets.UTF_8)
                digest.update(bytes.size.toString().toByteArray(Charsets.US_ASCII))
                digest.update(':'.code.toByte())
                digest.update(bytes)
            }
            return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
        }
        notification.extras = Bundle(notification.extras ?: Bundle()).apply {
            putString(BASE_KEY, identity(fields))
            putString(KEY, identity(fields + oemFields))
        }
        return notification
    }

    /** Conservatively retain an existing record if Android cannot answer during a pending query. */
    fun hasActive(manager: NotificationManager, id: Int): Boolean = runCatching {
        manager.activeNotifications.any { it.id == id && it.tag == null }
    }.getOrDefault(true)

    /** Read the OS record every time: a removed notification must not stay suppressed by a cache. */
    fun matchesActive(manager: NotificationManager, id: Int, candidate: Notification): Boolean =
        matches(manager, id, candidate, KEY)

    /** Only an identical task/target/receipt/theme may retain its decoration during an OEM query. */
    fun matchesBaseActive(manager: NotificationManager, id: Int, candidate: Notification): Boolean =
        matches(manager, id, candidate, BASE_KEY)

    private fun matches(manager: NotificationManager, id: Int, candidate: Notification, key: String): Boolean = runCatching {
        val previous = manager.activeNotifications.firstOrNull { it.id == id && it.tag == null }?.notification
            ?: return@runCatching false
        val identity = candidate.extras?.getString(key) ?: return@runCatching false
        previous.extras?.getString(key) == identity &&
            previous.contentIntent == candidate.contentIntent && previous.deleteIntent == candidate.deleteIntent
    }.getOrDefault(false)
}
