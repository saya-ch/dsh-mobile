package io.github.sayach.dshmobile

import org.junit.Assert.*
import org.junit.Test

class ResidentIslandSessionPolicyTest {
    @Test fun survivingIslandRestoresOnlyItsEstablishedComputerSession() {
        assertTrue(ResidentIslandSessionPolicy.shouldRestore("A", "A", true, false, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore(null, "A", true, false, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore("", "", true, false, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore("A", null, true, false, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore("A", "B", true, false, true))
    }

    @Test fun explicitCloseDisableSwipeAndOsRemovalCannotBeUndoneByAWidget() {
        assertFalse(ResidentIslandSessionPolicy.shouldRestore(null, "A", true, false, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore("A", "A", false, false, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore("A", "A", true, true, true))
        assertFalse(ResidentIslandSessionPolicy.shouldRestore("A", "A", true, false, false))
    }
}
