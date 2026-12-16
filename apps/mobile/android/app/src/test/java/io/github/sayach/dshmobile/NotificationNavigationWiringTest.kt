package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertEquals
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
        val create = memberBody(activity, "fun onCreate(")
        assertTrue(create.contains("NativeBridgePolicy.resolvePendingNotificationNavigate("))
        assertTrue(create.contains("isRecreation = savedInstanceState != null"))
        // The extra reaches the field through that one call and nothing else. Search the bare
        // identifier, not a call site: a method reference (`NativeBridgePolicy::sanitize…`) is a
        // second, recreation-blind reader with no `(` after its name.
        assertFalse(create.contains("sanitizeNotificationNavigate"))
        assertEquals(1, occurrences(create, "getStringExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE)"))
        // Consumed once so a recreated Activity cannot inherit a stale route.
        assertEquals(1, occurrences(create, "removeExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE)"))
        // One assignment, so no later branch can overwrite what the resolver decided.
        assertEquals(1, occurrences(create, "pendingNotificationNavigate ="))
        val save = memberBody(activity, "fun onSaveInstanceState(")
        assertTrue(save.contains("pendingNotificationNavigate?.let"))
        assertTrue(save.contains("outState.putString(STATE_PENDING_NOTIFICATION_NAVIGATE, it)"))
        assertTrue(activity.contains("const val STATE_PENDING_NOTIFICATION_NAVIGATE = \"pending_notification_navigate\""))
    }

    @Test
    fun aRouteIsConsumedByTheBrowserItOpens() {
        val activity = activitySource()
        // The route now reaches the browser through the owned notification document:
        // capture binds it to the exact WebView document, and clearing is the single
        // place that drops the route and its source computer.
        val capture = memberBody(activity, "fun captureNotificationDocument(")
        assertTrue("capture must read the pending route", capture.contains("val route = pendingNotificationNavigate ?: return"))
        assertTrue(capture.contains("notificationDocument = NotificationDocument("))
        val clear = memberBody(activity, "fun clearPendingNotificationNavigation(")
        assertTrue("clearing must drop the route it opened", clear.contains("pendingNotificationNavigate = null"))
        assertTrue(clear.contains("pendingNotificationDeviceKey = null"))
    }

    private fun occurrences(haystack: String, needle: String): Int = haystack.windowed(needle.length).count { it == needle }

    /**
     * The member's body, found by balancing braces from the signature.
     *
     * A boundary regex on the next member is not enough: it stops at the wrong place when a member
     * gains a modifier it does not enumerate, and it drags the following member's KDoc into the body.
     */
    private fun memberBody(source: String, signature: String): String {
        val start = source.indexOf(signature)
        assertTrue("Missing Activity member $signature", start >= 0)
        val open = source.indexOf('{', start + signature.length)
        assertTrue("Missing body for $signature", open >= 0)
        var depth = 0
        for (index in open until source.length) {
            when (source[index]) {
                '{' -> depth += 1
                '}' -> {
                    depth -= 1
                    if (depth == 0) return source.substring(open, index + 1)
                }
            }
        }
        throw AssertionError("Unbalanced body for $signature")
    }

    private fun activitySource(): String {
        val path = "java/io/github/sayach/dshmobile/MainActivity.kt"
        val directories = listOf("src/main", "app/src/main", "apps/mobile/android/app/src/main")
        return generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .flatMap { base -> directories.asSequence().map { File(base, "$it/$path") } }
            .first { it.isFile }.readText()
    }
}
