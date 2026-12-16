package io.github.sayach.dshmobile

import android.content.res.Configuration
import java.awt.image.BufferedImage
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.imageio.ImageIO
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Local permission/payload contracts; these tests cannot establish HyperOS island rendering. */
class XiaomiFocusNotificationTest {
    private class Fixture {
        var now = 1_000L
        var protocol = 3
        var answer: Boolean? = true
        var protocolFailure: Exception? = null
        var queryFailure: Exception? = null
        var protocolReads = 0
        var queries = 0
        val diagnostics = mutableListOf<String>()
        private val cache = XiaomiFocusPermissionCache(clock = { now }, diagnostic = { diagnostics += it })

        fun supports(mainThread: Boolean = false): Boolean = cache.supports(
            isMainThread = mainThread,
            loadProtocol = {
                protocolReads++
                protocolFailure?.let { throw it }
                protocol
            },
            canShowFocus = {
                queries++
                queryFailure?.let { throw it }
                answer
            },
        )
    }

    @Test
    fun firstWorkerCheckQueriesEvenDuringTheFirstMinuteOfDeviceUptime() {
        for (uptime in listOf(0L, 1L, 59_999L)) {
            val fixture = Fixture().apply { now = uptime }
            assertTrue(fixture.supports())
            assertEquals(1, fixture.protocolReads)
            assertEquals(1, fixture.queries)
        }
    }

    @Test
    fun protocolsBeforeThreeDoNotCallTheFocusProvider() {
        for (protocol in listOf(-1, 0, 1, 2)) {
            val fixture = Fixture().apply { this.protocol = protocol }
            assertFalse(fixture.supports())
            assertEquals(1, fixture.protocolReads)
            assertEquals(0, fixture.queries)
            assertEquals(listOf("Xiaomi focus protocol unsupported (protocol=$protocol required=3)"), fixture.diagnostics)
        }
    }

    @Test
    fun protocolThreeAndNewerStillRequireAnAllowedProviderAnswer() {
        for (protocol in listOf(3, 4)) {
            for (allowed in listOf(false, true)) {
                val fixture = Fixture().apply { this.protocol = protocol; answer = allowed }
                assertEquals(allowed, fixture.supports())
                assertEquals(1, fixture.queries)
                val decision = if (allowed) "allowed" else "denied"
                assertEquals(listOf("Xiaomi focus permission query $decision"), fixture.diagnostics)
            }
        }
    }

    @Test
    fun allowedAndDeniedDecisionsAreCachedUntilTheExactExpiryBoundary() {
        for (allowed in listOf(false, true)) {
            val fixture = Fixture().apply { answer = allowed }
            assertEquals(allowed, fixture.supports())
            fixture.answer = !allowed
            fixture.now = 60_999L
            assertEquals(allowed, fixture.supports())
            assertEquals(1, fixture.queries)
            fixture.now = 61_000L
            assertEquals(!allowed, fixture.supports())
            assertEquals(2, fixture.protocolReads)
            assertEquals(2, fixture.queries)
        }
    }

    @Test
    fun freshEligibilityDistinguishesUnknownFromDenialAtTheExactExpiry() {
        for (allowed in listOf(false, true)) {
            val now = AtomicLong(1_000)
            val cache = XiaomiFocusPermissionCache(clock = { now.get() })
            assertNull(cache.current())
            assertEquals(allowed, cache.supports(false, { 3 }, { allowed }))
            assertEquals(allowed, cache.current())
            now.set(60_999)
            val sampled = cache.current()
            assertEquals(allowed, sampled)
            now.set(61_000)
            assertNull("expiry is unknown, never a cached denial or stale grant", cache.current())
            assertEquals("a sampled render decision is coherent across the expiry boundary", allowed, sampled)
        }
    }

    @Test
    fun expiredGrantStaysUnknownDuringDelayedRefreshAndResolvesAllowedOrDeniedOnce() {
        for (next in listOf(true, false)) {
            val now = AtomicLong(1_000)
            val cache = XiaomiFocusPermissionCache(clock = { now.get() })
            assertTrue(cache.supports(false, { 3 }, { true }))
            now.set(61_000)
            val entered = CountDownLatch(1)
            val release = CountDownLatch(1)
            val executor = Executors.newSingleThreadExecutor()
            try {
                val refreshed = executor.submit<Boolean> {
                    cache.supports(false, { 3 }) {
                        entered.countDown()
                        check(release.await(5, TimeUnit.SECONDS))
                        next
                    }
                }
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                repeat(3) { assertNull("publisher must retain its record while the worker waits", cache.current()) }
                now.set(66_000)
                release.countDown()
                assertEquals(next, refreshed.get(5, TimeUnit.SECONDS))
                assertEquals(next, cache.current())
                now.set(125_999)
                assertEquals(next, cache.current())
                now.set(126_000)
                assertNull(cache.current())
            } finally {
                release.countDown()
                executor.shutdownNow()
                assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
            }
        }
    }

    @Test
    fun coldMainThreadDoesNotReadSettingsOrCallTheProvider() {
        val fixture = Fixture()
        assertFalse(fixture.supports(mainThread = true))
        assertEquals(0, fixture.protocolReads)
        assertEquals(0, fixture.queries)
        assertTrue(fixture.diagnostics.isEmpty())
        assertTrue(fixture.supports())
        assertEquals(1, fixture.queries)
    }

    @Test
    fun mainThreadReusesFreshAllowedAndDeniedDecisionsButDoesNotRefreshExpiredOnes() {
        for (allowed in listOf(false, true)) {
            val fixture = Fixture().apply { answer = allowed }
            assertEquals(allowed, fixture.supports())
            fixture.now = 60_999L
            fixture.answer = !allowed
            assertEquals(allowed, fixture.supports(mainThread = true))
            fixture.now = 61_000L
            assertFalse(fixture.supports(mainThread = true))
            assertEquals(1, fixture.protocolReads)
            assertEquals(1, fixture.queries)
            assertEquals(!allowed, fixture.supports())
            assertEquals(2, fixture.queries)
        }
    }

    @Test
    fun protocolReadFailureFailsClosedWithoutQueryingTheProviderOrLoggingPrivateText() {
        val fixture = Fixture().apply { protocolFailure = SecurityException("private settings detail") }
        assertFalse(fixture.supports())
        assertEquals(0, fixture.queries)
        assertEquals(listOf("Xiaomi focus protocol query failed (SecurityException)"), fixture.diagnostics)
        assertFalse(fixture.supports(mainThread = true))
        assertEquals(1, fixture.protocolReads)
    }

    @Test
    fun missingProviderResultFailsClosedAndIsCached() {
        val fixture = Fixture().apply { answer = null }
        assertFalse(fixture.supports())
        assertEquals(listOf("Xiaomi focus permission query returned no result"), fixture.diagnostics)
        fixture.answer = true
        assertFalse(fixture.supports())
        assertEquals(1, fixture.queries)
        fixture.now = 61_000L
        assertTrue(fixture.supports())
        assertEquals(2, fixture.queries)
    }

    @Test
    fun providerFailureWithdrawsAnExpiredAllowedDecisionWithoutLoggingPrivateText() {
        val fixture = Fixture()
        assertTrue(fixture.supports())
        fixture.now = 61_000L
        fixture.queryFailure = IllegalArgumentException("private provider detail")
        assertFalse(fixture.supports())
        assertEquals(2, fixture.queries)
        assertEquals(
            listOf("Xiaomi focus permission query allowed", "Xiaomi focus permission query failed (IllegalArgumentException)"),
            fixture.diagnostics,
        )
        assertFalse(fixture.supports(mainThread = true))
        assertEquals(2, fixture.queries)
    }

    @Test
    fun cacheLifetimeStartsWhenTheQueryFinishes() {
        var now = 0L
        var queries = 0
        val cache = XiaomiFocusPermissionCache(clock = { now })
        fun supports(mainThread: Boolean = false) = cache.supports(mainThread, { 3 }) {
            queries++
            if (queries == 1) now = 5_000L
            true
        }
        assertTrue(supports())
        now = 64_999L
        assertTrue(supports(mainThread = true))
        now = 65_000L
        assertFalse(supports(mainThread = true))
        assertEquals(1, queries)
        assertTrue(supports())
        assertEquals(2, queries)
    }

    @Test
    fun aClockMovingBackwardDoesNotReuseAnAllowedDecision() {
        val fixture = Fixture()
        assertTrue(fixture.supports())
        fixture.now = 999L
        fixture.answer = false
        assertFalse(fixture.supports(mainThread = true))
        assertEquals(1, fixture.queries)
        assertFalse(fixture.supports())
        assertEquals(2, fixture.queries)
    }

    @Test
    fun concurrentWorkersShareOneQueryWhileTheMainThreadReturnsWithoutWaiting() {
        val executor = Executors.newFixedThreadPool(3)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val secondStarted = CountDownLatch(1)
        val queries = AtomicInteger()
        val protocolReads = AtomicInteger()
        val cache = XiaomiFocusPermissionCache(clock = { 10L })
        fun supports(mainThread: Boolean): Boolean = cache.supports(
            mainThread,
            loadProtocol = { protocolReads.incrementAndGet(); 3 },
            canShowFocus = {
                queries.incrementAndGet()
                entered.countDown()
                check(release.await(5, TimeUnit.SECONDS)) { "Test provider was not released" }
                true
            },
        )
        try {
            val first = executor.submit<Boolean> { supports(false) }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            val second = executor.submit<Boolean> { secondStarted.countDown(); supports(false) }
            assertTrue(secondStarted.await(5, TimeUnit.SECONDS))
            val mainThread = executor.submit<Boolean> { supports(true) }
            assertFalse(mainThread.get(1, TimeUnit.SECONDS))
            assertEquals(1, queries.get())
            release.countDown()
            assertTrue(first.get(5, TimeUnit.SECONDS))
            assertTrue(second.get(5, TimeUnit.SECONDS))
            assertTrue(supports(true))
            assertEquals(1, protocolReads.get())
            assertEquals(1, queries.get())
        } finally {
            release.countDown()
            executor.shutdownNow()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun payloadPreservesTheTemplateShapeTimeoutAndExactPictureKeys() {
        val payload = JSONObject(XiaomiFocusNotification.params("DSH Mobile", "2 running", "Fix login", summary = null))
        assertEquals(setOf("param_v2"), keys(payload))
        assertFalse(payload.has("ticker"))
        val v2 = payload.getJSONObject("param_v2")
        assertEquals(
            setOf(
                "protocol", "business", "enableFloat", "updatable", "ticker", "tickerPic",
                "aodTitle", "aodPic", "islandFirstFloat", "param_island",
            ),
            keys(v2),
        )
        assertEquals(1, v2.getInt("protocol"))
        assertEquals("dsh-mobile", v2.getString("business"))
        assertEquals("2 running", v2.getString("ticker"))
        assertFalse(v2.getBoolean("enableFloat"))
        assertTrue(v2.getBoolean("updatable"))
        assertFalse(v2.getBoolean("islandFirstFloat"))
        assertEquals("2 running", v2.getString("aodTitle"))
        val island = v2.getJSONObject("param_island")
        assertEquals(setOf("islandProperty", "islandOrder", "bigIslandArea", "smallIslandArea", "islandTimeout"), keys(island))
        assertEquals(1, island.getInt("islandProperty"))
        assertTrue(island.getBoolean("islandOrder"))
        assertEquals(3600, island.getInt("islandTimeout"))
        val big = island.getJSONObject("bigIslandArea")
        assertEquals(setOf("imageTextInfoLeft"), keys(big))
        val imageText = big.getJSONObject("imageTextInfoLeft")
        assertEquals(setOf("type", "picInfo", "textInfo"), keys(imageText))
        assertEquals(1, imageText.getInt("type"))
        val text = imageText.getJSONObject("textInfo")
        assertEquals(setOf("frontTitle", "title", "content", "useHighLight"), keys(text))
        assertEquals("DSH Mobile", text.getString("frontTitle"))
        assertEquals("2 running", text.getString("title"))
        assertEquals("Fix login", text.getString("content"))
        assertFalse(text.getBoolean("useHighLight"))
        assertEquals("miui.focus.param", XiaomiFocusNotification.PARAM_KEY)
        assertEquals("miui.focus.pics", XiaomiFocusNotification.PICTURES_KEY)
        assertEquals("miui.focus.pic_imageText", XiaomiFocusNotification.PICTURE_KEY)
        assertEquals(XiaomiFocusNotification.PICTURE_KEY, v2.getString("aodPic"))
        assertEquals(XiaomiFocusNotification.PICTURE_KEY, v2.getString("tickerPic"))
        val smallPicture = island.getJSONObject("smallIslandArea").getJSONObject("picInfo")
        for (picture in listOf(imageText.getJSONObject("picInfo"), smallPicture)) {
            assertEquals(setOf("type", "pic"), keys(picture))
            assertEquals(1, picture.getInt("type"))
            assertEquals(XiaomiFocusNotification.PICTURE_KEY, picture.getString("pic"))
        }
    }

    @Test
    fun payloadRoundTripsTextAndUsesTheShortTextWhenNoTaskTitleExists() {
        val short = "Waiting \"now\"\n😀"
        val appName = "DSH \\\"Mobile\""
        val payload = JSONObject(XiaomiFocusNotification.params(appName, short, null))
        val v2 = payload.getJSONObject("param_v2")
        val text = v2.getJSONObject("param_island").getJSONObject("bigIslandArea")
            .getJSONObject("imageTextInfoLeft").getJSONObject("textInfo")
        assertEquals(setOf("param_v2"), keys(payload))
        assertFalse(payload.has("ticker"))
        assertEquals(short, v2.getString("ticker"))
        assertEquals(short, v2.getString("aodTitle"))
        assertEquals(short, text.getString("title"))
        assertEquals(short, text.getString("content"))
        assertEquals(appName, text.getString("frontTitle"))
    }

    @Test
    fun summaryPayloadKeepsTheIconSeatWithAttentionAndCounts() {
        val summary = XiaomiFocusNotification.SummaryParts(attention = "?1 ✕2", counts = "3/4")
        val payload = JSONObject(XiaomiFocusNotification.params("DSH Mobile", "all counts", "Fix login", summary))
        val v2 = payload.getJSONObject("param_v2")
        val island = v2.getJSONObject("param_island")
        val big = island.getJSONObject("bigIslandArea")
        assertEquals(setOf("imageTextInfoLeft", "textInfo"), keys(big))
        val left = big.getJSONObject("imageTextInfoLeft")
        assertEquals(setOf("type", "picInfo", "textInfo"), keys(left))
        assertEquals(5, left.getInt("type"))
        val attention = left.getJSONObject("textInfo")
        assertEquals(setOf("title"), keys(attention))
        assertEquals(summary.attention, attention.getString("title"))
        val picture = left.getJSONObject("picInfo")
        assertEquals(setOf("type", "pic"), keys(picture))
        assertEquals(XiaomiFocusNotification.PICTURE_KEY, picture.getString("pic"))
        val counts = big.getJSONObject("textInfo")
        assertEquals(setOf("title"), keys(counts))
        assertEquals(summary.counts, counts.getString("title"))
        assertEquals("all counts", v2.getString("ticker"))
        assertEquals("all counts", v2.getString("aodTitle"))
        assertEquals(XiaomiFocusNotification.PICTURE_KEY, v2.getString("tickerPic"))
        assertEquals(XiaomiFocusNotification.PICTURE_KEY, v2.getString("aodPic"))
        assertEquals(
            picture.toString(),
            island.getJSONObject("smallIslandArea").getJSONObject("picInfo").toString(),
        )
    }

    @Test
    fun summaryPayloadSplitsRunningAndCompletedWithTheRunningMark() {
        val summary = XiaomiFocusNotification.SummaryParts(
            attention = "", counts = "▶2   ✓5", left = "2", right = "✓5", critical = "▶2   ✓5",
        )
        val v2 = JSONObject(XiaomiFocusNotification.params("DSH Mobile", "all counts", "Fix login", summary))
            .getJSONObject("param_v2")
        val island = v2.getJSONObject("param_island")
        val big = island.getJSONObject("bigIslandArea")
        assertEquals(setOf("imageTextInfoLeft", "textInfo"), keys(big))
        val left = big.getJSONObject("imageTextInfoLeft")
        assertEquals(setOf("type", "picInfo", "textInfo"), keys(left))
        assertEquals(5, left.getInt("type"))
        assertEquals("2", left.getJSONObject("textInfo").getString("title"))
        assertEquals("✓5", big.getJSONObject("textInfo").getString("title"))
        assertEquals("▶2   ✓5", summary.critical)
        assertFalse(XiaomiFocusNotification.usesWhaleArtwork(summary))
    }

    @Test
    fun notificationWhaleChoosesOriginalArtworkFromOnlyTheSystemNightBits() {
        for (type in listOf(Configuration.UI_MODE_TYPE_NORMAL, Configuration.UI_MODE_TYPE_CAR)) {
            assertEquals(
                R.drawable.ic_notification_whale_night,
                NotificationWhale.artworkResource(type or Configuration.UI_MODE_NIGHT_YES),
            )
            assertEquals(
                R.drawable.ic_notification_whale_day,
                NotificationWhale.artworkResource(type or Configuration.UI_MODE_NIGHT_NO),
            )
            assertEquals(R.drawable.ic_notification_whale_day, NotificationWhale.artworkResource(type))
        }
    }

    @Test
    fun notificationSmallIconKeepsTheCroppedOfficialWhaleAlphaAndLeavesTintToSystemUi() {
        assertCroppedOriginal("ic_notification_whale_small.png", "ic_launcher_whale_mono.png", alphaOnly = true)
        val drawable = File(resources(), "drawable/ic_task_notification.xml").readText()
        assertTrue(drawable.contains("@drawable/ic_notification_whale_small"))
        assertFalse(drawable.contains("android:tint"))
    }

    @Test
    fun notificationDayAndNightPicturesKeepTheExactOriginalArtWithoutLauncherMargins() {
        assertCroppedOriginal("ic_notification_whale_day.png", "ic_launcher_whale_dark.png")
        assertCroppedOriginal("ic_notification_whale_night.png", "ic_launcher_whale_white.png")
    }

    private fun assertCroppedOriginal(asset: String, original: String, alphaOnly: Boolean = false) {
        val source = ImageIO.read(File(resources(), "drawable-nodpi/$original"))
        val image = ImageIO.read(File(resources(), "drawable-nodpi/$asset"))
        val sourceBounds = alphaBounds(source)
        val bounds = alphaBounds(image)
        assertEquals(image.width, image.height)
        assertEquals(sourceBounds[2] - sourceBounds[0], bounds[2] - bounds[0])
        assertEquals(sourceBounds[3] - sourceBounds[1], bounds[3] - bounds[1])
        // The natural whale aspect ratio is retained, while the launcher's safe-zone margin is gone.
        assertTrue((bounds[2] - bounds[0]).toDouble() / image.width >= 0.95)
        assertTrue(bounds[0] > 0 && bounds[1] > 0)
        assertTrue(bounds[2] < image.width && bounds[3] < image.height)
        for (y in 0 until image.height) {
            for (x in 0 until image.width) {
                val inCrop = x >= bounds[0] && x < bounds[2] && y >= bounds[1] && y < bounds[3]
                val expected = if (inCrop) {
                    source.getRGB(x - bounds[0] + sourceBounds[0], y - bounds[1] + sourceBounds[1])
                } else 0
                val actual = image.getRGB(x, y)
                if (alphaOnly) {
                    assertEquals("$asset alpha at ($x,$y)", expected ushr 24, actual ushr 24)
                    if (actual ushr 24 > 0) assertEquals(0xFFFFFF, actual and 0xFFFFFF)
                } else {
                    assertEquals("$asset pixel at ($x,$y)", expected, actual)
                }
            }
        }
    }

    /** Exclusive right/bottom bounds, matching PNG cropping coordinates. */
    private fun alphaBounds(image: BufferedImage): IntArray {
        var left = image.width
        var top = image.height
        var right = 0
        var bottom = 0
        for (y in 0 until image.height) {
            for (x in 0 until image.width) {
                if (image.getRGB(x, y) ushr 24 == 0) continue
                left = minOf(left, x)
                top = minOf(top, y)
                right = maxOf(right, x + 1)
                bottom = maxOf(bottom, y + 1)
            }
        }
        assertTrue("Whale image must contain visible alpha", right > left && bottom > top)
        return intArrayOf(left, top, right, bottom)
    }

    private fun resources(): File = listOf(
        File("src/main/res"),
        File("apps/mobile/android/app/src/main/res"),
    ).first { it.isDirectory }

    private fun keys(value: JSONObject): Set<String> = value.keys().asSequence().toSet()
}
