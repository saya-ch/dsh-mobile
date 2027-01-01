package io.github.sayach.dshmobile

import org.json.JSONObject
import java.security.MessageDigest

/**
 * Decisions for the background completion notification (issue #400): which text the record shows,
 * which notification key it uses, and whether the OS can show a record at all.
 *
 * Progress and announcements share a per-device, per-turn delivery record. The page yields
 * while the App reports `enabled`, `connected` and `canPost`.
 *
 * The Android pieces (`NotificationManager`, the service) stay in
 * [BackgroundNotificationService] and [TaskNotificationPublisher]; everything here is pure Kotlin so
 * the JVM unit suite can assert it without a device or a running Service.
 */
internal object BackgroundTaskNotification {
    /**
     * Shared with the page path (`task-notify.ts`): the same Session and turn must resolve to the
     * same notification key, so a completion seen by both the page and the background stream
     * replaces one record instead of posting two.
     */
    const val TAG_PREFIX = "dsh-task-done-"

    /**
     * Notification key for one finished turn: `dsh-task-done-<32 hex digest>-<turn>`.
     *
     * Android keys a notification record by (tag, id) and [TaskNotificationPublisher] always posts
     * with [NativeBridgePolicy.TASK_NOTIFICATION_ID], so two events for the same Session and turn
     * write the same record (a replacement), while another turn stays a separate record. The digest
     * is the same SHA-256-of-the-quoted-Session-id form the page uses. Native publishers add
     * the producing computer via [scopedTag] before posting the record.
     */
    fun tag(sessionId: String, turn: Int): String {
        // org.json escapes '/' and JSON.stringify does not; the page digests the
        // plain JSON string, so normalize before hashing to keep one record.
        val encoded = JSONObject.quote(sessionId).replace("\\/", "/")
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(encoded.toByteArray(Charsets.UTF_8))
            .take(16)
            .joinToString("") { "%02x".format(it) }
        return TAG_PREFIX + digest + "-" + turn.coerceAtLeast(0)
    }

    /** Android's (tag,id) key must include the producing computer, not only its Session. */
    fun scopedTag(tag: String, deviceKey: String?): String {
        if (deviceKey.isNullOrEmpty()) return tag
        val digest = MessageDigest.getInstance("SHA-256").digest(deviceKey.toByteArray(Charsets.UTF_8))
            .take(16).joinToString("") { "%02x".format(it) }
        return "$tag-device-$digest"
    }

    /**
     * Lock-screen title: the plugin's bounded Session display name when it is usable, otherwise the
     * localized fallback.
     *
     * [NativeBridgePolicy.sanitizeNotificationField] trims, collapses newlines, drops control
     * characters and bounds the length, so a noisy or hostile payload cannot widen the record; a
     * blank result is treated as absent and falls back.
     */
    fun title(eventTitle: String?, fallback: String, genericOnly: Boolean = false): String =
        if (genericOnly) fallback
        else bounded(eventTitle, NativeBridgePolicy.TASK_NOTIFICATION_TITLE_CHARS).ifEmpty { fallback }

    /** Lock-screen body: the plugin's bounded first line of the turn, otherwise the fallback. */
    fun body(eventBody: String?, fallback: String, genericOnly: Boolean = false): String =
        if (genericOnly) fallback
        else bounded(eventBody, NativeBridgePolicy.TASK_NOTIFICATION_BODY_CHARS).ifEmpty { fallback }

    /** Progress completion body: generic localized text when privacy mode is on, otherwise task title. */
    fun progressBody(taskTitle: String, fallback: String, genericOnly: Boolean): String =
        if (genericOnly) fallback else taskTitle

    /** Text for a bridge-originated task notification, redacted when generic reminder text is enabled. */
    fun bridgeNotificationText(
        tag: String,
        title: String,
        body: String,
        genericDoneTitle: String,
        genericDoneBody: String,
        genericPromptTitle: String,
        genericPromptBody: String,
        genericOnly: Boolean,
    ): Pair<String, String> {
        if (!genericOnly) return title to body
        return if (tag == "dsh-task-done" || tag.startsWith(TAG_PREFIX)) {
            genericDoneTitle to genericDoneBody
        } else {
            genericPromptTitle to genericPromptBody
        }
    }

    /** A stream replay can include settled tasks from before the first observation. */
    fun isHistoricalReplay(task: WidgetTask, previous: WidgetProgress?): Boolean {
        if (task.state != WidgetTaskState.DONE || task.parentSessionId != null) return false
        if (previous == null) return true
        if (task.updatedAt >= previous.generatedAt) return false
        return previous.tasks.none {
            it.sessionId == task.sessionId && it.turn == task.turn && it.startedAt == task.startedAt
        }
    }

    private fun bounded(value: String?, maxChars: Int): String =
        if (value == null) "" else NativeBridgePolicy.sanitizeNotificationField(value, maxChars)

    /**
     * Reads an optional plugin string from the announced event. A JSON `null`, a missing key and any
     * non-string value are all absent, so an older plugin keeps the localized fallback and a numeric
     * or object payload is never rendered as the Session name (or as the literal text `null`).
     */
    fun eventText(event: JSONObject, key: String): String? =
        if (event.isNull(key)) null else (event.opt(key) as? String)?.takeIf { it.isNotEmpty() }

    /**
     * Whether a completion the Host already announced may still be delivered.
     *
     * A newer cached round protects the snapshot from an older event, but it does
     * not prove the received event was handled: the store rejects that merge by
     * turn, and the event keeps its own per-turn record key. Only a conflicting
     * outcome for the same turn, or a child Session, suppresses delivery.
     */
    fun acceptsCompletion(progress: WidgetProgress?, sessionId: String, turn: Int): Boolean {
        val cached = progress?.tasks?.firstOrNull { it.sessionId == sessionId } ?: return true
        if (cached.parentSessionId != null) return false
        if (cached.turn != turn) return true
        return cached.state != WidgetTaskState.FAILED && cached.state != WidgetTaskState.CANCELLED &&
            cached.state != WidgetTaskState.IDLE
    }

    /** Keep bounded, device-scoped replay identities even when a task leaves one snapshot. */
    fun retainReplayHistory(previous: Set<String>, incoming: List<String>, max: Int = 256): Set<String> {
        val retained = LinkedHashSet(previous)
        incoming.forEach { retained.remove(it); retained.add(it) }
        return retained.toList().takeLast(max.coerceAtLeast(0)).toCollection(LinkedHashSet())
    }

    /** Only a successful post can settle an attempt. Repeated snapshots and late announcements
     * share the same comparison, even after the user has dismissed the OS record. */
    fun alreadyDelivered(task: WidgetTask, state: String?, attempt: Long, retry: Long): Boolean {
        if (retry == task.startedAt && (attempt < 0L || task.startedAt > attempt)) return false
        if (attempt >= 0L && task.startedAt > attempt && task.startedAt != task.updatedAt) return false
        if (state == completionToken(task)) return true
        return attempt < 0L && (state == task.state.name || (state == null && task.state == WidgetTaskState.DONE))
    }

    fun completionToken(task: WidgetTask): String =
        if (task.startedAt == task.updatedAt) task.state.name else "${task.state.name}:${task.startedAt}"

    sealed class BackgroundCompletionRecordDecision {
        object Skip : BackgroundCompletionRecordDecision()
        data class Write(
            val token: String,
            val attempt: Long,
            val updatedAt: Long?,
            val clearRetry: Boolean,
        ) : BackgroundCompletionRecordDecision()
    }

    /**
     * Decides whether a `DONE` event delivered by the background SSE stream should persist a
     * completion dedupe record, without shadowing settled `FAILED`/`CANCELLED` outcomes, older
     * legacy single-markers, or a newer retry attempt marker.
     */
    fun decideBackgroundCompletionRecord(
        deviceKey: String?,
        cached: WidgetTask?,
        recorded: Boolean,
        previousState: String?,
        observedAttempt: Long,
        existingUpdatedAt: Long,
        existingRetry: Long,
        legacyBaseMatch: Boolean = false,
        legacyState: String? = null,
        legacyAttempt: Long = -1L,
    ): BackgroundCompletionRecordDecision {
        if (deviceKey.isNullOrEmpty()) return BackgroundCompletionRecordDecision.Skip
        if (cached == null) {
            // A notification carries no attempt timestamp. Only a previously observed
            // running retry can identify a newer attempt after cache eviction.
            val previousAttempt = if (recorded) observedAttempt else legacyAttempt
            if (existingRetry >= 0L && existingRetry > previousAttempt) {
                return BackgroundCompletionRecordDecision.Write(
                    token = "${WidgetTaskState.DONE.name}:$existingRetry",
                    attempt = existingRetry,
                    updatedAt = null,
                    clearRetry = true,
                )
            }
            if (recorded || legacyBaseMatch) return BackgroundCompletionRecordDecision.Skip
            return BackgroundCompletionRecordDecision.Write(
                token = WidgetTaskState.DONE.name,
                attempt = -1L,
                updatedAt = null,
                clearRetry = false,
            )
        }
        if (cached.state == WidgetTaskState.FAILED || cached.state == WidgetTaskState.CANCELLED) {
            return BackgroundCompletionRecordDecision.Skip
        }
        if (recorded) {
            if (alreadyDelivered(cached, previousState, observedAttempt, existingRetry)) {
                return BackgroundCompletionRecordDecision.Skip
            }
            if (observedAttempt >= 0L && cached.startedAt < observedAttempt) {
                return BackgroundCompletionRecordDecision.Skip
            }
            if (cached.startedAt == observedAttempt && cached.updatedAt < existingUpdatedAt) {
                return BackgroundCompletionRecordDecision.Skip
            }
            val sameOrOlderOutcome = observedAttempt < 0L || cached.startedAt <= observedAttempt
            if (sameOrOlderOutcome &&
                (previousState?.startsWith("FAILED") == true || previousState?.startsWith("CANCELLED") == true)
            ) {
                return BackgroundCompletionRecordDecision.Skip
            }
        } else if (legacyBaseMatch) {
            val legacyBlocksOutcome = legacyAttempt < 0L || cached.startedAt <= legacyAttempt
            if (legacyBlocksOutcome && (legacyState == null || legacyState.startsWith("DONE")) &&
                existingRetry != cached.startedAt
            ) return BackgroundCompletionRecordDecision.Skip
            if (legacyBlocksOutcome &&
                (legacyState?.startsWith("FAILED") == true || legacyState?.startsWith("CANCELLED") == true)
            ) {
                return BackgroundCompletionRecordDecision.Skip
            }
        }
        return BackgroundCompletionRecordDecision.Write(
            token = completionToken(cached.copy(state = WidgetTaskState.DONE)),
            attempt = cached.startedAt,
            updatedAt = cached.updatedAt,
            clearRetry = existingRetry == cached.startedAt,
        )
    }

    /**
     * Whether a completion record would actually become visible.
     *
     * A connected stream is not permission to post: on Android 13+ the notification permission can
     * be revoked, and an existing task-notification channel can be blocked at `IMPORTANCE_NONE`.
     * `NotificationManager.notify` silently does nothing in both cases, so the page must not yield
     * delivery on `enabled && connected` alone — the status published to the page includes this
     * answer, and the service refuses to claim a delivery it cannot make.
     */
    fun canPost(notificationsEnabled: Boolean, taskChannelBlocked: Boolean): Boolean =
        notificationsEnabled && !taskChannelBlocked
}
