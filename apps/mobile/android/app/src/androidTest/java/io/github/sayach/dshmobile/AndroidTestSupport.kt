package io.github.sayach.dshmobile

import android.content.Context
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry

/** Runs [action] on the main thread, where Activity and notification ownership live. */
internal fun onMain(action: () -> Unit) {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(action)
}

/**
 * Polls [condition] until it holds. [onTimeout] runs first so each suite keeps
 * its own diagnostics, and a handler that returns still fails the test.
 */
internal fun await(
    reason: String,
    timeoutMs: Long = 15_000,
    intervalMs: Long = 25,
    onTimeout: () -> Unit = {},
    condition: () -> Boolean,
) {
    val deadline = SystemClock.elapsedRealtime() + timeoutMs
    while (SystemClock.elapsedRealtime() < deadline) {
        if (condition()) return
        SystemClock.sleep(intervalMs)
    }
    onTimeout()
    throw AssertionError("Timed out waiting for $reason")
}

/**
 * Whole-file preference backup for instrumentation tests.
 *
 * Each test keeps its own fixture values and assertions; this only removes the
 * repeated capture/clear/restore boilerplate. [restore] reports every failed file
 * instead of throwing, so a caller's cleanup can keep the test's first failure and
 * attach the rest as suppressed.
 */
internal class PreferencesBackup(private val context: Context, private val names: List<String>) {
    private val saved = names.associateWith {
        context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap()
    }

    /** Clears every captured file except [keep]. */
    fun clearExcept(vararg keep: String) {
        names.filterNot { it in keep }.forEach {
            context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit()
        }
    }

    fun restore(onError: (Throwable) -> Unit = {}) {
        for ((name, values) in saved) {
            runCatching {
                val editor = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
                for ((key, value) in values) {
                    when (value) {
                        is String -> editor.putString(key, value)
                        is Long -> editor.putLong(key, value)
                        is Int -> editor.putInt(key, value)
                        is Boolean -> editor.putBoolean(key, value)
                        is Float -> editor.putFloat(key, value)
                        is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
                    }
                }
                check(editor.commit()) { "could not restore $name" }
            }.onFailure(onError)
        }
    }
}
