package io.github.sayach.dshmobile

import android.app.Notification
import android.content.Context
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import org.json.JSONObject

/** Xiaomi focus eligibility and payload; authorization and rendering remain owned by HyperOS. */
internal object XiaomiFocusNotification {
    internal const val PARAM_KEY = "miui.focus.param"
    internal const val PICTURES_KEY = "miui.focus.pics"
    internal const val PICTURE_KEY = "miui.focus.pic_imageText"
    private const val PROTOCOL_SETTING = "notification_focus_protocol"
    private const val PROVIDER = "content://miui.statusbar.notification.public"
    private const val CAN_SHOW_FOCUS = "canShowFocus"
    private const val LOG_TAG = "DshMobileBg"

    internal data class SummaryParts(
        val attention: String,
        val counts: String,
        /** Left text of the expanded island; A follows its icon with the in-progress count. */
        val left: String = attention,
        /** Right text of the expanded island; completed at the right edge. */
        val right: String = counts,
        /** One-line AOSP short critical text, A then B. */
        val critical: String = listOf(left, right).filter { it.isNotEmpty() }.joinToString("   "),
    )

    private val permissionCache = XiaomiFocusPermissionCache(
        clock = { SystemClock.elapsedRealtime() },
        diagnostic = { Log.i(LOG_TAG, it) },
    )

    /** null is an expired/unknown decision, not a fresh denial. Never queries or waits. */
    fun cachedEligibility(): Boolean? = permissionCache.current()

    /** Main-thread callers may reuse a fresh decision, but never query the provider or wait for it. */
    fun supports(context: Context): Boolean = permissionCache.supports(
        isMainThread = Looper.myLooper() == Looper.getMainLooper(),
        loadProtocol = { Settings.System.getInt(context.contentResolver, PROTOCOL_SETTING, 0) },
        canShowFocus = {
            val input = Bundle().apply { putString("package", context.packageName) }
            val result = context.contentResolver.call(Uri.parse(PROVIDER), CAN_SHOW_FOCUS, null, input)
            if (result == null || !result.containsKey(CAN_SHOW_FOCUS)) null
            else result.getBoolean(CAN_SHOW_FOCUS, false)
        },
    )

    /** Attach only the existing template payload; success is not a SystemUI display receipt. */
    fun attach(
        context: Context, notification: Notification, short: String, top: String?,
        summary: SummaryParts? = null,
    ): Boolean =
        try {
            val params = params(context.getString(R.string.app_name), short, top, summary)
            // Prepare a copy first so payload/icon failures leave the original extras intact.
            val extras = Bundle(notification.extras ?: Bundle()).apply {
                putBundle(PICTURES_KEY, Bundle().apply {
                    // A region always carries an icon. A task summary uses the running
                    // mark, so neither the island nor the capsule falls back to the
                    // desktop whale; records without a summary keep the whale.
                    putParcelable(PICTURE_KEY, if (usesWhaleArtwork(summary)) {
                        NotificationWhale.icon(context)
                    } else {
                        Icon.createWithResource(context, R.drawable.ic_island_running)
                    })
                })
                putString(PARAM_KEY, params)
            }
            notification.extras = extras
            true
        } catch (error: Exception) {
            // Exception messages can contain notification text; record only the failure type.
            Log.w(LOG_TAG, "Xiaomi focus attachment failed (${error.javaClass.simpleName})")
            false
        }

    /** Pure JSON builder for the documented param_v2 template, independent of Android services. */
    internal fun params(
        appName: String, short: String, top: String?, summary: SummaryParts? = null,
    ): String {
        val picInfo = JSONObject().put("type", 1).put("pic", PICTURE_KEY)
        val bigIslandArea = if (summary == null) {
            val textInfo = JSONObject()
                .put("frontTitle", appName)
                .put("title", short)
                .put("content", top ?: short)
                .put("useHighLight", false)
            JSONObject().put(
                "imageTextInfoLeft",
                JSONObject().put("type", 1).put("picInfo", picInfo).put("textInfo", textInfo),
            )
        } else {
            // A is a "image + text" component only (template library type 5 is the
            // minimal icon + number shape), so in-progress text must follow an icon.
            val left = JSONObject().put("type", 5)
                .put("picInfo", picInfo)
                .put("textInfo", JSONObject().put("title", summary.left))
            JSONObject()
                .put("imageTextInfoLeft", left)
                .put("textInfo", JSONObject().put("title", summary.right))
        }
        val paramIsland = JSONObject()
            .put("islandProperty", 1)
            .put("islandOrder", true)
            .put("bigIslandArea", bigIslandArea)
            .put("smallIslandArea", JSONObject().put("picInfo", picInfo))
            .put("islandTimeout", 3600)
        val paramV2 = JSONObject()
            .put("protocol", 1)
            .put("business", "dsh-mobile")
            .put("enableFloat", false)
            .put("updatable", true)
            .put("ticker", short)
            .put("tickerPic", PICTURE_KEY)
            .put("aodTitle", short)
            .put("aodPic", PICTURE_KEY)
            .put("islandFirstFloat", false)
            .put("param_island", paramIsland)
        return JSONObject().put("param_v2", paramV2).toString()
    }

    /**
     * Records without a task summary keep the whale; a task summary supplies the
     * running mark instead, so HyperOS has no reason to fall back to the App icon.
     */
    internal fun usesWhaleArtwork(summary: SummaryParts?): Boolean = summary == null
}

/** One coherent permission decision, shared by polling/service workers and read without a UI lock. */
internal class XiaomiFocusPermissionCache(
    private val clock: () -> Long,
    private val diagnostic: (String) -> Unit = {},
) {
    private data class Snapshot(val checkedAt: Long, val allowed: Boolean) {
        fun isFresh(now: Long): Boolean = now >= checkedAt && now - checkedAt < CACHE_MS
    }

    // A missing snapshot is distinct from a denial checked at uptime zero.
    @Volatile private var snapshot: Snapshot? = null
    private val queryLock = Any()

    fun current(): Boolean? = snapshot?.takeIf { it.isFresh(clock()) }?.allowed

    fun supports(
        isMainThread: Boolean,
        loadProtocol: () -> Int,
        canShowFocus: () -> Boolean?,
    ): Boolean {
        val cached = snapshot
        if (cached != null && cached.isFresh(clock())) return cached.allowed
        if (isMainThread) return false
        // Only workers reach this lock. Recheck after waiting so concurrent workers share one query.
        synchronized(queryLock) {
            val latest = snapshot
            if (latest != null && latest.isFresh(clock())) return latest.allowed
            val allowed = query(loadProtocol, canShowFocus)
            snapshot = Snapshot(clock(), allowed)
            return allowed
        }
    }

    private fun query(loadProtocol: () -> Int, canShowFocus: () -> Boolean?): Boolean {
        val protocol = try {
            loadProtocol()
        } catch (error: Exception) {
            diagnostic("Xiaomi focus protocol query failed (${error.javaClass.simpleName})")
            return false
        }
        if (protocol < MIN_ISLAND_PROTOCOL) {
            diagnostic("Xiaomi focus protocol unsupported (protocol=$protocol required=$MIN_ISLAND_PROTOCOL)")
            return false
        }
        val allowed = try {
            canShowFocus()
        } catch (error: Exception) {
            diagnostic("Xiaomi focus permission query failed (${error.javaClass.simpleName})")
            return false
        }
        when (allowed) {
            null -> diagnostic("Xiaomi focus permission query returned no result")
            false -> diagnostic("Xiaomi focus permission query denied")
            true -> diagnostic("Xiaomi focus permission query allowed")
        }
        return allowed == true
    }

    private companion object {
        const val CACHE_MS = 60_000L
        const val MIN_ISLAND_PROTOCOL = 3
    }
}
