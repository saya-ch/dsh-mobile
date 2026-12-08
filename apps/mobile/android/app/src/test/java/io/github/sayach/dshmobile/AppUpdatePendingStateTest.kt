package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The pending in-app update has to survive the trip to the unknown-sources Settings screen.
 *
 * Found on an OPPO device (ColorOS, Android 16): a reviewer tapped Update, was sent to Settings to
 * grant "Install unknown apps", came back — and the download did not resume, so the update had to
 * be started again. Two causes: the pending update lived only in an instance field, so an activity
 * reclaimed while the user was away lost it; and the resume path cleared the field before checking
 * the permission, so a grant that had not propagated yet discarded the update for good.
 */
class AppUpdatePendingStateTest {
    @Test
    fun aSavedPendingUpdateIsRestored() {
        val restored = AppUpdatePolicy.pendingFromState("0.8.6", 99, "android-v0.8.6")
        assertEquals("0.8.6", restored?.version)
        assertEquals(99, restored?.versionCode)
        assertEquals("android-v0.8.6", restored?.releaseTag)
    }

    @Test
    fun anIncompleteOrMismatchedStateIsRejected() {
        assertNull("no version", AppUpdatePolicy.pendingFromState(null, 99, "android-v0.8.6"))
        assertNull("no tag", AppUpdatePolicy.pendingFromState("0.8.6", 99, null))
        assertNull("no build number", AppUpdatePolicy.pendingFromState("0.8.6", -1, "android-v0.8.6"))
        assertNull(
            "tag and version disagree",
            AppUpdatePolicy.pendingFromState("0.8.6", 99, "android-v0.8.5"),
        )
        assertNull(
            "not an android tag",
            AppUpdatePolicy.pendingFromState("0.8.6", 99, "v0.8.6"),
        )
        assertNull(
            "not a version",
            AppUpdatePolicy.pendingFromState("latest", 99, "android-vlatest"),
        )
    }

    @Test
    fun theResumePathChecksThePermissionBeforeDroppingTheUpdate() {
        // A behaviour test would need an Activity; this keeps the ordering that the device bug
        // depended on from silently flipping back. The clear has to come after the check.
        val source = readMainActivity()
        val resumeStart = source.indexOf("override fun onResume()")
        assertTrue("onResume not found", resumeStart > 0)
        val resumeEnd = source.indexOf("\n    override fun ", resumeStart + 10)
        val resume = source.substring(resumeStart, if (resumeEnd > resumeStart) resumeEnd else source.length)

        val start = resume.indexOf("pendingUpdateAfterSettings?.let { pending ->")
        assertTrue("the resume handler no longer looks at the pending update", start > 0)
        val block = resume.substring(start, start + 400)

        val checkAt = block.indexOf("canInstallUnknownApps")
        val clearAt = block.indexOf("pendingUpdateAfterSettings = null")
        assertTrue("no permission check in the resume block", checkAt > 0)
        assertTrue("no clear in the resume block", clearAt > 0)
        assertTrue(
            "the pending update must not be cleared before the permission is known",
            clearAt > checkAt,
        )
    }

    @Test
    fun thePendingUpdateIsWrittenToSavedInstanceState() {
        val source = readMainActivity()
        val save = source.indexOf("override fun onSaveInstanceState(outState: Bundle)")
        assertTrue("onSaveInstanceState not found", save > 0)
        val block = source.substring(save, source.indexOf("super.onSaveInstanceState", save))
        assertTrue(
            "a pending update lost with the activity is never resumed",
            block.contains("STATE_PENDING_UPDATE_VERSION")
                && block.contains("STATE_PENDING_UPDATE_CODE")
                && block.contains("STATE_PENDING_UPDATE_TAG"),
        )
    }

    private fun readMainActivity(): String {
        for (root in listOf("app/src/main", "src/main", ".")) {
            val file = File(root, "java/io/github/sayach/dshmobile/MainActivity.kt")
            if (file.exists()) return file.readText()
        }
        throw AssertionError("cannot locate MainActivity.kt")
    }
}
