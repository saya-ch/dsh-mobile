package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class IrohFailureReasonTest {
    @Test
    fun relayFailuresAreToldApartFromOtherCauses() {
        assertEquals(
            IrohFailureReason.RELAY_UNREACHABLE,
            irohFailureReason(RuntimeException("iroh:relay_unreachable")),
        )
        assertEquals(
            IrohFailureReason.INVALID_RELAY,
            irohFailureReason(RuntimeException("iroh:invalid_relay")),
        )
        assertEquals(
            IrohFailureReason.INVALID_RELAY,
            irohFailureReason(RuntimeException("iroh:relay_invalid")),
        )
        // Every other cause keeps the generic pairing advice.
        assertNull(irohFailureReason(RuntimeException("pairing failed: expired")))
        assertNull(irohFailureReason(RuntimeException("connection timed out")))
        assertNull(irohFailureReason(RuntimeException()))
    }
}
