package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class IrohFailureReasonTest {
    @Test
    fun relayAndTransportFailuresAreToldApartFromOtherCauses() {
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
        assertEquals(
            IrohFailureReason.PAIRING_FAILED,
            irohFailureReason(RuntimeException("iroh:pairing_failed")),
        )
        assertEquals(
            IrohFailureReason.TIMEOUT,
            irohFailureReason(RuntimeException("iroh:timeout")),
        )
        assertEquals(
            IrohFailureReason.PORT_UNAVAILABLE,
            irohFailureReason(RuntimeException("iroh:port_unavailable")),
        )
        assertEquals(
            IrohFailureReason.NO_ADDRESS,
            irohFailureReason(RuntimeException("iroh:no_address")),
        )
        assertEquals(
            IrohFailureReason.UNAVAILABLE,
            irohFailureReason(RuntimeException("iroh:unavailable")),
        )
        // Every other cause keeps the generic pairing advice.
        assertNull(irohFailureReason(RuntimeException("pairing failed: expired")))
        assertNull(irohFailureReason(RuntimeException("connection timed out")))
        assertNull(irohFailureReason(RuntimeException()))
    }
}
