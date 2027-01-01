package io.github.sayach.dshmobile

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.Base64
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Exact-origin, main-frame Android capability channel. The page receives an
 * androidx.webkit WebMessage endpoint; no Java object methods are exposed.
 *
 * Security regression markers intentionally retained for the release checker:
 * addJavascriptInterface and @JavascriptInterface must never be used here.
 */
internal class NativeBridge(
    private val activity: Activity,
    private val webView: WebView,
    private val origin: GatewayOrigin,
    restoredState: Bundle? = null,
    private val activeOwner: () -> Boolean = { true },
    private val sourceDeviceKey: String? = null,
) {
    private data class Pending(
        val action: String,
        val replyProxy: JavaScriptReplyProxy,
        val documentGeneration: Int,
    )

    /** Restored operations have no surviving JavaScript caller and are cleanup-only tombstones. */
    private data class RestoredOperation(
        val requestId: String,
        val action: String,
        val processing: Boolean,
        val cameraFile: File?,
        val cameraUri: Uri?,
        val deadlineMillis: Long,
    ) {
        val disposition = RestoredOperationDisposition.CLEANUP_ONLY
    }

    private data class ActivityResultTarget(
        val requestId: String,
        val action: String,
        val cameraFile: File?,
        val cameraUri: Uri?,
        val resultUri: Uri?,
        val deadlineMillis: Long,
    )

    /**
     * One staged save whose `ACTION_CREATE_DOCUMENT` chooser is open. `requestId` is null once the
     * save was recovered after Activity recreation: the JavaScript caller is gone, so the write
     * completes without a reply instead of failing.
     */
    private data class SaveInFlight(
        val requestId: String?,
        val transfer: ViewerShareStore.Transfer?,
        val pending: ViewerSaveStore.Pending,
        val activityToken: String? = null,
        val notifyDownloadResult: Boolean = false,
    )

    private data class TimedOutOperation(
        val pending: Pending?,
        val cameraFile: File?,
        val cameraUris: List<Uri>,
        val pickerUri: Uri?,
    )

    private data class DisposedTemporaryResources(
        val cameraFiles: List<File>,
        val cameraUris: List<Uri>,
        val pickerUri: Uri?,
    )

    private class PayloadTooLargeException : Exception()

    private class OwnedByteArrayOutputStream(capacity: Int) : ByteArrayOutputStream(capacity) {
        fun takeBytes(): ByteArray = if (count == buf.size) buf else buf.copyOf(count)
    }

    fun hasPendingTransferBlockers(): Boolean = synchronized(requestLock) {
        pending.keys().isNotEmpty() || activityRequestId != null || processingTarget != null || restoredOperation != null
    }

    private val pending = PendingRequestRegistry<Pending>(MAX_PENDING)
    private val requestLock = Any()
    private val ioExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val timeoutHandler = Handler(Looper.getMainLooper())
    private var activityRequestId: String? = null
    private var activityDeadlineRequestId: String? = null
    private var activityDeadlineMillis: Long? = null
    private var activityTimeoutRunnable: Runnable? = null
    private var cameraOutputFile: File? = null
    private var cameraOutputUri: Uri? = null
    private var processingTarget: ActivityResultTarget? = null
    private var restoredOperation: RestoredOperation? = null
    private val cameraCleanupOwnership = CameraCleanupOwnership<File>()
    private val pickerGrantOwnership = TemporaryGrantOwnership<Uri>()
    private val viewerShareStore = ViewerShareStore(
        activity.filesDir,
        { SystemClock.elapsedRealtime() },
        { java.util.UUID.randomUUID().toString() },
        { System.currentTimeMillis() },
    )
    private val viewerTransfers = HashMap<String, ViewerShareStore.Transfer>()
    // Saving reuses the viewer-share transfer rules under its own staging root: the two channels
    // never share a directory, a quota ledger or a sweep.
    private val viewerSaveStore = ViewerSaveStore(
        File(activity.filesDir, SAVE_STAGING_DIRECTORY),
        { SystemClock.elapsedRealtime() },
        { System.currentTimeMillis() },
        { java.util.UUID.randomUUID().toString() },
    )
    private val viewerSaveTransfers = HashMap<String, ViewerShareStore.Transfer>()
    private val pendingBlobTokens = HashSet<String>()
    @Volatile private var saveInFlight: SaveInFlight? = null
    @Volatile private var installed = false
    private val available: Boolean get() = installed && activeOwner()
    @Volatile private var documentGeneration = 0
    @Volatile private var preservingForConfiguration = false
    private var keyboardState = NativeKeyboardState(false, false)
    private var keyboardSubscriber: JavaScriptReplyProxy? = null

    init {
        restoreState(restoredState)
        // The destination picker outlives this Activity. Its staged bytes are named by an on-disk
        // record, so the recreated bridge can still write the document the user picks.
        viewerSaveStore.restored()?.let { saveInFlight = SaveInFlight(null, null, it) }
        val activeCameraFile = cameraOutputFile ?: processingTarget?.cameraFile ?: restoredOperation?.cameraFile
        ioExecutor.execute {
            val now = System.currentTimeMillis()
            File(activity.cacheDir, CAMERA_CACHE_DIRECTORY).listFiles()?.forEach { file ->
                if (NativeBridgePolicy.isStaleCameraOrphan(file, activeCameraFile, now)) file.delete()
            }
        }
    }

    /** Directional page-scroll observer set by the shell; reports "up" or "down". */
    var onScrollDirection: ((direction: String) -> Unit)? = null

    /** Opaque DSH base background reported after theme resolution. */
    var onPageBackgroundColor: ((color: Int, drawer: StatusBarDrawer?) -> Unit)? = null

    /** Called when the authenticated Host revokes this device's credential. */
    var onDeviceRevoked: (() -> Unit)? = null

    /** Called by the WebView settings action to return to the native device list. */
    var onSwitchComputer: (() -> Unit)? = null

    /** Called by DSH General settings to show the Android notification permission UI. */
    var onOpenTaskNotificationSettings: (() -> Unit)? = null

    /** Read or update the opt-in foreground background-notification stream. */
    var onGetBackgroundNotifications: (() -> Boolean)? = null
    var onSetBackgroundNotifications: ((Boolean) -> Boolean)? = null

    /**
     * Optional richer status for `notification.background.get`: enabled, connected, last event
     * timestamp and a bounded failure code. When absent the bridge keeps the legacy boolean shape.
     */
    var onGetBackgroundNotificationStatus: (() -> JSONObject)? = null

    /** App-local base page scale read by the paired page's General settings. */
    var onGetDisplayScale: (() -> Int)? = null

    /** Apply a validated page scale to the current paired WebView without navigation. */
    var onSetDisplayScale: ((percent: Int) -> Unit)? = null

    /** Notifies the shell when a same-origin `blob:` export save fails on the page side. */
    var onBlobDownloadFailed: (() -> Unit)? = null

    /** Notifies the shell when a native-initiated `data:` save completes or fails. */
    var onExternalSaveResult: ((success: Boolean) -> Unit)? = null

    /**
     * Mint a fresh session from the stored device credential.
     *
     * The device credential lives here, in the app - not in the WebView, whose
     * session dies whenever the host restarts. The page asks for a new session
     * through `auth.renew`; the activity renews natively and installs the
     * resulting cookies, so a running page recovers without a reload.
     */
    var onRenewSession: ((requestId: String, isCurrent: () -> Boolean, callback: (Boolean, String?) -> Unit) -> Unit)? = null

    /** Withdraw only the native renewal matching the page's pending request ID. */
    var onCancelRenewSession: ((requestId: String) -> Unit)? = null

    /** Install the origin-scoped WebMessage channel and page-side Promise adapter. */
    fun install(): Boolean {
        if (installed) return true
        val restored = synchronized(requestLock) { restoredOperation }
        if (restored?.processing == true) cleanupRestoredOperation(restored)
        else restored?.let { scheduleActivityTimeout(it.requestId, it.deadlineMillis) }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return false
        WebViewCompat.addWebMessageListener(
            webView,
            JS_OBJECT_NAME,
            setOf(origin.serialized),
            object : WebViewCompat.WebMessageListener {
                override fun onPostMessage(
                    view: WebView,
                    message: WebMessageCompat,
                    sourceOrigin: Uri,
                    isMainFrame: Boolean,
                    replyProxy: JavaScriptReplyProxy,
                ) {
                    if (!available || view !== webView) return
                    if (!NativeBridgePolicy.isTrustedMessage(origin, sourceOrigin.toString(), isMainFrame)) return
                    handleMessage(message.data, replyProxy)
                }
            },
        )
        installed = true
        injectPage()
        return true
    }

    /** A new page must subscribe again; the last insets state remains available for its first reply. */
    fun onTopLevelNavigation(url: String) {
        documentGeneration += 1
        keyboardSubscriber = null
        cancelIncompleteViewerTransfers()
        cancelIncompleteSaveTransfers()
        if (!GatewayUrlPolicy.isSameOrigin(origin, url)) return
    }

    /** (Re)inject the adapter only into the configured exact-origin top-level page. */
    fun injectPage() {
        webView.post {
            if (!available || !GatewayUrlPolicy.isSameOrigin(origin, webView.url ?: origin.serialized)) return@post
            keyboardSubscriber = null
            runCatching { webView.evaluateJavascript(pageAdapterScript(), null) }
        }
    }

    /** Publish only changed native keyboard state to the authenticated top-level page. */
    fun updateKeyboardState(state: NativeKeyboardState) {
        if (keyboardState == state) return
        keyboardState = state
        publishKeyboardState()
    }

    private fun publishKeyboardState() {
        val subscriber = keyboardSubscriber ?: return
        val state = keyboardState
        val message = JSONObject().apply {
            put("event", "keyboard.state")
            put("imeVisible", state.imeVisible)
            put("noHardwareKeyboard", state.noHardwareKeyboard)
        }.toString()
        webView.post {
            if (available && !preservingForConfiguration && keyboardSubscriber === subscriber) {
                runCatching { subscriber.postMessage(message) }
            }
        }
    }

    /** Persist one cleanup obligation; a recreated page never inherits the destroyed JS caller. */
    fun saveState(): Bundle? = synchronized(requestLock) { stateBundleLocked(markSnapshot = true) }

    /**
     * Freeze the old owner at the actual configuration handoff and return its latest
     * state. This non-configuration snapshot supersedes the earlier saved-state copy.
     */
    fun handoffForConfiguration(): Bundle? {
        val (state, pickerUri) = synchronized(requestLock) {
            preservingForConfiguration = true
            val snapshot = stateBundleLocked(markSnapshot = true) ?: cameraCleanupOwnership.takeDeferredForHandoff()?.let { file ->
                operationStateBundle(
                    requestId = RESTORED_CLEANUP_REQUEST_ID,
                    action = "camera.capture",
                    processing = true,
                    cameraFile = file,
                    cameraUri = null,
                    deadlineMillis = System.currentTimeMillis(),
                )
            }
            cancelActivityTimeoutLocked()
            snapshot to pickerGrantOwnership.releaseAny()
        }
        revokePickerGrant(pickerUri)
        ioExecutor.shutdownNow()
        return state
    }

    private fun stateBundleLocked(markSnapshot: Boolean): Bundle? {
        restoredOperation?.let { restored ->
            return operationStateBundle(
                restored.requestId,
                restored.action,
                restored.processing,
                restored.cameraFile,
                restored.cameraUri,
                restored.deadlineMillis,
            )
        }
        val activeId = activityRequestId
        val processing = processingTarget
        if (activeId == null && processing == null) return null
        val requestId = activeId ?: processing!!.requestId
        val action = pending[requestId]?.action ?: processing?.action ?: return null
        if (markSnapshot) cameraCleanupOwnership.markSnapshotExported()
        return operationStateBundle(
            requestId,
            action,
            processing != null,
            cameraOutputFile ?: processing?.cameraFile,
            cameraOutputUri ?: processing?.cameraUri,
            processing?.deadlineMillis
                ?: activityDeadlineMillis
                ?: NativeBridgePolicy.resolveActivityDeadline(0L, System.currentTimeMillis()),
        )
    }

    /** Release snapshot deletion deferral when this same Activity survives and resumes. */
    fun onHostResumed() {
        val cleanup = synchronized(requestLock) { cameraCleanupOwnership.onHostResumed() }
        cleanup?.delete()
    }

    /**
     * Reject normal disposal, but preserve an active external capture/grant across
     * a configuration recreation. A final disposal always revokes and deletes it.
     */
    fun dispose(changingConfigurations: Boolean = false) {
        installed = false
        keyboardSubscriber = null
        keyboardState = NativeKeyboardState(false, false)
        // onSaveInstanceState transfers any camera path before config teardown;
        // therefore config disposal must never let this old Activity reclaim deletion.
        preservingForConfiguration = changingConfigurations
        cancelIncompleteViewerTransfers()
        // A recreated Activity inherits the open destination picker; a final disposal owns the
        // staged bytes, because no result can consume them any more.
        if (changingConfigurations) cancelIncompleteSaveTransfers() else discardAllSaveTransfers()
        runCatching {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebViewCompat.removeWebMessageListener(webView, JS_OBJECT_NAME)
            }
        }
        onPageBackgroundColor = null
        onScrollDirection = null
        onDeviceRevoked = null
        onRenewSession = null
        onCancelRenewSession = null
        onBlobDownloadFailed = null
        onExternalSaveResult = null
        synchronized(requestLock) { pendingBlobTokens.clear() }

        val temporaryResources = synchronized(requestLock) {
            cancelActivityTimeoutLocked()
            activityDeadlineRequestId = null
            activityDeadlineMillis = null
            val preservedId = if (preservingForConfiguration) {
                activityRequestId ?: processingTarget?.requestId ?: restoredOperation?.requestId
            } else null
            pending.keys().filter { it != preservedId }.forEach { pending.remove(it) }
            if (preservingForConfiguration) {
                DisposedTemporaryResources(
                    cameraCleanupOwnership.onDispose(null, true),
                    emptyList(),
                    pickerGrantOwnership.releaseAny(),
                )
            } else {
                pending.clear()
                activityRequestId = null
                val processing = processingTarget
                val restored = restoredOperation
                processingTarget = null
                restoredOperation = null
                val activeFile = cameraOutputFile ?: processing?.cameraFile ?: restored?.cameraFile
                val uris = listOfNotNull(cameraOutputUri, processing?.cameraUri, restored?.cameraUri).distinct()
                cameraOutputFile = null
                cameraOutputUri = null
                DisposedTemporaryResources(
                    cameraCleanupOwnership.onDispose(activeFile, false),
                    uris,
                    pickerGrantOwnership.releaseAny(),
                )
            }
        }
        temporaryResources.cameraUris.forEach(::revokeCameraGrant)
        revokePickerGrant(temporaryResources.pickerUri)
        temporaryResources.cameraFiles.forEach { it.delete() }
        ioExecutor.shutdownNow()
    }

    /** Forward Activity Result callbacks for bridge-owned system pickers. */
    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (!isBridgeRequestCode(requestCode)) return false
        // The save destination is resolved from the staged bytes, never from this Activity's page:
        // after a recreation the result still writes the document the user picked.
        if (requestCode == SAVE_REQUEST) {
            if (!preservingForConfiguration) completeSave(resultCode, data?.data)
            return true
        }
        val pickerResultUri = data?.data.takeIf { requestCode == FILE_REQUEST }
        if (preservingForConfiguration) {
            revokePickerGrant(pickerResultUri)
            return true
        }
        takeRestoredOperation(requestCode)?.let { restored ->
            revokePickerGrant(pickerResultUri)
            cleanupRestoredOperation(restored)
            return true
        }
        val target = takeActivityResult(requestCode, data?.data)
        if (target == null) {
            revokePickerGrant(pickerResultUri)
            return true
        }
        revokeCameraGrant(target.cameraUri)
        if (resultCode != Activity.RESULT_OK) {
            revokePickerGrant(takePickerGrant(target))
            finishPending(
                target.requestId,
                errorJson("cancelled", "operation cancelled", target.requestId),
                target.cameraFile,
            )
            return true
        }
        queueResultRead(target)
        return true
    }

    /** Continue a bridge-owned camera request after Android runtime permission. */
    fun onRequestPermissionsResult(requestCode: Int, grantResults: IntArray): Boolean {
        if (requestCode != CAMERA_PERMISSION_REQUEST) return false
        if (preservingForConfiguration) return true
        synchronized(requestLock) {
            restoredOperation?.takeIf { it.action == "camera.capture" && it.cameraFile == null }
                ?.also { restoredOperation = null }
        }?.let {
            cleanupRestoredOperation(it)
            return true
        }
        val requestId = synchronized(requestLock) {
            activityRequestId?.takeIf { pending[it]?.action == "camera.capture" }
        } ?: return true
        if (grantResults.firstOrNull() != PackageManager.PERMISSION_GRANTED) {
            synchronized(requestLock) { activityRequestId = null }
            finishPending(requestId, errorJson("permission_denied", "camera permission was denied", requestId))
            return true
        }
        activity.runOnUiThread {
            try {
                startCameraCapture()
            } catch (_: Exception) {
                failLaunch(requestId, "camera.capture")
            }
        }
        return true
    }

    private fun handleMessage(raw: String?, replyProxy: JavaScriptReplyProxy) {
        if (raw == null || !NativeBridgePolicy.isMessageWithinLimit(raw, MAX_MESSAGE_BYTES)) {
            postDirectReply(replyProxy, errorJson("bad_message", "message exceeds the bridge limit", ""))
            return
        }
        val parsed = try {
            JSONObject(raw)
        } catch (_: Exception) {
            postDirectReply(replyProxy, errorJson("bad_message", "message is invalid", ""))
            return
        }
        if (parsed.optInt("version", 0) != 1) {
            postDirectReply(replyProxy, errorJson("bad_message", "unsupported version", ""))
            return
        }
        if (parsed.has("event")) {
            handlePageEvent(parsed, replyProxy)
            return
        }

        val requestId = parsed.optString("requestId", "")
        val action = parsed.optString("action", "")
        if (requestId.isBlank() || requestId.length > MAX_REQUEST_ID_CHARS || action.isBlank()) {
            postDirectReply(replyProxy, errorJson("bad_message", "message is invalid", requestId))
            return
        }
        if (!pending.reserve(requestId, Pending(action, replyProxy, documentGeneration))) {
            postDirectReply(replyProxy, errorJson("bad_message", "duplicate request or bridge is busy", requestId))
            return
        }

        val input = parsed.optJSONObject("input") ?: JSONObject()
        try {
            when (action) {
                "auth.renew" -> activity.runOnUiThread {
                    val renew = onRenewSession
                    val expectedDocument = pending[requestId]?.documentGeneration
                    val isCurrent = {
                        available && !preservingForConfiguration && expectedDocument == documentGeneration
                            && pending[requestId]?.action == "auth.renew"
                    }
                    if (renew == null || !isCurrent()) {
                        finishPending(requestId, errorJson("unavailable", "renew is unavailable", requestId))
                    } else {
                        try {
                            renew(requestId, isCurrent) { renewed, reason ->
                                finishPending(requestId,
                                    if (renewed) successJson(requestId, JSONObject().put("renewed", true))
                                    else errorJson(reason ?: "failed", "session renewal did not complete", requestId))
                            }
                        } catch (_: Exception) {
                            finishPending(requestId, errorJson("unavailable", "renew is unavailable", requestId))
                        }
                    }
                }
                "files.pick" -> startActivityPending(requestId, action) { startFilePicker(input) }
                "camera.capture" -> startActivityPending(requestId, action) { startCamera() }
                "share" -> activity.runOnUiThread {
                    try {
                        activity.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).apply {
                            type = "text/plain"
                            putExtra(Intent.EXTRA_TEXT, input.optString("text", ""))
                        }, activity.getString(R.string.share)))
                        finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
                    } catch (_: Exception) {
                        finishPending(requestId, errorJson("failed", "native operation failed", requestId))
                    }
                }
                "clipboard.read" -> startClipboardRead(requestId)
                "clipboard.write" -> startClipboardWrite(requestId, input.optString("text", ""))
                "files.share.begin" -> activity.runOnUiThread { beginViewerShare(requestId, input) }
                "files.share.append" -> activity.runOnUiThread { appendViewerShare(requestId, input) }
                "files.share.finish" -> activity.runOnUiThread { finishViewerShare(requestId, input) }
                "files.share.cancel" -> activity.runOnUiThread { cancelViewerShare(requestId, input) }
                "files.save.begin" -> activity.runOnUiThread { beginViewerSave(requestId, input) }
                "files.save.append" -> activity.runOnUiThread { appendViewerSave(requestId, input) }
                "files.save.finish" -> activity.runOnUiThread { finishViewerSave(requestId, input) }
                "files.save.cancel" -> activity.runOnUiThread { cancelViewerSave(requestId, input) }
                "notification.notify" -> startTaskNotification(requestId, input)
                "notification.settings" -> activity.runOnUiThread {
                    val callback = onOpenTaskNotificationSettings
                    if (!available || preservingForConfiguration || callback == null) {
                        finishPending(requestId, errorJson("unavailable", "notification settings are unavailable", requestId))
                    } else {
                        try {
                            callback.invoke()
                            finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
                        } catch (_: Exception) {
                            finishPending(requestId, errorJson("failed", "notification settings could not open", requestId))
                        }
                    }
                }
                "notification.background.get" -> activity.runOnUiThread {
                    val callback = onGetBackgroundNotifications
                    val status = onGetBackgroundNotificationStatus
                    if (!available || preservingForConfiguration || callback == null) {
                        finishPending(requestId, errorJson("unavailable", "background notifications are unavailable", requestId))
                    } else {
                        val payload = status?.invoke() ?: JSONObject().put("enabled", callback.invoke())
                        finishPending(requestId, successJson(requestId, payload))
                    }
                }
                "notification.background.set" -> activity.runOnUiThread {
                    val callback = onSetBackgroundNotifications
                    if (!available || preservingForConfiguration || callback == null) {
                        finishPending(requestId, errorJson("unavailable", "background notifications are unavailable", requestId))
                    } else {
                        val enabled = input.optBoolean("enabled", false)
                        if (callback.invoke(enabled)) {
                            finishPending(requestId, successJson(requestId, JSONObject().put("enabled", enabled)))
                        } else {
                            finishPending(requestId, errorJson("unavailable", "the active paired computer cannot use background notifications", requestId))
                        }
                    }
                }
                "mobile.display-scale.get", "mobile.display-scale.set" -> activity.runOnUiThread {
                    val getScale = onGetDisplayScale
                    val setScale = onSetDisplayScale
                    if (!available || preservingForConfiguration || getScale == null || setScale == null) {
                        finishPending(requestId, errorJson("unavailable", "display scale is unavailable", requestId))
                    } else {
                        val requested = (input.opt("percent") as? Number)?.toDouble() ?: Double.NaN
                        if (action == "mobile.display-scale.set" && !NativeDisplayScalePolicy.isValid(requested)) {
                            finishPending(requestId, errorJson("bad_message", "display scale must be an integer from 80 to 125", requestId))
                        } else {
                            try {
                                if (action == "mobile.display-scale.set") setScale.invoke(requested.toInt())
                                finishPending(requestId, successJson(requestId, JSONObject()
                                    .put("percent", getScale.invoke())
                                    .put("minPercent", NativeDisplayScalePolicy.MIN_PERCENT)
                                    .put("maxPercent", NativeDisplayScalePolicy.MAX_PERCENT)))
                            } catch (_: Exception) {
                                finishPending(requestId, errorJson("failed", "display scale could not change", requestId))
                            }
                        }
                    }
                }
                "mobile.switch-computer" -> activity.runOnUiThread {
                    val callback = onSwitchComputer
                    if (!available || preservingForConfiguration || callback == null) {
                        finishPending(requestId, errorJson("unavailable", "device switching is unavailable", requestId))
                    } else {
                        finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
                        callback.invoke()
                    }
                }
                "device.revoked" -> {
                    activity.runOnUiThread { if (available) onDeviceRevoked?.invoke() }
                    finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
                }
                else -> finishPending(requestId, errorJson("unsupported", "native capability is unavailable", requestId))
            }
        } catch (_: Exception) {
            finishPending(requestId, errorJson("failed", "native operation failed", requestId))
        }
    }

    private fun handlePageEvent(message: JSONObject, replyProxy: JavaScriptReplyProxy) {
        when (message.optString("event")) {
            "auth.renew.cancel" -> {
                val requestId = message.optString("requestId")
                if (requestId.isBlank() || requestId.length > MAX_REQUEST_ID_CHARS) return
                activity.runOnUiThread {
                    if (pending[requestId]?.action == "auth.renew") {
                        onCancelRenewSession?.invoke(requestId)
                        finishPending(requestId, errorJson("cancelled", "session renewal was cancelled", requestId))
                    }
                }
            }
            "keyboard.subscribe" -> activity.runOnUiThread {
                if (available && !preservingForConfiguration) {
                    keyboardSubscriber = replyProxy
                    publishKeyboardState()
                }
            }
            "page.scroll" -> {
                val direction = message.optString("direction")
                if (direction == "up" || direction == "down") {
                    activity.runOnUiThread { if (available) onScrollDirection?.invoke(direction) }
                }
            }
            "page.background" -> {
                val red = message.optInt("red", -1)
                val green = message.optInt("green", -1)
                val blue = message.optInt("blue", -1)
                if (red in 0..255 && green in 0..255 && blue in 0..255) {
                    val color = Color.rgb(red, green, blue)
                    val fraction = message.optDouble("drawerFraction", 0.0).toFloat()
                    val leftFraction = message.optDouble("drawerLeftFraction", 0.0)
                        .takeIf { it.isFinite() }?.toFloat()?.coerceIn(0f, 1f) ?: 0f
                    val drawer = if (fraction > 0f && fraction <= 1f) {
                        StatusBarDrawer(
                            message.optInt("drawerColor", color) or 0xff000000.toInt(),
                            fraction,
                            message.optInt("scrimColor", color) or 0xff000000.toInt(),
                            leftFraction,
                        )
                    } else null
                    val generation = documentGeneration
                    activity.runOnUiThread {
                        if (available && generation == documentGeneration) onPageBackgroundColor?.invoke(color, drawer)
                    }
                }
            }
            "files.save.blob_error" -> {
                val token = message.optString("token")
                val accepted = synchronized(requestLock) { token.isNotEmpty() && pendingBlobTokens.remove(token) }
                if (accepted) {
                    activity.runOnUiThread { if (available) onBlobDownloadFailed?.invoke() }
                }
            }
        }
    }

    private fun startActivityPending(requestId: String, action: String, launch: () -> Unit) {
        synchronized(requestLock) {
            if (activityRequestId != null || processingTarget != null) {
                finishPending(requestId, errorJson("busy", "another native interaction is active", requestId))
                return
            }
            activityRequestId = requestId
            scheduleActivityTimeoutLocked(
                requestId,
                NativeBridgePolicy.resolveActivityDeadline(0L, System.currentTimeMillis()),
            )
        }
        activity.runOnUiThread {
            try {
                if (!available || preservingForConfiguration) throw IllegalStateException("bridge unavailable")
                launch()
            } catch (_: Exception) {
                failLaunch(requestId, action)
            }
        }
    }

    private fun scheduleActivityTimeout(requestId: String, deadlineMillis: Long) {
        synchronized(requestLock) { scheduleActivityTimeoutLocked(requestId, deadlineMillis) }
    }

    private fun scheduleActivityTimeoutLocked(requestId: String, deadlineMillis: Long) {
        cancelActivityTimeoutLocked()
        activityDeadlineRequestId = requestId
        activityDeadlineMillis = deadlineMillis
        val task = Runnable { timeoutActivityOperation(requestId) }
        activityTimeoutRunnable = task
        timeoutHandler.postDelayed(
            task,
            NativeBridgePolicy.remainingActivityTimeout(deadlineMillis, System.currentTimeMillis()),
        )
    }

    private fun cancelActivityTimeoutLocked() {
        activityTimeoutRunnable?.let(timeoutHandler::removeCallbacks)
        activityTimeoutRunnable = null
    }

    private fun timeoutActivityOperation(requestId: String) {
        val terminal = synchronized(requestLock) {
            if (preservingForConfiguration || activityDeadlineRequestId != requestId) return
            val processing = processingTarget?.takeIf { it.requestId == requestId }
            val restored = restoredOperation?.takeIf { it.requestId == requestId }
            if (activityRequestId != requestId && processing == null && restored == null) return

            activityRequestId = null
            if (processing != null) processingTarget = null
            if (restored != null) restoredOperation = null
            val file = cameraOutputFile ?: processing?.cameraFile ?: restored?.cameraFile
            val uris = listOfNotNull(cameraOutputUri, processing?.cameraUri, restored?.cameraUri).distinct()
            cameraOutputFile = null
            cameraOutputUri = null
            val call = pending.remove(requestId)
            val deleteNow = cameraCleanupOwnership.onTerminal(file)
            val pickerUri = pickerGrantOwnership.releaseAny()
            cancelActivityTimeoutLocked()
            activityDeadlineRequestId = null
            activityDeadlineMillis = null
            TimedOutOperation(call, deleteNow, uris, pickerUri)
        }

        terminal.cameraUris.forEach(::revokeCameraGrant)
        revokePickerGrant(terminal.pickerUri)
        terminal.cameraFile?.delete()
        discardExpiredSave(requestId)
        terminal.pending?.let { call ->
            val body = errorJson("timeout", "native interaction timed out", requestId)
            webView.post {
                if (available && !preservingForConfiguration) runCatching { call.replyProxy.postMessage(body) }
            }
        }
    }

    // Viewer file share: staged through ViewerShareStore; only a finished transfer on the
    // current trusted document can launch the chooser. Handed-off bytes outlive the sender.
    private fun beginViewerShare(requestId: String, input: JSONObject) {
        if (!available || preservingForConfiguration) {
            finishPending(requestId, errorJson("unavailable", "viewer file sharing is unavailable", requestId))
            return
        }
        when (val opened = viewerShareStore.begin(input.optString("name"), input.optString("mime"), input.optLong("bytes", -1L))) {
            is ViewerShareStore.BeginResult.Opened -> {
                synchronized(requestLock) { viewerTransfers[opened.transfer.id] = opened.transfer }
                finishPending(requestId, successJson(requestId, JSONObject().put("id", opened.transfer.id)))
            }
            is ViewerShareStore.BeginResult.Rejected ->
                finishPending(requestId, errorJson(viewerShareErrorCode(opened.reason), "viewer file share was refused", requestId))
        }
    }

    private fun appendViewerShare(requestId: String, input: JSONObject) {
        val transfer = synchronized(requestLock) { viewerTransfers[input.optString("id")] }
        if (transfer == null) {
            finishPending(requestId, errorJson("bad_message", "unknown viewer transfer", requestId))
            return
        }
        val chunk = try {
            Base64.getDecoder().decode(input.optString("data"))
        } catch (_: IllegalArgumentException) {
            null
        }
        if (chunk == null) {
            transfer.cancel()
            forgetViewerTransfer(transfer.id)
            finishPending(requestId, errorJson("bad_message", "viewer chunk is not valid base64", requestId))
            return
        }
        when (val result = transfer.append(input.optLong("offset", -1L), chunk)) {
            is ViewerShareStore.AppendResult.Ok ->
                finishPending(requestId, successJson(requestId, JSONObject().put("nextOffset", result.nextOffset)))
            is ViewerShareStore.AppendResult.Rejected -> {
                transfer.cancel()
                forgetViewerTransfer(transfer.id)
                finishPending(requestId, errorJson(viewerShareErrorCode(result.reason), "viewer chunk was refused", requestId))
            }
        }
    }

    private fun finishViewerShare(requestId: String, input: JSONObject) {
        val expectedDocument = pending[requestId]?.documentGeneration
        val transfer = synchronized(requestLock) { viewerTransfers[input.optString("id")] }
        if (!NativeBridgePolicy.canLaunchViewerShare(available, preservingForConfiguration, expectedDocument ?: -1, documentGeneration) || transfer == null) {
            transfer?.cancel()
            if (transfer != null) forgetViewerTransfer(transfer.id)
            finishPending(requestId, errorJson("unavailable", "the page is no longer current", requestId))
            return
        }
        when (val staged = transfer.finish()) {
            is ViewerShareStore.FinishResult.Rejected -> {
                forgetViewerTransfer(transfer.id)
                finishPending(requestId, errorJson(viewerShareErrorCode(staged.reason), "viewer file was incomplete", requestId))
            }
            is ViewerShareStore.FinishResult.Staged -> {
                try {
                    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", staged.file)
                    val send = Intent(Intent.ACTION_SEND).apply {
                        type = transfer.mime
                        putExtra(Intent.EXTRA_STREAM, uri)
                        clipData = ClipData.newRawUri(transfer.displayName, uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    activity.startActivity(Intent.createChooser(send, activity.getString(R.string.share)))
                    transfer.markHandedOff()
                    forgetViewerTransfer(transfer.id)
                    finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
                } catch (_: Exception) {
                    transfer.failLaunch()
                    forgetViewerTransfer(transfer.id)
                    finishPending(requestId, errorJson("failed", "the share sheet could not open", requestId))
                }
            }
        }
    }

    private fun cancelViewerShare(requestId: String, input: JSONObject) {
        // Unknown ids withdraw nothing: the transfer is absent (never created, already
        // finished and forgotten, or already handed off and retained). Reporting true here
        // would tell the caller bytes were recalled that the receiver may already hold.
        val transfer = synchronized(requestLock) { viewerTransfers.remove(input.optString("id")) }
        val withdrawn = transfer?.cancel() ?: false
        finishPending(requestId, successJson(requestId, JSONObject().put("ok", true).put("withdrawn", withdrawn)))
    }

    private fun forgetViewerTransfer(id: String): Unit = synchronized(requestLock) { viewerTransfers.remove(id) }

    /** Page navigation or bridge loss cancels incomplete work only. */
    private fun cancelIncompleteViewerTransfers() {
        val incomplete = synchronized(requestLock) {
            val live = viewerTransfers.values.filter {
                it.stage == ViewerShareStore.Stage.ACTIVE || it.stage == ViewerShareStore.Stage.STAGED
            }
            viewerTransfers.clear()
            live
        }
        incomplete.forEach { it.cancel() }
    }

    private fun viewerShareErrorCode(reason: ViewerShareStore.RejectReason): String = when (reason) {
        ViewerShareStore.RejectReason.ENTRIES_FULL,
        ViewerShareStore.RejectReason.AGGREGATE_FULL,
        ViewerShareStore.RejectReason.STORE_UNAVAILABLE,
        ViewerShareStore.RejectReason.IO,
        -> "unavailable"
        else -> "bad_message"
    }

    // Viewer file save: the same staged transfer as sharing, but the last step writes the bytes
    // into a document the user names through ACTION_CREATE_DOCUMENT instead of handing another app
    // a URI. Nothing is retained afterwards - the destination holds the only copy.
    private fun beginViewerSave(requestId: String, input: JSONObject) {
        if (!available || preservingForConfiguration) {
            finishPending(requestId, errorJson("unavailable", "saving files is unavailable", requestId))
            return
        }
        val opened = viewerSaveStore.begin(
            input.optString("name"),
            input.optString("mime"),
            input.optLong("bytes", -1L),
            saveInFlight?.transfer,
        )
        when (opened) {
            is ViewerShareStore.BeginResult.Opened -> {
                synchronized(requestLock) { viewerSaveTransfers[opened.transfer.id] = opened.transfer }
                finishPending(requestId, successJson(requestId, JSONObject().put("id", opened.transfer.id)))
            }
            is ViewerShareStore.BeginResult.Rejected ->
                finishPending(requestId, errorJson(viewerShareErrorCode(opened.reason), "the file save was refused", requestId))
        }
    }

    private fun appendViewerSave(requestId: String, input: JSONObject) {
        val transfer = synchronized(requestLock) { viewerSaveTransfers[input.optString("id")] }
        if (transfer == null) {
            finishPending(requestId, errorJson("bad_message", "unknown save transfer", requestId))
            return
        }
        val chunk = try {
            Base64.getDecoder().decode(input.optString("data"))
        } catch (_: IllegalArgumentException) {
            null
        }
        if (chunk == null) {
            discardViewerSave(transfer)
            finishPending(requestId, errorJson("bad_message", "the save chunk is not valid base64", requestId))
            return
        }
        when (val result = transfer.append(input.optLong("offset", -1L), chunk)) {
            is ViewerShareStore.AppendResult.Ok ->
                finishPending(requestId, successJson(requestId, JSONObject().put("nextOffset", result.nextOffset)))
            is ViewerShareStore.AppendResult.Rejected -> {
                discardViewerSave(transfer)
                finishPending(requestId, errorJson(viewerShareErrorCode(result.reason), "the save chunk was refused", requestId))
            }
        }
    }

    private fun finishViewerSave(requestId: String, input: JSONObject) {
        val expectedDocument = pending[requestId]?.documentGeneration
        val transfer = synchronized(requestLock) { viewerSaveTransfers[input.optString("id")] }
        if (!NativeBridgePolicy.canLaunchViewerShare(available, preservingForConfiguration, expectedDocument ?: -1, documentGeneration) || transfer == null) {
            transfer?.let(::discardViewerSave)
            finishPending(requestId, errorJson("unavailable", "the page is no longer current", requestId))
            return
        }
        // Refuse before staging bytes: a bridge already running another picker would otherwise
        // leave a finished file behind with nobody left to consume it.
        val busy = synchronized(requestLock) { activityRequestId != null || processingTarget != null || saveInFlight != null }
        if (busy) {
            discardViewerSave(transfer)
            finishPending(requestId, errorJson("busy", "another native interaction is active", requestId))
            return
        }
        when (val staged = transfer.finish()) {
            is ViewerShareStore.FinishResult.Rejected -> {
                forgetViewerSaveTransfer(transfer.id)
                finishPending(requestId, errorJson(viewerShareErrorCode(staged.reason), "the saved file was incomplete", requestId))
            }
            is ViewerShareStore.FinishResult.Staged -> {
                val pendingSave = viewerSaveStore.markPending(transfer, staged.file)
                if (pendingSave == null) {
                    forgetViewerSaveTransfer(transfer.id)
                    finishPending(requestId, errorJson("unavailable", "the file save could not be staged", requestId))
                    return
                }
                val inFlight = SaveInFlight(requestId, transfer, pendingSave)
                saveInFlight = inFlight
                startActivityPending(requestId, SAVE_ACTION) { launchSaveDestination(inFlight) }
            }
        }
    }

    /** Opens the system document picker for the staged bytes; a failed launch releases staging. */
    private fun launchSaveDestination(inFlight: SaveInFlight) {
        val name = inFlight.transfer?.displayName ?: inFlight.pending.file.name
        val reported = inFlight.transfer?.mime ?: "application/octet-stream"
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            // The same rule the download path uses: a generic report type must not let the picker
            // replace the extension the user already sees in the staged name.
            type = downloadMimeType(name, reported) { extension -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) }
            putExtra(Intent.EXTRA_TITLE, name)
        }
        try {
            if (!available || preservingForConfiguration) throw IllegalStateException("bridge unavailable")
            activity.startActivityForResult(
                Intent.createChooser(intent, activity.getString(R.string.choose_download_destination)),
                SAVE_REQUEST,
            )
        } catch (_: Exception) {
            discardSaveInFlight(inFlight)
            inFlight.requestId?.let { finishPending(it, errorJson("failed", "the save destination could not open", it)) }
        }
    }

    private fun cancelViewerSave(requestId: String, input: JSONObject) {
        val id = input.optString("id")
        // An open picker already owns these bytes: deleting them here would make the document the
        // user is naming unwritable, so the cancellation reports that nothing was withdrawn.
        if (saveInFlight?.pending?.transferId == id) {
            finishPending(requestId, successJson(requestId, JSONObject().put("ok", true).put("withdrawn", false)))
            return
        }
        val transfer = synchronized(requestLock) { viewerSaveTransfers.remove(id) }
        val withdrawn = transfer?.cancel() ?: false
        finishPending(requestId, successJson(requestId, JSONObject().put("ok", true).put("withdrawn", withdrawn)))
    }

    private fun forgetViewerSaveTransfer(id: String): Unit = synchronized(requestLock) { viewerSaveTransfers.remove(id) }

    /** Drops staged bytes and the reservation for one transfer; safe when it is already gone. */
    private fun discardViewerSave(transfer: ViewerShareStore.Transfer) {
        forgetViewerSaveTransfer(transfer.id)
        viewerSaveStore.release(transfer)
    }

    private fun discardSaveInFlight(inFlight: SaveInFlight) {
        synchronized(requestLock) {
            if (saveInFlight === inFlight) saveInFlight = null
            val token = inFlight.activityToken
            if (token != null && activityRequestId == token) {
                activityRequestId = null
                if (activityDeadlineRequestId == token) {
                    cancelActivityTimeoutLocked()
                    activityDeadlineRequestId = null
                    activityDeadlineMillis = null
                }
            }
        }
        inFlight.transfer?.let { forgetViewerSaveTransfer(it.id) }
        viewerSaveStore.release(inFlight.transfer)
    }

    /** The destination picker returned: write the document it names, then release staging. */
    private fun completeSave(resultCode: Int, destination: Uri?) {
        val inFlight = saveInFlight ?: return
        if (resultCode != Activity.RESULT_OK || destination == null) {
            discardSaveInFlight(inFlight)
            inFlight.requestId?.let { finishPending(it, errorJson("cancelled", "the save was cancelled", it)) }
            return
        }
        val dispatched = runCatching {
            ioExecutor.execute {
                val failure = runCatching { writeSaveDestination(inFlight.pending, destination) }.exceptionOrNull()
                activity.runOnUiThread { settleSave(inFlight, failure) }
            }
        }.isSuccess
        if (!dispatched) settleSave(inFlight, IllegalStateException("bridge is unavailable"))
    }

    private fun writeSaveDestination(pending: ViewerSaveStore.Pending, destination: Uri) {
        val output = activity.contentResolver.openOutputStream(destination, "w")
            ?: throw IOException("the selected destination cannot be written")
        output.use { sink ->
            pending.file.inputStream().use { source -> copyDownloadAtMost(source, sink) }
        }
    }

    /**
     * Stages already-decoded bytes (such as an RFC 2397 `data:` URL download) off the UI thread
     * and opens `ACTION_CREATE_DOCUMENT` through the existing `ViewerSaveStore` pipeline while
     * holding a synthetic activity slot and timeout so concurrent pickers cannot collide.
     */
    fun saveStagedBytes(
        suggestedFilename: String,
        reportedMimeType: String?,
        bytes: ByteArray,
    ): Boolean {
        if (!available || preservingForConfiguration) return false
        if (bytes.size.toLong() > ViewerShareStore.MAX_FILE_BYTES) return false
        val activityToken = java.util.UUID.randomUUID().toString()
        val reserved = synchronized(requestLock) {
            if (activityRequestId != null || processingTarget != null || saveInFlight != null) {
                false
            } else {
                activityRequestId = activityToken
                scheduleActivityTimeoutLocked(
                    activityToken,
                    NativeBridgePolicy.resolveActivityDeadline(0L, System.currentTimeMillis()),
                )
                true
            }
        }
        if (!reserved) return false
        val releaseReservation = {
            synchronized(requestLock) {
                if (activityRequestId == activityToken) {
                    activityRequestId = null
                    if (activityDeadlineRequestId == activityToken) {
                        cancelActivityTimeoutLocked()
                        activityDeadlineRequestId = null
                        activityDeadlineMillis = null
                    }
                }
            }
        }
        val displayName = safeDisplayName(suggestedFilename)
        val safeMime = downloadMimeType(displayName, reportedMimeType) { extension ->
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
        }
        val dispatched = runCatching {
            ioExecutor.execute {
                val opened = viewerSaveStore.begin(displayName, safeMime, bytes.size.toLong(), null)
                val transfer = when (opened) {
                    is ViewerShareStore.BeginResult.Opened -> opened.transfer
                    is ViewerShareStore.BeginResult.Rejected -> {
                        activity.runOnUiThread {
                            releaseReservation()
                            if (available) onExternalSaveResult?.invoke(false)
                        }
                        return@execute
                    }
                }
                synchronized(requestLock) { viewerSaveTransfers[transfer.id] = transfer }
                var offset = 0
                while (offset < bytes.size) {
                    val end = minOf(offset + ViewerShareStore.MAX_CHUNK_BYTES, bytes.size)
                    val chunk = bytes.copyOfRange(offset, end)
                    if (transfer.append(offset.toLong(), chunk) !is ViewerShareStore.AppendResult.Ok) {
                        discardViewerSave(transfer)
                        activity.runOnUiThread {
                            releaseReservation()
                            if (available) onExternalSaveResult?.invoke(false)
                        }
                        return@execute
                    }
                    offset = end
                }
                val staged = transfer.finish()
                if (staged !is ViewerShareStore.FinishResult.Staged) {
                    forgetViewerSaveTransfer(transfer.id)
                    activity.runOnUiThread {
                        releaseReservation()
                        if (available) onExternalSaveResult?.invoke(false)
                    }
                    return@execute
                }
                val pendingSave = viewerSaveStore.markPending(transfer, staged.file)
                if (pendingSave == null) {
                    forgetViewerSaveTransfer(transfer.id)
                    activity.runOnUiThread {
                        releaseReservation()
                        if (available) onExternalSaveResult?.invoke(false)
                    }
                    return@execute
                }
                val inFlight = SaveInFlight(
                    requestId = null,
                    transfer = transfer,
                    pending = pendingSave,
                    activityToken = activityToken,
                    notifyDownloadResult = true,
                )
                activity.runOnUiThread {
                    val stillReserved = synchronized(requestLock) {
                        if (!available || preservingForConfiguration || activityRequestId != activityToken) {
                            false
                        } else {
                            saveInFlight = inFlight
                            true
                        }
                    }
                    if (!stillReserved) {
                        discardSaveInFlight(inFlight)
                        releaseReservation()
                        return@runOnUiThread
                    }
                    launchSaveDestination(inFlight)
                    if (saveInFlight !== inFlight && available) onExternalSaveResult?.invoke(false)
                }
            }
        }.isSuccess
        if (!dispatched) releaseReservation()
        return dispatched
    }

    /**
     * Reads a same-origin `blob:` URL inside the paired WebView and streams it into
     * `ACTION_CREATE_DOCUMENT` via the existing `files.save.*` WebMessage protocol.
     */
    fun saveSameOriginBlob(
        blobUrl: String,
        suggestedFilename: String,
        reportedMimeType: String?,
    ) {
        if (!available || preservingForConfiguration ||
            !GatewayUrlPolicy.isSameOriginBlob(origin, blobUrl) ||
            !GatewayUrlPolicy.isSameOrigin(origin, webView.url ?: "")
        ) {
            activity.runOnUiThread { if (available) onBlobDownloadFailed?.invoke() }
            return
        }
        val token = java.util.UUID.randomUUID().toString()
        synchronized(requestLock) {
            if (pendingBlobTokens.size >= MAX_PENDING) {
                activity.runOnUiThread { if (available) onBlobDownloadFailed?.invoke() }
                return
            }
            pendingBlobTokens.add(token)
        }
        val sanitizedMime = reportedMimeType?.substringBefore(';')?.trim()?.lowercase()
            ?.takeIf { Regex("^[a-z0-9!#$&^_.+-]{1,96}/[a-z0-9!#$&^_.+-]{1,96}$").matches(it) }
            .orEmpty()
        val quotedUrl = JSONObject.quote(blobUrl)
        val quotedName = JSONObject.quote(safeDisplayName(suggestedFilename))
        val quotedMime = JSONObject.quote(sanitizedMime)
        val quotedToken = JSONObject.quote(token)
        val maxBytes = ViewerShareStore.MAX_FILE_BYTES
        val chunkSize = ViewerShareStore.MAX_CHUNK_BYTES
        val script = """
            (async () => {
              const fail = () => {
                try {
                  const bridge = window.$JS_OBJECT_NAME;
                  if (bridge && typeof bridge.postMessage === 'function') {
                    bridge.postMessage(JSON.stringify({ version: 1, event: 'files.save.blob_error', token: $quotedToken }));
                  }
                } catch (_) {}
              };
              const native = window.__DSH_MOBILE_NATIVE__;
              if (!native || typeof native.invoke !== 'function') { fail(); return; }
              let transferId = null;
              try {
                const res = await fetch($quotedUrl);
                if (!res.ok) throw new Error('blob fetch failed');
                const blob = await res.blob();
                if (blob.size > $maxBytes) throw new Error('blob too large');
                const mimePattern = /^[a-z0-9!#${'$'}&^_.+-]{1,96}\/[a-z0-9!#${'$'}&^_.+-]{1,96}${'$'}/;
                const rawMime = ($quotedMime || blob.type || '').split(';')[0].trim().toLowerCase();
                const mime = mimePattern.test(rawMime) ? rawMime : 'application/octet-stream';
                const opened = await native.invoke('files.save.begin', { name: $quotedName, mime, bytes: blob.size });
                transferId = opened && opened.id;
                if (!transferId) throw new Error('begin failed');
                const bytes = new Uint8Array(await blob.arrayBuffer());
                const step = $chunkSize;
                for (let offset = 0; offset < bytes.length; offset += step) {
                  const slice = bytes.subarray(offset, Math.min(offset + step, bytes.length));
                  let binary = '';
                  for (let i = 0; i < slice.length; i += 0x8000) {
                    binary += String.fromCharCode.apply(null, slice.subarray(i, Math.min(i + 0x8000, slice.length)));
                  }
                  await native.invoke('files.save.append', { id: transferId, offset, data: btoa(binary) });
                }
                const finishing = transferId;
                transferId = null;
                await native.invoke('files.save.finish', { id: finishing });
              } catch (err) {
                if (transferId) {
                  try { await native.invoke('files.save.cancel', { id: transferId }); } catch (_) {}
                }
                if (!(err && err.code === 'cancelled')) fail();
              }
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    /** Main thread: the destination holds the bytes, so staging and its reservation go away. */
    private fun settleSave(inFlight: SaveInFlight, failure: Throwable?) {
        val requestId = inFlight.requestId
        discardSaveInFlight(inFlight)
        if (requestId == null) {
            if (inFlight.notifyDownloadResult && available) onExternalSaveResult?.invoke(failure == null)
            return
        }
        finishPending(
            requestId,
            if (failure == null) successJson(requestId, JSONObject().put("ok", true))
            else errorJson("failed", "the file could not be saved", requestId),
        )
    }

    /** Page navigation or bridge loss drops unfinished appends; an open picker keeps its bytes. */
    private fun cancelIncompleteSaveTransfers() {
        val keep = saveInFlight?.pending?.transferId
        val incomplete = synchronized(requestLock) {
            val live = viewerSaveTransfers.values.filter {
                it.id != keep && (it.stage == ViewerShareStore.Stage.ACTIVE || it.stage == ViewerShareStore.Stage.STAGED)
            }
            live.forEach { viewerSaveTransfers.remove(it.id) }
            live
        }
        incomplete.forEach { viewerSaveStore.release(it) }
    }

    /** A final disposal owns the staged bytes: no picker result will consume them. */
    private fun discardAllSaveTransfers() {
        cancelIncompleteSaveTransfers()
        saveInFlight?.let(::discardSaveInFlight)
        saveInFlight = null
    }

    /** The destination picker outlived its deadline, so its staged bytes cannot be written. */
    private fun discardExpiredSave(requestId: String) {
        val inFlight = saveInFlight?.takeIf { it.requestId == requestId || it.activityToken == requestId } ?: return
        discardSaveInFlight(inFlight)
    }

    private fun startClipboardRead(requestId: String) {
        activity.runOnUiThread {
            try {
                val manager = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val item = manager.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)
                executeIo(requestId) {
                    val text = clipboardTextBounded(requestId, item)
                    successJson(requestId, JSONObject().put("text", text))
                }
            } catch (_: Exception) {
                finishPending(requestId, errorJson("failed", "native operation failed", requestId))
            }
        }
    }

    private fun clipboardTextBounded(requestId: String, item: ClipData.Item?): String {
        if (item == null) return ""
        val text = when {
            item.text != null -> item.text.toString()
            item.uri != null -> withActiveOperation(requestId) {
                activity.contentResolver.openInputStream(item.uri)
            }?.use { input ->
                String(readBounded(requestId, input, null, NativeBridgePolicy.MAX_CLIPBOARD_BYTES), Charsets.UTF_8)
            }.orEmpty()
            item.intent != null -> item.intent.toUri(Intent.URI_INTENT_SCHEME)
            else -> ""
        }
        if (!NativeBridgePolicy.isMessageWithinLimit(text, NativeBridgePolicy.MAX_CLIPBOARD_BYTES)) {
            throw PayloadTooLargeException()
        }
        return text
    }

    private fun startClipboardWrite(requestId: String, text: String) {
        if (!NativeBridgePolicy.isMessageWithinLimit(text, NativeBridgePolicy.MAX_CLIPBOARD_BYTES)) {
            finishPending(requestId, errorJson("payload_too_large", "clipboard text is too large", requestId))
            return
        }
        activity.runOnUiThread {
            try {
                val manager = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                manager.setPrimaryClip(ClipData.newPlainText("DSH Mobile", text))
                finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
            } catch (_: Exception) {
                finishPending(requestId, errorJson("failed", "native operation failed", requestId))
            }
        }
    }

    private fun executeIo(requestId: String, body: () -> String) {
        runCatching {
            ioExecutor.execute {
                try {
                    finishPending(requestId, body())
                } catch (_: PayloadTooLargeException) {
                    finishPending(requestId, errorJson("payload_too_large", "native payload is too large", requestId))
                } catch (_: Exception) {
                    finishPending(requestId, errorJson("failed", "native operation failed", requestId))
                }
            }
        }.onFailure {
            finishPending(requestId, errorJson("unavailable", "bridge is unavailable", requestId))
        }
    }

    private fun failLaunch(requestId: String, action: String) {
        val (cameraFile, cameraUri) = synchronized(requestLock) {
            if (activityRequestId != requestId || pending[requestId]?.action != action) return
            activityRequestId = null
            val file = cameraOutputFile
            val uri = cameraOutputUri
            cameraOutputFile = null
            cameraOutputUri = null
            file to uri
        }
        revokeCameraGrant(cameraUri)
        finishPending(requestId, errorJson("failed", "native operation failed", requestId), cameraFile)
    }

    private fun takeActivityResult(requestCode: Int, resultUri: Uri?): ActivityResultTarget? = synchronized(requestLock) {
        val requestId = activityRequestId ?: return@synchronized null
        val pendingCall = pending[requestId] ?: return@synchronized null
        val expectedAction = requestAction(requestCode)
        if (pendingCall.action != expectedAction) return@synchronized null
        activityRequestId = null
        val file = if (requestCode == CAMERA_REQUEST) cameraOutputFile.also { cameraOutputFile = null } else null
        val uri = if (requestCode == CAMERA_REQUEST) cameraOutputUri.also { cameraOutputUri = null } else null
        if (requestCode == FILE_REQUEST) pickerGrantOwnership.claim(resultUri)
        ActivityResultTarget(
            requestId,
            expectedAction,
            file,
            uri,
            resultUri,
            activityDeadlineMillis
                ?: NativeBridgePolicy.resolveActivityDeadline(0L, System.currentTimeMillis()),
        ).also { processingTarget = it }
    }

    private fun queueResultRead(target: ActivityResultTarget) {
        synchronized(requestLock) {
            if (processingTarget?.requestId != target.requestId) processingTarget = target
        }
        runCatching {
            ioExecutor.execute {
                try {
                    if (!mayProcessTarget(target)) return@execute
                    val body = when (target.action) {
                        "files.pick" -> fileJson(target.requestId, target.resultUri)
                        else -> cameraJson(target.requestId, target.cameraFile)
                    }
                    if (!mayProcessTarget(target)) return@execute
                    finishPending(target.requestId, successJson(target.requestId, body), target.cameraFile)
                } catch (_: PayloadTooLargeException) {
                    if (mayProcessTarget(target)) {
                        finishPending(
                            target.requestId,
                            errorJson("payload_too_large", "selected file is too large", target.requestId),
                            target.cameraFile,
                        )
                    }
                } catch (_: Exception) {
                    if (mayProcessTarget(target)) {
                        finishPending(
                            target.requestId,
                            errorJson("failed", "native operation failed", target.requestId),
                            target.cameraFile,
                        )
                    }
                } finally {
                    revokePickerGrant(takePickerGrant(target))
                }
            }
        }.onFailure {
            revokePickerGrant(takePickerGrant(target))
            if (mayProcessTarget(target)) {
                finishPending(
                    target.requestId,
                    errorJson("unavailable", "bridge is unavailable", target.requestId),
                    target.cameraFile,
                )
            }
        }
    }

    private fun mayProcessTarget(target: ActivityResultTarget): Boolean = synchronized(requestLock) {
        !preservingForConfiguration &&
            processingTarget?.requestId == target.requestId &&
            pending[target.requestId] != null
    } && !Thread.currentThread().isInterrupted

    /** Check both sides of blocking provider work without making timeout cleanup wait on that provider. */
    private fun <T> withActiveOperation(requestId: String, block: () -> T): T {
        ensureActiveOperation(requestId)
        val value = block()
        try {
            ensureActiveOperation(requestId)
            return value
        } catch (error: InterruptedException) {
            (value as? Closeable)?.runCatching { close() }
            throw error
        }
    }

    private fun ensureActiveOperation(requestId: String) = synchronized(requestLock) {
        if (preservingForConfiguration || pending[requestId] == null || Thread.currentThread().isInterrupted) {
            throw InterruptedException()
        }
    }

    private fun startFilePicker(input: JSONObject) {
        val mimeTypes = acceptedMimeTypes(input.opt("accept"))
        val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            // The bridge imports one payload immediately and never requests persistable document access.
            addFlags(FILE_PICKER_GRANT_FLAGS)
            type = if (mimeTypes.size == 1) mimeTypes.single() else "*/*"
            if (mimeTypes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toTypedArray())
        }
        activity.startActivityForResult(Intent.createChooser(intent, activity.getString(R.string.choose_file)), FILE_REQUEST)
    }

    private fun startCamera() {
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA_PERMISSION_REQUEST)
            return
        }
        startCameraCapture()
    }

    private fun startCameraCapture() {
        val (output, outputUri) = synchronized(requestLock) {
            if (preservingForConfiguration) throw IllegalStateException("bridge handoff in progress")
            val cameraDirectory = File(activity.cacheDir, CAMERA_CACHE_DIRECTORY)
            if (!cameraDirectory.exists() && !cameraDirectory.mkdirs()) throw IllegalStateException("camera cache unavailable")
            val file = File.createTempFile("dsh-camera-", ".jpg", cameraDirectory)
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            cameraOutputFile = file
            cameraOutputUri = uri
            file to uri
        }
        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, outputUri)
            clipData = ClipData.newRawUri("camera output", outputUri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(intent, activity.getString(R.string.take_photo)).apply {
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivityForResult(chooser, CAMERA_REQUEST)
    }

    /**
     * Fire-and-forget task notification. Permission is deliberately granted
     * from the visible toolbar menu; a background page never opens a runtime
     * permission dialog over another app.
     */
    private fun startTaskNotification(requestId: String, input: JSONObject) {
        val title = NativeBridgePolicy.sanitizeNotificationField(
            input.optString("title", ""), NativeBridgePolicy.TASK_NOTIFICATION_TITLE_CHARS,
        )
        val body = NativeBridgePolicy.sanitizeNotificationField(
            input.optString("body", ""), NativeBridgePolicy.TASK_NOTIFICATION_BODY_CHARS,
        )
        val tag = NativeBridgePolicy.sanitizeNotificationTag(input.optString("tag", ""))
        val navigate = NativeBridgePolicy.sanitizeNotificationNavigate(input.optString("navigate", ""))
        if (title.isEmpty() && body.isEmpty()) {
            finishPending(requestId, errorJson("bad_message", "notification text is empty", requestId))
            return
        }
        if ((Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) ||
            !NotificationManagerCompat.from(activity).areNotificationsEnabled()
        ) {
            finishPending(requestId, errorJson("permission_required", "enable task notifications in DSH General settings", requestId))
            return
        }
        activity.runOnUiThread {
            try {
                postTaskNotification(requestId, title, body, tag, navigate)
            } catch (_: Exception) {
                finishPending(requestId, errorJson("failed", "native operation failed", requestId))
            }
        }
    }

    private fun postTaskNotification(requestId: String, title: String, body: String, tag: String, navigate: String) {
        val resources = LocalePreference.resources(activity)
        val (shownTitle, shownBody) = BackgroundTaskNotification.bridgeNotificationText(
            tag = tag,
            title = title,
            body = body,
            genericDoneTitle = resources.getString(R.string.background_notifications_done_title),
            genericDoneBody = resources.getString(R.string.background_notifications_done_body),
            genericPromptTitle = resources.getString(R.string.background_notifications_prompt_title),
            genericPromptBody = resources.getString(R.string.background_notifications_prompt_body),
            genericOnly = BackgroundNotificationService.isGenericReminderText(activity),
        )
        TaskNotificationPublisher.post(activity, shownTitle, shownBody, tag, navigate, sourceDeviceKey)
        finishPending(requestId, successJson(requestId, JSONObject().put("ok", true)))
    }

    private fun revokeCameraGrant(uri: Uri?) {        if (uri == null) return
        runCatching {
            activity.revokeUriPermission(
                uri,
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
        }
    }

    private fun takePickerGrant(target: ActivityResultTarget): Uri? {
        val uri = target.resultUri ?: return null
        if (target.action != "files.pick") return null
        return synchronized(requestLock) { pickerGrantOwnership.release(uri) }
    }

    private fun revokePickerGrant(uri: Uri?) {
        if (uri == null) return
        runCatching { activity.revokeUriPermission(uri, FILE_PICKER_GRANT_FLAGS) }
    }

    private fun finishPending(requestId: String, body: String, cleanupCameraFile: File? = null) {
        val boundedBody = if (NativeBridgePolicy.isMessageWithinLimit(body, NativeBridgePolicy.MAX_REPLY_BYTES)) {
            body
        } else {
            errorJson("payload_too_large", "native reply is too large", requestId)
        }
        val (call, deleteNow) = synchronized(requestLock) {
            val claimed = pending.remove(requestId) ?: return
            if (activityRequestId == requestId) activityRequestId = null
            processingTarget?.takeIf { it.requestId == requestId }?.let { processingTarget = null }
            if (activityDeadlineRequestId == requestId) {
                cancelActivityTimeoutLocked()
                activityDeadlineRequestId = null
                activityDeadlineMillis = null
            }
            claimed to cameraCleanupOwnership.onTerminal(cleanupCameraFile)
        }
        webView.post { if (available) runCatching { call.replyProxy.postMessage(boundedBody) } }
        deleteNow?.delete()
    }

    private fun postDirectReply(replyProxy: JavaScriptReplyProxy?, body: String) {
        if (replyProxy == null) return
        val bounded = if (NativeBridgePolicy.isMessageWithinLimit(body, NativeBridgePolicy.MAX_REPLY_BYTES)) body
        else errorJson("payload_too_large", "native reply is too large", "")
        webView.post { if (available) runCatching { replyProxy.postMessage(bounded) } }
    }

    private fun requestAction(requestCode: Int): String = when (requestCode) {
        FILE_REQUEST -> "files.pick"
        else -> "camera.capture"
    }

    private fun fileJson(requestId: String, uri: Uri?): JSONObject {
        if (uri == null) throw Exception("no file selected")
        val resolver = activity.contentResolver
        var displayName: String? = null
        var declaredSize: Long? = null
        withActiveOperation(requestId) {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let { displayName = cursor.getString(it) }
                    cursor.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 && !cursor.isNull(it) }?.let { declaredSize = cursor.getLong(it) }
                }
            }
        }
        if (declaredSize != null && declaredSize!! > NativeBridgePolicy.MAX_BINARY_BYTES) throw PayloadTooLargeException()
        val input = withActiveOperation(requestId) { resolver.openInputStream(uri) }
            ?: throw Exception("selected file is unavailable")
        val bytes = input.use { readBounded(requestId, it, declaredSize) }
        val type = withActiveOperation(requestId) { resolver.getType(uri) }
            ?.takeIf { MIME_TYPE.matches(it.lowercase()) }
            ?: "application/octet-stream"
        val name = safeDisplayName(displayName ?: uri.lastPathSegment ?: "file")
        return binaryJson(requestId, name, type, bytes)
    }

    private fun cameraJson(requestId: String, file: File?): JSONObject {
        if (file == null || !file.isFile || file.length() <= 0L) throw Exception("camera result unavailable")
        if (file.length() > NativeBridgePolicy.MAX_BINARY_BYTES) throw PayloadTooLargeException()
        val bytes = file.inputStream().use { readBounded(requestId, it, file.length()) }
        return binaryJson(requestId, "camera-${System.currentTimeMillis()}.jpg", "image/jpeg", bytes)
    }

    private fun readBounded(
        requestId: String,
        input: InputStream,
        declaredSize: Long?,
        maxBytes: Int = NativeBridgePolicy.MAX_BINARY_BYTES,
    ): ByteArray {
        val capacity = declaredSize
            ?.takeIf { it in 1..maxBytes.toLong() }
            ?.toInt()
            ?: DEFAULT_BUFFER_SIZE
        val output = OwnedByteArrayOutputStream(capacity)
        val buffer = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val count = withActiveOperation(requestId) { input.read(buffer) }
            if (count < 0) break
            total += count
            if (total > maxBytes) throw PayloadTooLargeException()
            output.write(buffer, 0, count)
        }
        // Provider and camera sizes are normally exact, so return the owned buffer
        // instead of duplicating an up-to-8 MiB payload before Base64 encoding.
        return output.takeBytes()
    }

    private fun binaryJson(requestId: String, name: String, type: String, bytes: ByteArray): JSONObject {
        val encoded = withActiveOperation(requestId) { Base64.getEncoder().encodeToString(bytes) }
        return JSONObject().apply {
            put("name", name)
            put("type", type)
            put("base64", encoded)
        }
    }

    private fun acceptedMimeTypes(rawAccept: Any?): List<String> {
        val values = when (rawAccept) {
            is JSONArray -> (0 until rawAccept.length()).mapNotNull { rawAccept.optString(it, null) }
            is String -> listOf(rawAccept)
            else -> emptyList()
        }
        return values
            .flatMap { it.split(',') }
            .map { it.trim().lowercase() }
            .filter { MIME_TYPE.matches(it) }
            .distinct()
            .ifEmpty { listOf("*/*") }
    }

    private fun safeDisplayName(rawName: String): String {
        val sanitized = rawName.replace(UNSAFE_FILENAME, "_").trim().take(255)
        return sanitized.ifBlank { "file" }
    }

    private fun restoreState(state: Bundle?) {
        if (state == null) return
        val requestId = state.getString(STATE_REQUEST_ID).orEmpty()
        val action = state.getString(STATE_ACTION).orEmpty()
        if (requestId.isBlank() || requestId.length > MAX_REQUEST_ID_CHARS || action !in ACTIVITY_ACTIONS) return
        restoredOperation = RestoredOperation(
            requestId = requestId,
            action = action,
            processing = state.getBoolean(STATE_PROCESSING),
            cameraFile = validatedCameraFile(state.getString(STATE_CAMERA_FILE)),
            cameraUri = state.getString(STATE_CAMERA_URI)?.let { runCatching { Uri.parse(it) }.getOrNull() },
            deadlineMillis = NativeBridgePolicy.resolveActivityDeadline(
                state.getLong(STATE_DEADLINE_MILLIS, 0L),
                System.currentTimeMillis(),
            ),
        )
    }

    private fun operationStateBundle(
        requestId: String,
        action: String,
        processing: Boolean,
        cameraFile: File?,
        cameraUri: Uri?,
        deadlineMillis: Long,
    ): Bundle = Bundle().apply {
        putString(STATE_REQUEST_ID, requestId)
        putString(STATE_ACTION, action)
        putBoolean(STATE_PROCESSING, processing)
        putString(STATE_CAMERA_FILE, cameraFile?.absolutePath)
        putString(STATE_CAMERA_URI, cameraUri?.toString())
        putLong(STATE_DEADLINE_MILLIS, deadlineMillis)
    }

    private fun takeRestoredOperation(requestCode: Int): RestoredOperation? = synchronized(requestLock) {
        val restored = restoredOperation ?: return@synchronized null
        if (restored.processing || restored.action != requestAction(requestCode)) return@synchronized null
        restoredOperation = null
        if (activityDeadlineRequestId == restored.requestId) {
            cancelActivityTimeoutLocked()
            activityDeadlineRequestId = null
            activityDeadlineMillis = null
        }
        restored
    }

    private fun cleanupRestoredOperation(restored: RestoredOperation) {
        val plan = restoredNoCallerCleanupPlan(
            hasCameraFile = restored.cameraFile != null,
            hasCameraGrant = restored.cameraUri != null,
        )
        check(!restored.disposition.requiresPayloadRead() && !plan.readPayload)
        synchronized(requestLock) {
            if (restoredOperation?.requestId == restored.requestId) restoredOperation = null
            if (activityDeadlineRequestId == restored.requestId) {
                cancelActivityTimeoutLocked()
                activityDeadlineRequestId = null
                activityDeadlineMillis = null
            }
        }
        if (plan.revokeGrant) revokeCameraGrant(restored.cameraUri)
        if (plan.deleteCameraFile) restored.cameraFile?.delete()
    }

    private fun validatedCameraFile(rawPath: String?): File? {
        if (rawPath.isNullOrBlank()) return null
        return runCatching {
            val directory = File(activity.cacheDir, CAMERA_CACHE_DIRECTORY).canonicalFile
            val candidate = File(rawPath).canonicalFile
            candidate.takeIf { it.parentFile == directory && it.name.startsWith("dsh-camera-") }
        }.getOrNull()
    }

    private fun pageAdapterScript(): String = """
        (() => {
          const bridge = window.$JS_OBJECT_NAME;
          if (!bridge || typeof bridge.postMessage !== 'function') return;
          const oldState = window.__DSH_MOBILE_NATIVE_STATE__;
          const pending = oldState && oldState.pending instanceof Map ? oldState.pending : new Map();
          window.__DSH_MOBILE_KEYBOARD_STATE__ = null;
          const materialize = value => { if (!value || typeof value !== 'object' || typeof value.base64 !== 'string' || typeof value.name !== 'string') return value; try { const raw = atob(value.base64); const bytes = Uint8Array.from(raw, char => char.charCodeAt(0)); return new File([bytes], value.name, { type: value.type || 'application/octet-stream' }); } catch (_) { return value; } };
          const handleReply = event => {
            try {
              const response = JSON.parse(typeof event === 'string' ? event : event.data);
              if (response.event === 'keyboard.state') {
                if (typeof response.imeVisible === 'boolean' && typeof response.noHardwareKeyboard === 'boolean') {
                  window.__DSH_MOBILE_KEYBOARD_STATE__ = { imeVisible: response.imeVisible, noHardwareKeyboard: response.noHardwareKeyboard };
                }
                return;
              }
              const item = pending.get(response.requestId);
              if (!item) return;
              clearTimeout(item.timer);
              if (item.cleanup) item.cleanup();
              pending.delete(response.requestId);
              if (response.ok) item.resolve(materialize(response.value));
              else item.reject(Object.assign(new Error(response.message || response.code), { code: response.code }));
            } catch (_) {}
          };
          bridge.onmessage = handleReply;
          window.__DSH_MOBILE_NATIVE_STATE__ = { pending };
          window.__DSH_MOBILE_NATIVE__ = {
            capabilities: () => Promise.resolve(['files.pick','camera.capture','share','files.share','files.save','clipboard.read','clipboard.write','auth.renew','notification.notify','notification.settings','notification.background.get','notification.background.set','mobile.switch-computer','mobile.display-scale.get','mobile.display-scale.set']),
            invoke: (action, input = {}, options = {}) => new Promise((resolve, reject) => {
              const signal = action === 'auth.renew' ? options.signal : undefined;
              const cancellation = () => Object.assign(new Error('session renewal was cancelled'), { name: 'AbortError', code: 'cancelled' });
              if (signal && signal.aborted) { reject(cancellation()); return; }
              const requestId = crypto.randomUUID();
              let raw;
              try { raw = JSON.stringify({ version: 1, requestId, action, input }); }
              catch (_) { reject(Object.assign(new Error('native message is invalid'), { code: 'bad_message' })); return; }
              if (new TextEncoder().encode(raw).byteLength > $MAX_MESSAGE_BYTES) { reject(Object.assign(new Error('native message is too large'), { code: 'bad_message' })); return; }
              const waitsForActivity = action === 'files.pick' || action === 'camera.capture' || action === 'files.save.finish';
              const timeout = waitsForActivity ? ${NativeBridgePolicy.PAGE_ACTIVITY_TIMEOUT_MS} : 60000;
              const cancelNativeRenewal = () => {
                if (action !== 'auth.renew') return;
                try { bridge.postMessage(JSON.stringify({ version: 1, event: 'auth.renew.cancel', requestId })); } catch (_) {}
              };
              const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
              const onAbort = () => {
                const item = pending.get(requestId); if (!item) return;
                pending.delete(requestId); clearTimeout(item.timer); cleanup(); cancelNativeRenewal(); reject(cancellation());
              };
              const timer = setTimeout(() => {
                const item = pending.get(requestId); if (!item) return;
                pending.delete(requestId); cleanup(); cancelNativeRenewal(); item.reject(Object.assign(new Error('native capability timed out'), { code: 'timeout' }));
              }, timeout);
              pending.set(requestId, { resolve, reject, timer, cleanup });
              if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted) { onAbort(); return; }
              }
              try { bridge.postMessage(raw); }
              catch (_) { clearTimeout(timer); cleanup(); pending.delete(requestId); reject(Object.assign(new Error('native capability unavailable'), { code: 'unavailable' })); }
            })
          };
          window.dispatchEvent(new Event('dsh-mobile-native-ready'));

          const previousChromeSync = window.__DSH_MOBILE_CHROME_SYNC__;
          if (previousChromeSync && typeof previousChromeSync.dispose === 'function') previousChromeSync.dispose();
          let chromeFrame = 0;
          let lastChromeColor = '';
          const postEvent = message => { try { bridge.postMessage(JSON.stringify(Object.assign({ version: 1 }, message))); } catch (_) {} };
          postEvent({ event: 'keyboard.subscribe' });
          const chromeColorCache = new Map();
          const rgbPattern = /^rgba?\(\s*(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)(?:\D+(\d+(?:\.\d+)?))?\s*\)$/i;
          const parseRgb = text => {
            const match = text.match(rgbPattern);
            if (!match || (match[4] !== undefined && Number(match[4]) === 0)) return null;
            return [Number(match[1]), Number(match[2]), Number(match[3])].map(channel => Math.max(0, Math.min(255, Math.round(channel))));
          };
          const parseChromeColor = value => {
            if (!value || !document.documentElement) return null;
            const trimmed = value.trim();
            if (!trimmed) return null;
            if (chromeColorCache.has(trimmed)) return chromeColorCache.get(trimmed);
            const direct = parseRgb(trimmed);
            if (direct) { chromeColorCache.set(trimmed, direct); return direct; }
            const probe = document.createElement('span');
            probe.style.position = 'fixed'; probe.style.visibility = 'hidden'; probe.style.pointerEvents = 'none'; probe.style.color = trimmed;
            document.documentElement.appendChild(probe);
            const resolved = getComputedStyle(probe).color; probe.remove();
            const parsed = parseRgb(resolved);
            chromeColorCache.set(trimmed, parsed);
            return parsed;
          };
          const resolveChromeColor = () => {
            const rootStyle = getComputedStyle(document.documentElement);
            const candidates = [rootStyle.getPropertyValue('--dsw-alias-bg-base'), document.body ? getComputedStyle(document.body).backgroundColor : '', rootStyle.backgroundColor, 'rgb(255, 255, 255)'];
            for (const candidate of candidates) { const color = parseChromeColor(candidate); if (color) return color; }
            return [255, 255, 255];
          };
          const packedColor = rgb => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
          const drawerSelector = '.dshm-shell, .dshm-drawer, .dshm-scrim, [data-dsh-mobile-sidebar], .dsh-native-mobile-backdrop';
          const drawerSurface = base => {
            if (!window.innerWidth) return {};
            const shell = document.querySelector('.dshm-shell');
            if (shell && shell.getAttribute('data-dshm-wide') !== '0') return {};
            const scope = shell || document;
            const sidebar = scope.querySelector('[data-dsh-mobile-sidebar][data-open="true"] [data-dsh-mobile-sidebar-root]');
            const drawer = sidebar || (shell ? shell.querySelector('.dshm-drawer[data-open="true"]') : null);
            if (!drawer) return {};
            const rect = drawer.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return {};
            const style = getComputedStyle(drawer);
            const layer = style.getPropertyValue('--dsw-alias-bg-layer-1');
            const color = (style.backgroundImage !== 'none' && parseChromeColor(layer)) || parseChromeColor(style.backgroundColor) || base;
            const scrim = document.querySelector('.dsh-native-mobile-backdrop:not([hidden])') || (shell ? shell.querySelector('.dshm-scrim[data-open="true"]') : null);
            const tint = scrim && getComputedStyle(scrim).backgroundColor.match(/[\d.]+/g);
            const alpha = tint ? (tint.length === 4 ? Number(tint[3]) : tint.length === 3 ? 1 : 0) : 0;
            const shaded = base.map((value, index) => alpha ? Math.round(value * (1 - alpha) + Number(tint[index]) * alpha) : value);
            const leftFraction = Math.max(0, Math.min(1, rect.left / window.innerWidth));
            const rightFraction = Math.max(0, Math.min(1, rect.right / window.innerWidth));
            const drawerFraction = rightFraction - leftFraction;
            if (drawerFraction <= 0) return {};
            return { drawerFraction, drawerLeftFraction: leftFraction, drawerColor: packedColor(color), scrimColor: packedColor(shaded) };
          };
          const syncChromeColor = () => {
            chromeFrame = 0;
            const color = resolveChromeColor();
            const event = { event: 'page.background', red: color[0], green: color[1], blue: color[2], ...drawerSurface(color) };
            const key = JSON.stringify(event);
            if (key === lastChromeColor) return;
            lastChromeColor = key;
            postEvent(event);
          };
          const scheduleChromeSync = () => { if (!chromeFrame) chromeFrame = requestAnimationFrame(syncChromeColor); };
          const scheduleThemeSync = () => { chromeColorCache.clear(); scheduleChromeSync(); };
          const chromeObserver = new MutationObserver(scheduleThemeSync);
          chromeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
          if (document.body) chromeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
          const nodeAffectsDrawer = node => !!(node && node.nodeType === 1 && (node.matches(drawerSelector) || node.querySelector(drawerSelector)));
          const drawerObserver = new MutationObserver(mutations => {
            for (const mutation of mutations) {
              if (mutation.type === 'attributes') {
                if (mutation.target && mutation.target.nodeType === 1 && mutation.target.matches(drawerSelector)) {
                  scheduleChromeSync();
                  return;
                }
              } else if (mutation.type === 'childList') {
                for (const node of mutation.addedNodes) { if (nodeAffectsDrawer(node)) { scheduleChromeSync(); return; } }
                for (const node of mutation.removedNodes) { if (nodeAffectsDrawer(node)) { scheduleChromeSync(); return; } }
              }
            }
          });
          drawerObserver.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-open', 'data-dshm-wide', 'data-right-modal', 'hidden'] });
          window.addEventListener('resize', scheduleChromeSync);
          const colorScheme = matchMedia('(prefers-color-scheme: dark)');
          if (typeof colorScheme.addEventListener === 'function') colorScheme.addEventListener('change', scheduleThemeSync); else if (typeof colorScheme.addListener === 'function') colorScheme.addListener(scheduleThemeSync);

          const previousScrollSync = window.__DSH_MOBILE_SCROLL_SYNC__;
          if (previousScrollSync && typeof previousScrollSync.dispose === 'function') previousScrollSync.dispose();
          const rootScroller = document.scrollingElement || document.documentElement;
          const scrollPositions = new WeakMap();
          scrollPositions.set(rootScroller, Math.max(0, rootScroller.scrollTop || 0));
          let lastScrollAt = 0;
          const onPageScroll = event => {
            const now = Date.now(); if (now - lastScrollAt < 120) return; lastScrollAt = now;
            const scroller = event.target instanceof Element ? event.target : rootScroller;
            const y = Math.max(0, scroller.scrollTop || 0); const previous = scrollPositions.get(scroller) || 0; const delta = y - previous; scrollPositions.set(scroller, y);
            if (delta > 4) postEvent({ event: 'page.scroll', direction: 'down' }); else if (delta < -4) postEvent({ event: 'page.scroll', direction: 'up' });
          };
          document.addEventListener('scroll', onPageScroll, { passive: true, capture: true });
          window.__DSH_MOBILE_SCROLL_SYNC__ = { dispose: () => document.removeEventListener('scroll', onPageScroll, { capture: true }) };
          window.__DSH_MOBILE_CHROME_SYNC__ = { dispose: () => { drawerObserver.disconnect(); window.removeEventListener('resize', scheduleChromeSync); chromeObserver.disconnect(); if (chromeFrame) cancelAnimationFrame(chromeFrame); if (typeof colorScheme.removeEventListener === 'function') colorScheme.removeEventListener('change', scheduleThemeSync); else if (typeof colorScheme.removeListener === 'function') colorScheme.removeListener(scheduleThemeSync); } };
          scheduleChromeSync();
        })();
    """.trimIndent().replace("$JS_OBJECT_NAME", JS_OBJECT_NAME)

    private fun successJson(requestId: String, value: JSONObject): String =
        JSONObject().apply { put("requestId", requestId); put("ok", true); put("value", value) }.toString()

    private fun errorJson(code: String, message: String, requestId: String): String =
        JSONObject().apply { put("requestId", requestId); put("ok", false); put("code", code); put("message", message) }.toString()

    companion object {
        private const val JS_OBJECT_NAME = "dshMobileNative"
        const val MAX_PENDING = 16
        const val MAX_MESSAGE_BYTES = NativeBridgePolicy.MAX_MESSAGE_BYTES
        private const val MAX_REQUEST_ID_CHARS = 128
        private const val FILE_REQUEST = 5101
        private const val CAMERA_REQUEST = 5102
        const val CAMERA_PERMISSION_REQUEST = 5103

        /** The `ACTION_CREATE_DOCUMENT` picker behind `files.save.finish`. */
        private const val SAVE_REQUEST = 5104
        private const val SAVE_ACTION = "files.save.finish"
        private const val SAVE_STAGING_DIRECTORY = "save-staging"
        private const val FILE_PICKER_GRANT_FLAGS = Intent.FLAG_GRANT_READ_URI_PERMISSION
        private const val CAMERA_CACHE_DIRECTORY = "native-camera"
        private const val STATE_REQUEST_ID = "requestId"
        private const val STATE_ACTION = "action"
        private const val STATE_PROCESSING = "processing"
        private const val STATE_CAMERA_FILE = "cameraFile"
        private const val STATE_CAMERA_URI = "cameraUri"
        private const val STATE_DEADLINE_MILLIS = "deadlineMillis"
        private const val RESTORED_CLEANUP_REQUEST_ID = "restored-camera-cleanup"
        private val ACTIVITY_ACTIONS = setOf("files.pick", "camera.capture")
        private val MIME_TYPE = Regex("^[a-z0-9!#${'$'}&^_.+-]+/[a-z0-9!#${'$'}&^_.+*-]+${'$'}")
        private val UNSAFE_FILENAME = Regex("[\\\\/\\p{Cc}]")

        fun isBridgeRequestCode(requestCode: Int): Boolean =
            requestCode == FILE_REQUEST || requestCode == CAMERA_REQUEST || requestCode == SAVE_REQUEST

        fun disposeSavedState(activity: Activity, state: Bundle) {
            state.getString(STATE_CAMERA_URI)?.let { rawUri ->
                runCatching {
                    activity.revokeUriPermission(
                        Uri.parse(rawUri),
                        Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION,
                    )
                }
            }
            state.getString(STATE_CAMERA_FILE)?.let { rawPath ->
                runCatching {
                    val directory = File(activity.cacheDir, CAMERA_CACHE_DIRECTORY).canonicalFile
                    val candidate = File(rawPath).canonicalFile
                    if (candidate.parentFile == directory && candidate.name.startsWith("dsh-camera-")) candidate.delete()
                }
            }
        }
    }
}
