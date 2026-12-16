package io.github.sayach.dshmobile

import android.content.Context
import android.content.SharedPreferences

/** Validated, computer-scoped hand-off shared by SSE, polling, the island and passive widgets. */
internal class TaskProgressWidgetStore(context: Context) {
    private val app = context.applicationContext
    private val preferences = app.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    private fun activeKey(): String = BackgroundNotificationService.activeDevice(app)?.key.orEmpty()

    /** A response is accepted only for its still-selected computer and without rewinding Host time. */
    fun save(payload: String, savedAt: Long = System.currentTimeMillis(), deviceKey: String? = null): Boolean = synchronized(WRITE_LOCK) {
        val incoming = TaskProgressWidgetModel.parse(payload) ?: return false
        val selected = activeKey()
        val source = deviceKey ?: selected
        if (source != selected) return false
        val sameDevice = preferences.contains(KEY_DEVICE) && preferences.getString(KEY_DEVICE, "") == source
        val previous = preferences.getString(KEY_SNAPSHOT, null).takeIf { sameDevice }
        val previousProgress = TaskProgressWidgetModel.parse(previous)
        if (previousProgress != null && incoming.generatedAt < previousProgress.generatedAt) return false
        val merged = TaskProgressTerminalReconciler.merge(previous, payload)
        // apply updates the in-memory map synchronously; persistence happens off the render thread.
        preferences.edit().putString(KEY_SNAPSHOT, merged).putLong(KEY_SAVED_AT, savedAt)
            .putString(KEY_DEVICE, source).apply()
        TaskProgressLiveUpdate.onContentChanged(app, TaskProgressWidgetModel.parse(merged))
        true
    }

    /** A completion announcement settles only the selected computer's matching cached root turn. */
    fun complete(sessionId: String, turn: Int, deviceKey: String? = null): Boolean = synchronized(WRITE_LOCK) {
        if (deviceKey != null && deviceKey != activeKey()) return false
        if (!matchesDevice()) return false
        val payload = preferences.getString(KEY_SNAPSHOT, null) ?: return false
        val updated = TaskProgressTerminalReconciler.complete(payload, sessionId, turn) ?: return false
        preferences.edit().putString(KEY_SNAPSHOT, updated).apply()
        TaskProgressLiveUpdate.onContentChanged(app, TaskProgressWidgetModel.parse(updated))
        true
    }

    // Legacy snapshots have no provable computer binding; never expose or merge their titles.
    private fun matchesDevice(): Boolean = preferences.contains(KEY_DEVICE) && preferences.getString(KEY_DEVICE, "") == activeKey()
    data class Snapshot(val progress: WidgetProgress, val deviceKey: String)

    /** Read content and provenance together before a later notification callback can switch computers. */
    fun loadSnapshot(): Snapshot? = synchronized(WRITE_LOCK) {
        if (!matchesDevice()) return@synchronized null
        val progress = TaskProgressWidgetModel.parse(preferences.getString(KEY_SNAPSHOT, null)) ?: return@synchronized null
        Snapshot(progress, preferences.getString(KEY_DEVICE, "").orEmpty())
    }

    fun load(): WidgetProgress? = loadSnapshot()?.progress
    fun savedAt(): Long = if (matchesDevice()) preferences.getLong(KEY_SAVED_AT, 0L) else 0L
    fun addChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener) {
        preferences.registerOnSharedPreferenceChangeListener(listener)
    }
    fun removeChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener) {
        preferences.unregisterOnSharedPreferenceChangeListener(listener)
    }
    fun clear() = synchronized(WRITE_LOCK) {
        preferences.edit().remove(KEY_SNAPSHOT).remove(KEY_SAVED_AT).remove(KEY_DEVICE).apply()
        TaskProgressLiveUpdate.onContentChanged(app, null)
    }

    companion object {
        private val WRITE_LOCK = Any()
        private const val PREFERENCES = "dsh_mobile_task_progress_widget"
        const val KEY_SNAPSHOT = "snapshot"
        private const val KEY_SAVED_AT = "savedAt"
        private const val KEY_DEVICE = "device"
    }
}
