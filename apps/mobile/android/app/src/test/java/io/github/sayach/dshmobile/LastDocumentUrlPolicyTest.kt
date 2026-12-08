package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LastDocumentUrlPolicyTest {
    private val origin = GatewayOrigin.parse("https://192.168.1.5:8443")!!

    @Test
    fun keepsTheRootSessionDocument() {
        val url = "https://192.168.1.5:8443/?dsh-session=eyJpZCI6MX0"
        assertEquals(url, LastDocumentUrlPolicy.restorable(origin, url))
    }

    @Test
    fun rejectsForeignOriginAndNonRootPaths() {
        assertNull(LastDocumentUrlPolicy.restorable(origin, "https://evil.example/?dsh-session=x"))
        assertNull(LastDocumentUrlPolicy.restorable(origin, "https://192.168.1.5:8443/mobile-access/login"))
    }

    @Test
    fun rejectsCredentialBearingQueries() {
        assertNull(LastDocumentUrlPolicy.restorable(origin, "https://192.168.1.5:8443/?token=abc"))
        assertNull(LastDocumentUrlPolicy.restorable(origin, "https://192.168.1.5:8443/?dsh-session=x&code=y"))
    }

    @Test
    fun rejectsMissingAndNonDocumentValues() {
        assertNull(LastDocumentUrlPolicy.restorable(origin, null))
        assertNull(LastDocumentUrlPolicy.restorable(origin, ""))
        assertNull(LastDocumentUrlPolicy.saveable(origin, "about:blank"))
    }

    @Test
    fun savesOnlyAValidDocument() {
        val url = "https://192.168.1.5:8443/?dsh-session=x"
        assertEquals(url, LastDocumentUrlPolicy.saveable(origin, url))
    }
}
