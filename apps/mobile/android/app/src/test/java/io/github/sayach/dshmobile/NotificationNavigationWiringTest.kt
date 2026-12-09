package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Binds the notification-route recreation rule to the Activity that applies it. The JVM test proves
 * the decision; this one proves the Activity asks for it, keeps its own copy while one is pending and
 * consumes it once, which a pure function cannot show.
 */
class NotificationNavigationWiringTest {
    @Test
    fun theLaunchRouteIsResolvedOnceAndThenCarriedByInstanceState() {
        val activity = activitySource()
        val create = memberBody(activity, "override fun onCreate(")
        assertTrue(create.contains("NativeBridgePolicy.resolvePendingNotificationNavigate("))
        assertTrue(create.contains("isRecreation = savedInstanceState != null"))
        // The extra must not reach the field through a second, recreation-blind reader.
        assertFalse(create.contains("sanitizeNotificationNavigate("))
        val save = memberBody(activity, "override fun onSaveInstanceState(")
        assertTrue(save.contains("pendingNotificationNavigate?.let"))
        assertTrue(save.contains("outState.putString(STATE_PENDING_NOTIFICATION_NAVIGATE, it)"))
        assertTrue(activity.contains("const val STATE_PENDING_NOTIFICATION_NAVIGATE = \"pending_notification_navigate\""))
    }

    @Test
    fun aRouteIsConsumedByTheBrowserItOpens() {
        val browser = memberBody(activitySource(), "private fun showBrowser(")
        val read = browser.indexOf("val initialUrl = pendingNotificationNavigate")
        assertTrue("showBrowser must build its first URL from the pending route", read >= 0)
        assertTrue(
            "showBrowser must clear the route it opened, or a later device inherits it",
            browser.indexOf("pendingNotificationNavigate = null", read) > read,
        )
    }

    private fun memberBody(source: String, signature: String): String {
        val start = source.indexOf(signature)
        assertTrue("Missing Activity member $signature", start >= 0)
        val rest = source.substring(start + signature.length)
        val boundary = Regex("(?m)^    (?:override|private) fun ").find(rest)
        return if (boundary == null) rest else rest.substring(0, boundary.range.first)
    }

    private fun activitySource(): String {
        val path = "java/io/github/sayach/dshmobile/MainActivity.kt"
        val directories = listOf("src/main", "app/src/main", "apps/mobile/android/app/src/main")
        return generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .flatMap { base -> directories.asSequence().map { File(base, "$it/$path") } }
            .first { it.isFile }.readText()
    }
}
