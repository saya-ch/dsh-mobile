package io.github.sayach.dshmobile

import android.content.Context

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
