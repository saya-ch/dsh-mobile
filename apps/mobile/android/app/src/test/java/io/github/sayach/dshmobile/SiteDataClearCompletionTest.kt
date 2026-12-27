package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class SiteDataClearCompletionTest {
    private class Fixture {
        val gate = RestoreAttemptGate()
        private val generation = gate.generation
        var alive = true
        var sameBrowser = true
        var document = 1
        var flushes = 0
        var centers = 0
        var finished: (() -> Unit)? = null
        val completion = SiteDataClearCompletion(
            isCurrent = { alive && gate.isCurrent(generation) && sameBrowser && document == 1 },
            flush = { done -> flushes++; finished = done },
            complete = { centers++ },
        )
    }

    @Test fun manualNavigationBeforeRemovalStillFlushesWithoutReplacingTheForm() {
        val fixture = Fixture()
        fixture.gate.invalidate()
        fixture.completion.removed()
        assertEquals(1, fixture.flushes)
        assertNotNull(fixture.finished)
        fixture.finished!!()
        assertEquals(0, fixture.centers)
    }

    @Test fun aHeldFlushPreservesManualPairingNewConnectionsDocumentsAndTeardown() {
        val transitions: List<(Fixture) -> Unit> = listOf(
            { it.gate.invalidate() }, { it.gate.begin() },
            { it.document++ }, { it.sameBrowser = false }, { it.alive = false },
        )
        for (navigate in transitions) {
            val fixture = Fixture()
            fixture.completion.removed()
            assertEquals(0, fixture.centers)
            navigate(fixture)
            fixture.finished!!()
            assertEquals(1, fixture.flushes)
            assertEquals("A held flush must not navigate for an obsolete owner", 0, fixture.centers)
        }
    }

    @Test fun noNavigationStillReturnsToConnectionCenterOnlyAfterFlush() {
        val fixture = Fixture()
        fixture.completion.removed()
        assertEquals(0, fixture.centers)
        fixture.finished!!()
        assertEquals(1, fixture.centers)
    }

    @Test fun aRemovalWhichWasStaleCannotRegainOwnershipBeforeFlush() {
        var current = false
        var finished: (() -> Unit)? = null
        var centers = 0
        val completion = SiteDataClearCompletion({ current }, { finished = it }, { centers++ })
        completion.removed()
        current = true
        finished!!()
        assertEquals(0, centers)
    }
}
