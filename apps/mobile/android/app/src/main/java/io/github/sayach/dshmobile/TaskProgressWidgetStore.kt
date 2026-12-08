package io.github.sayach.dshmobile

import android.content.Context

/**
 * Durable hand-off between the background event stream and the widget.
 *
 * The stream owns the only live connection; a widget process has seconds of
 * budget and no guaranteed network, so it renders the last validated snapshot
 * instead of authenticating on the home screen. A payload is stored only
 * after [TaskProgressWidgetModel.parse] accepted it, so a truncated write or a
 * hostile event can never become widget text.
 */
internal class TaskProgressWidgetStore(context: Context) {
    private val preferences = context.applicationContext
        .getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    /** Persist one validated snapshot; returns false when the payload is unusable. */
    fun save(payload: String, savedAt: Long = System.currentTimeMillis()): Boolean {
        if (TaskProgressWidgetModel.parse(payload) == null) return false
        preferences.edit()
            .putString(KEY_SNAPSHOT, payload)
            .putLong(KEY_SAVED_AT, savedAt)
            .apply()
        return true
    }

    fun load(): WidgetProgress? = TaskProgressWidgetModel.parse(preferences.getString(KEY_SNAPSHOT, null))

    /** Epoch milliseconds of the accepted snapshot, or 0 when none exists. */
    fun savedAt(): Long = preferences.getLong(KEY_SAVED_AT, 0L)

    /** Drop the snapshot when the device is unpaired or the stream is stopped. */
    fun clear() {
        preferences.edit().clear().apply()
    }

    private companion object {
        const val PREFERENCES = "dsh_mobile_task_progress_widget"
        const val KEY_SNAPSHOT = "snapshot"
        const val KEY_SAVED_AT = "savedAt"
    }
}
