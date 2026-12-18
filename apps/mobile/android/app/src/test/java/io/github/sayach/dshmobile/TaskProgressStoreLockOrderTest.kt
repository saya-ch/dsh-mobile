package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The store lock and the device-preference monitor must never be taken in
 * opposite orders.
 *
 * A worker that holds the store lock and reads device preferences waits for
 * the SharedPreferences monitor; the main thread holds that monitor inside
 * commit() and would wait for the store lock. That deadlock is what produced
 * the background ANR reported for Android 0.8.11.
 */
class TaskProgressStoreLockOrderTest {
    private fun source(path: String): String = File("src/main/$path").readText()

    /** The text of every `synchronized(WRITE_LOCK) { ... }` block in a source file. */
    private fun lockBlocks(text: String): List<String> {
        val blocks = mutableListOf<String>()
        val marker = "synchronized(WRITE_LOCK) {"
        var index = text.indexOf(marker)
        while (index >= 0) {
            var depth = 0
            var cursor = index + marker.length - 1
            val start = index
            do {
                when (text[cursor]) {
                    '{' -> depth++
                    '}' -> depth--
                }
                cursor++
            } while (depth > 0 && cursor < text.length)
            blocks.add(text.substring(start, cursor))
            index = text.indexOf(marker, cursor)
        }
        return blocks
    }

    @Test
    fun theStoreNeverPublishesNotificationsWhileHoldingItsLock() {
        val store = source("java/io/github/sayach/dshmobile/TaskProgressWidgetStore.kt")
        val blocks = lockBlocks(store)
        assertTrue("the store must still guard its state with the write lock", blocks.isNotEmpty())
        for (block in blocks) {
            assertFalse(
                "a locked store block must not publish notifications: it reads device preferences",
                block.contains("TaskProgressLiveUpdate.onContentChanged"),
            )
        }
        // The publish happens after the locked section instead.
        assertTrue(store.contains("publish(sequence) { TaskProgressLiveUpdate.onContentChanged"))
    }

    @Test
    fun publishedContentKeepsTheOrderTheStoreAcceptedIt() {
        val store = source("java/io/github/sayach/dshmobile/TaskProgressWidgetStore.kt")
        // A publish that runs after a later clear must not resurrect the old content.
        assertTrue(store.contains("private val publishSequence = AtomicLong(0)"))
        assertTrue(store.contains("private var publishedSequence = 0L"))
        assertTrue(store.contains("if (sequence < publishedSequence) return"))
        assertTrue(store.contains("publishSequence.incrementAndGet()"))
    }

    @Test
    fun preferenceCallbacksDoNotEnterTheStoreLockInline() {
        val sync = source("java/io/github/sayach/dshmobile/TaskProgressForegroundSync.kt")
        // The listener only defers; it must not run the lifecycle work inline,
        // because SharedPreferences calls it inside commit() while the device
        // preferences monitor is held.
        assertTrue(sync.contains("choiceRefresh.onPreferenceChanged(key)"))
        assertTrue(sync.contains("internal class TaskProgressChoiceRefresh"))
        assertTrue(sync.contains("post(Runnable {"))
        assertFalse(
            "the listener body must not call the lifecycle work directly",
            sync.contains("if (activities.isNotEmpty()) lifecycleChanged(it) else refresh(it)\n            }\n        }\n    }"),
        )
    }
}
