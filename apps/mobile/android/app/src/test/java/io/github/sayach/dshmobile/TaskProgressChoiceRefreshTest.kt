package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskProgressChoiceRefreshTest {
    @Test
    fun preferenceCallbacksAreDeferredAndCoalesced() {
        val queued = ArrayDeque<Runnable>()
        var refreshes = 0
        val refresh = TaskProgressChoiceRefresh(
            post = { queued.addLast(it) },
            refresh = { refreshes += 1 },
        )

        // SharedPreferences delivers these synchronously inside commit(), while
        // AndroidCredentialPreferences still holds its preferences monitor.
        refresh.onPreferenceChanged("payload")
        refresh.onPreferenceChanged("device")
        assertEquals(0, refreshes)
        assertEquals(1, queued.size)

        queued.removeFirst().run()
        assertEquals(1, refreshes)

        refresh.onPreferenceChanged("last_device_key")
        assertEquals(1, queued.size)
        queued.removeFirst().run()
        assertEquals(2, refreshes)
    }

    @Test
    fun everyDeviceChoiceKeyIsAcceptedAndOtherKeysAreIgnored() {
        for (key in listOf("last_device_key", "enabled", "device", "payload", null)) {
            val queued = ArrayDeque<Runnable>()
            var refreshes = 0
            val refresh = TaskProgressChoiceRefresh(
                post = { queued.addLast(it) },
                refresh = { refreshes += 1 },
            )
            refresh.onPreferenceChanged(key)
            assertEquals(1, queued.size)
            queued.removeFirst().run()
            assertEquals(1, refreshes)
        }

        val queued = ArrayDeque<Runnable>()
        val refresh = TaskProgressChoiceRefresh(
            post = { queued.addLast(it) },
            refresh = { error("unrelated key must not refresh") },
        )
        refresh.onPreferenceChanged("connected")
        refresh.onPreferenceChanged("last_error")
        assertTrue(queued.isEmpty())
    }
}
