package io.github.sayach.dshmobile

import android.content.Context
import android.content.SharedPreferences
import java.util.concurrent.atomic.AtomicLong

/** Validated, computer-scoped hand-off shared by SSE, polling, the island and passive widgets. */
internal class TaskProgressWidgetStore(context: Context) {
    private val app = context.applicationContext
    private val preferences = app.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    private fun selected(): PairedDeviceRecord? = BackgroundNotificationService.activeDevice(app)

    /**
     * What one request read before it started: the exact credential and the copy generation.
     *
     * A credential alone cannot reject a response that was already in flight when the copy
     * was cleared for the *same* pairing; the generation can, because [clear] advances it
     * under the same lock every write takes.
     */
    data class Source(val device: PairedDeviceRecord?, val generation: Long)

    /** Capture the request's authority before its network read. */
    fun capture(): Source = synchronized(WRITE_LOCK) {
        Source(BackgroundNotificationService.activeDevice(app), generation)
    }

    /** Capture for a caller that already holds the exact record it is about to use. */
    fun capture(device: PairedDeviceRecord): Source = synchronized(WRITE_LOCK) {
        Source(device, generation)
    }

    /** Whether a captured request still belongs to the current copy generation. */
    fun isCurrent(source: Source): Boolean = synchronized(WRITE_LOCK) { source.generation == generation }

    /**
     * A response is accepted only for its still-selected credential, the copy generation it
     * read, and without rewinding Host time. A null [source] keeps the legacy key check for
     * callers that have no request identity (widget redraws and tests).
     */
    fun save(payload: String, savedAt: Long = System.currentTimeMillis(), source: Source? = null): Boolean {
        val (merged, sequence) = synchronized(WRITE_LOCK) {
            val incoming = TaskProgressWidgetModel.parse(payload) ?: return false
            val selected = selected()
            if (!DeviceBindingPolicy.authorizes(source?.device, selected)) return false
            if (source != null && source.generation != generation) return false
            val deviceKey = source?.device?.key ?: selected?.key.orEmpty()
            val sameDevice = preferences.contains(KEY_DEVICE) && preferences.getString(KEY_DEVICE, "") == deviceKey
            val previous = preferences.getString(KEY_SNAPSHOT, null).takeIf { sameDevice }
            val previousProgress = TaskProgressWidgetModel.parse(previous)
            if (previousProgress != null && incoming.generatedAt < previousProgress.generatedAt) return false
            val merged = TaskProgressTerminalReconciler.merge(previous, payload)
            // apply updates the in-memory map synchronously; persistence happens off the render thread.
            preferences.edit().putString(KEY_SNAPSHOT, merged).putLong(KEY_SAVED_AT, savedAt)
                .putString(KEY_DEVICE, deviceKey).apply()
            merged to publishSequence.incrementAndGet()
        }
        // Outside the store lock: the notification update reads device preferences,
        // and holding the lock across that read deadlocks against a worker that
        // writes those preferences while holding the same lock.
        publish(sequence) { TaskProgressLiveUpdate.onContentChanged(app, TaskProgressWidgetModel.parse(merged)) }
        return true
    }

    /** A completion announcement settles only the selected computer's matching cached root turn. */
    fun complete(sessionId: String, turn: Int, source: Source? = null): Boolean {
        val (updated, sequence) = synchronized(WRITE_LOCK) {
            val selected = selected()
            if (!DeviceBindingPolicy.authorizes(source?.device, selected)) return false
            if (source != null && source.generation != generation) return false
            if (!matchesDevice(selected)) return false
            val payload = preferences.getString(KEY_SNAPSHOT, null) ?: return false
            val updated = TaskProgressTerminalReconciler.complete(payload, sessionId, turn) ?: return false
            preferences.edit().putString(KEY_SNAPSHOT, updated).apply()
            updated to publishSequence.incrementAndGet()
        }
        publish(sequence) { TaskProgressLiveUpdate.onContentChanged(app, TaskProgressWidgetModel.parse(updated)) }
        return true
    }

    // Legacy snapshots have no provable computer binding; never expose or merge their titles.
    // A revoked or expired row is no longer an owner, even while it is still selected.
    private fun matchesDevice(selected: PairedDeviceRecord? = selected()): Boolean =
        DeviceBindingPolicy.matchesSnapshot(
            if (preferences.contains(KEY_DEVICE)) preferences.getString(KEY_DEVICE, "") else null,
            selected,
        )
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
    fun clear() {
        val sequence = synchronized(WRITE_LOCK) {
            // Any response captured before this point must not refill the copy.
            generation++
            preferences.edit().remove(KEY_SNAPSHOT).remove(KEY_SAVED_AT).remove(KEY_DEVICE).apply()
            publishSequence.incrementAndGet()
        }
        publish(sequence) { TaskProgressLiveUpdate.onContentChanged(app, null) }
    }

    /**
     * Publish in store order without holding the store lock.
     *
     * The notification update reads the device preferences, so it must run
     * outside [WRITE_LOCK]. The sequence keeps the published content in the
     * order the store accepted it: a later clear must not be overtaken by an
     * earlier save that finished its read first.
     */
    private fun publish(sequence: Long, publish: () -> Unit) {
        synchronized(PUBLISH_LOCK) {
            if (sequence < publishedSequence) return
            publishedSequence = sequence
            publish()
        }
    }

    companion object {
        private val WRITE_LOCK = Any()
        private val PUBLISH_LOCK = Any()
        /** Orders the notification publishes; advanced under [WRITE_LOCK]. */
        private val publishSequence = AtomicLong(0)
        /** The newest sequence already published to the notification layer. */
        private var publishedSequence = 0L
        /** Advanced by every [clear]; guarded by [WRITE_LOCK]. */
        private var generation = 0L
        private const val PREFERENCES = "dsh_mobile_task_progress_widget"
        const val KEY_SNAPSHOT = "snapshot"
        private const val KEY_SAVED_AT = "savedAt"
        private const val KEY_DEVICE = "device"
    }
}
