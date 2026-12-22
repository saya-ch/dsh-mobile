package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NativeSessionReuseTest {
    private val origin = GatewayOrigin.parse("https://192.168.1.2:3443")!!
    private val device = PairedDeviceRecord(
        "a".repeat(64), "b".repeat(32), "PC", AccessMode.LAN, origin, "D".repeat(43), 600_000,
        byteArrayOf(1), null, null, PairedDeviceStatus.REACHABLE, "c".repeat(64),
    )

    private fun session(token: String, expiresAt: Long) = NativeSession(
        origin = origin,
        instanceId = device.instanceId,
        deviceId = device.deviceId,
        deviceToken = null,
        deviceExpiresAt = null,
        sessionToken = token,
        csrfToken = "C".repeat(43),
        sessionExpiresAt = expiresAt,
    )

    @Test
    fun repeatedPollsReuseOneUnexpiredSessionUntilItIsInvalidatedOrExpires() {
        var now = 10_000L
        var renewals = 0
        val reuse = NativeSessionReuse(now = { now }, renew = {
            renewals += 1
            session("S$renewals".padEnd(43, 'x'), now + 60_000)
        })

        val first = reuse.session(device)
        repeat(8) { assertSame(first, reuse.session(device)) }
        assertEquals(1, renewals)

        now = first.sessionExpiresAt - 5_001
        assertSame(first, reuse.session(device))
        now += 1
        val second = reuse.session(device)
        assertNotSame(first, second)
        assertEquals(2, renewals)

        reuse.invalidate(first)
        assertSame("a late rejection of the old session cannot clear its replacement", second, reuse.session(device))
        reuse.invalidate(second)
        val third = reuse.session(device)
        assertNotSame(second, third)
        assertEquals(3, renewals)
    }

    @Test
    fun aStreamRenewsASessionWithTooLittleRemainingLife() {
        var now = 10_000L
        var renewals = 0
        val reuse = NativeSessionReuse(now = { now }, renew = {
            renewals += 1
            session("S$renewals".padEnd(43, 'x'), now + 60_000)
        })
        val original = reuse.session(device)
        now = original.sessionExpiresAt - 30_000
        assertSame(original, reuse.session(device))
        val streamSession = reuse.session(device, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)
        assertNotSame(original, streamSession)
        assertEquals(2, renewals)
    }

    @Test
    fun aSlowRenewalForOneAddressDoesNotBlockANewBindingForTheSameComputer() {
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        val tokens = AtomicInteger()
        val reuse = NativeSessionReuse(now = { 10_000L }, renew = { current ->
            if (current.origin == device.origin) {
                waiting.countDown()
                release.await(2, TimeUnit.SECONDS)
            }
            session("S${tokens.incrementAndGet()}".padEnd(43, 'x'), 60_000)
        })
        val pool = Executors.newSingleThreadExecutor()
        try {
            val first = pool.submit<NativeSession> { reuse.session(device) }
            assertTrue(waiting.await(2, TimeUnit.SECONDS))
            val other = device.copy(origin = GatewayOrigin.parse("https://192.168.1.3:3443")!!)
            val start = System.nanoTime()
            val otherSession = reuse.session(other)
            assertTrue("a new address must not wait for the old address's slow renewal",
                System.nanoTime() - start < 1_000_000_000L)
            release.countDown()
            assertNotSame(otherSession, first.get(2, TimeUnit.SECONDS))
            assertSame("the late old-address result must not overwrite the new cache entry",
                otherSession, reuse.session(other))
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun aChangedCredentialOriginOrDeviceDoesNotReuseTheOldSession() {
        val variants = listOf(
            device.copy(deviceToken = "N".repeat(43)),
            device.copy(origin = GatewayOrigin.parse("https://192.168.1.3:3443")!!),
            device.copy(deviceId = "e".repeat(32)),
            device.copy(caCertificate = byteArrayOf(2)),
        )
        variants.forEach { changed ->
            var renewals = 0
            val reuse = NativeSessionReuse(now = { 10_000L }, renew = {
                renewals += 1
                session("S$renewals".padEnd(43, 'x'), 60_000)
            })
            val original = reuse.session(device)
            val next = reuse.session(changed)
            assertNotSame(original, next)
            assertEquals(2, renewals)
        }
    }

    @Test
    fun clearDuringRenewalPreventsLateSessionFromRepopulatingTheCache() {
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        val tokens = AtomicInteger()
        val reuse = NativeSessionReuse(now = { 10_000L }, renew = {
            if (tokens.get() == 0) {
                waiting.countDown()
                release.await(2, TimeUnit.SECONDS)
            }
            session("S${tokens.incrementAndGet()}".padEnd(43, 'x'), 60_000)
        })
        val pool = Executors.newSingleThreadExecutor()
        try {
            val inFlight = pool.submit<NativeSession> { reuse.session(device) }
            assertTrue(waiting.await(2, TimeUnit.SECONDS))
            reuse.clear()
            release.countDown()
            val stale = inFlight.get(2, TimeUnit.SECONDS)
            val fresh = reuse.session(device)
            assertNotSame("an in-flight renewal must not repopulate after clear()", stale, fresh)
            assertEquals(2, tokens.get())
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun clearingOneCredentialDoesNotDropAnotherDevicesCachedSession() {
        val tokens = AtomicInteger()
        val reuse = NativeSessionReuse(now = { 10_000L }, renew = {
            session("S${tokens.incrementAndGet()}".padEnd(43, 'x'), 60_000)
        })
        val first = reuse.session(device)
        val other = device.copy(instanceId = "f".repeat(64), deviceToken = "N".repeat(43), deviceId = "e".repeat(32))
        val second = reuse.session(other)
        reuse.clear(device)
        val firstAgain = reuse.session(device)
        assertNotSame(first, firstAgain)
        assertSame(second, reuse.session(other))
        reuse.clearForDeviceKey(other.key)
        assertSame(firstAgain, reuse.session(device))
        assertNotSame(second, reuse.session(other))
    }

    @Test
    fun invalidatingOneSessionDoesNotFailWhileOtherCredentialsAreCached() {
        val tokens = AtomicInteger()
        val reuse = NativeSessionReuse(now = { 10_000L }, renew = {
            session("S${tokens.incrementAndGet()}".padEnd(43, 'x'), 60_000)
        })
        val first = reuse.session(device)
        val other = device.copy(instanceId = "f".repeat(64), deviceToken = "N".repeat(43), deviceId = "e".repeat(32))
        val second = reuse.session(other)
        reuse.invalidate(first)
        assertNotSame(first, reuse.session(device))
        assertSame(second, reuse.session(other))
    }

    @Test
    fun pollingUsesTheReusableSessionAndRetriesOnceAfterUnauthorized() {
        val worker = File("src/main/java/io/github/sayach/dshmobile/TaskProgressPolling.kt").readText()
        assertTrue(worker.contains("taskProgressSessionReuse.session(device)"))
        assertTrue(worker.contains("taskProgressSessionReuse.invalidate(session)"))
        assertTrue(worker.contains("rejectedSession = true"))
        assertTrue(worker.contains("if (fetched.rejectedSession)"))
        assertFalse("the 15-second poll must not renew on every request", worker.contains("val session = NativeAuthClient.renew("))
        assertTrue(File("src/main/java/io/github/sayach/dshmobile/TaskProgressForegroundSync.kt").readText()
            .contains("taskProgressSessionReuse.session(device, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)"))
        assertTrue(File("src/main/java/io/github/sayach/dshmobile/BackgroundNotificationService.kt").readText()
            .contains("taskProgressSessionReuse.session(record, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)"))
        assertTrue(File("src/main/java/io/github/sayach/dshmobile/TaskProgressForegroundSync.kt").readText()
            .contains("throw NativeSessionRejectedException()"))
        assertTrue(File("src/main/java/io/github/sayach/dshmobile/BackgroundNotificationService.kt").readText()
            .contains("throw NativeSessionRejectedException()"))
        assertTrue(File("src/main/java/io/github/sayach/dshmobile/TaskProgressForegroundSync.kt").readText()
            .contains("if (authRetries == 0 && valid(subscription))"))
        assertTrue(File("src/main/java/io/github/sayach/dshmobile/BackgroundNotificationService.kt").readText()
            .contains("if (authRetries == 0 && running.get())"))
        val activity = File("src/main/java/io/github/sayach/dshmobile/MainActivity.kt").readText()
        assertTrue(activity.contains("taskProgressSessionReuse.clear()"))
    }
}
