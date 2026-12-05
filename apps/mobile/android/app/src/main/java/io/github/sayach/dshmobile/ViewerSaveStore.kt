package io.github.sayach.dshmobile

import java.io.File
import java.io.IOException

/**
 * Staging ownership for `files.save.*`: the destination-picker sibling of viewer sharing.
 *
 * Name/MIME validation, chunk bounds, monotonic offsets and the aggregate quotas are delegated to
 * [ViewerShareStore]; saving must not grow a second copy of those rules. What saving needs and
 * sharing does not is a record that outlives this bridge: `ACTION_CREATE_DOCUMENT` answers into a
 * recreated Activity, whose new bridge no longer holds the in-memory transfer. The marker written
 * by [markPending] names the staged file the destination write must still consume, and refreshing
 * the directory keeps it out of [ViewerShareStore]'s idle sweep until the picker settles.
 *
 * Nothing is retained once the picker settles: the document the user picked holds the only copy.
 */
internal class ViewerSaveStore(
    private val root: File,
    private val nowMillis: () -> Long,
    private val wallClockMillis: () -> Long,
    idFactory: () -> String,
) {
    /** One staged save whose destination picker is (or, before recreation, was) open. */
    data class Pending(
        val transferId: String,
        val directory: File,
        val file: File,
        val launchedAtMillis: Long,
    )

    private val staging: ViewerShareStore by lazy {
        ViewerShareStore(root, nowMillis, idFactory, wallClockMillis)
    }
    private var pending: Pending? = null

    /**
     * Reserves staged bytes. [live] is the transfer whose picker is already open: it is kept out of
     * the idle sweep this reservation runs, so a save cannot be swept while its destination is
     * still being chosen.
     */
    fun begin(
        displayName: String,
        mime: String,
        byteLength: Long,
        live: ViewerShareStore.Transfer?,
    ): ViewerShareStore.BeginResult {
        refresh(live)
        // The marker lives beside the staged file, so this name is reserved by this channel. The
        // delegated store rejects its own marker name for the same reason but cannot know this one.
        if (displayName == PENDING_MARKER) return ViewerShareStore.BeginResult.Rejected(ViewerShareStore.RejectReason.NAME_INVALID)
        return staging.begin(displayName, mime, byteLength)
    }

    /** Records the finished transfer as the owner of the open destination picker. */
    fun markPending(transfer: ViewerShareStore.Transfer, file: File): Pending? {
        val launchedAt = wallClockMillis()
        val marker = File(transfer.directory, PENDING_MARKER)
        return try {
            marker.writeText("$PENDING_MAGIC $PENDING_VERSION $launchedAt")
            marker.setLastModified(launchedAt)
            transfer.directory.setLastModified(launchedAt)
            Pending(transfer.id, transfer.directory, file, launchedAt).also { pending = it }
        } catch (_: IOException) {
            transfer.cancel()
            null
        }
    }

    /** The save this bridge is currently driving, if any. */
    fun pending(): Pending? = pending

    /**
     * Recovers the save whose destination picker survived Activity recreation. A record older than
     * one activity deadline plus slack can no longer receive a result, so it is dropped; any other
     * record is deleted because only one picker can be open at a time.
     */
    fun restored(): Pending? {
        val stagingRoot = File(root, ViewerShareStore.DIRECTORY_NAME)
        if (!stagingRoot.isDirectory) return null
        val directories = stagingRoot.listFiles().orEmpty().filter { it.isDirectory }
        val candidates = directories.mapNotNull { readPending(it) }.sortedByDescending { it.launchedAtMillis }
        val keep = candidates.firstOrNull()?.takeIf { !isStale(it) }
        // A marker that names no writable staged file, and every losing candidate, is garbage:
        // only one destination picker can be open at a time. Unmarked directories stay with the
        // store's own idle sweep.
        for (directory in directories) {
            if (!File(directory, PENDING_MARKER).isFile) continue
            val candidate = candidates.firstOrNull { it.directory == directory }
            if (candidate == null || candidate !== keep) directory.deleteRecursively()
        }
        if (keep == null) return null
        keep.directory.setLastModified(wallClockMillis())
        pending = keep
        return keep
    }

    /**
     * Settles the picker: the staged bytes and their reservation go away. [transfer] is the
     * in-memory transfer when this bridge staged the bytes; it is null for a save recovered after
     * recreation, whose bytes exist only on disk.
     */
    fun release(transfer: ViewerShareStore.Transfer?) {
        val current = pending
        if (transfer != null) {
            transfer.cancel()
            if (current?.transferId == transfer.id) pending = null
            return
        }
        pending = null
        current?.directory?.deleteRecursively()
    }

    fun usedBytes(): Long = staging.usedBytes()

    fun entryCount(): Int = staging.entryCount()

    private fun refresh(live: ViewerShareStore.Transfer?) {
        val current = pending ?: return
        current.directory.setLastModified(wallClockMillis())
        live?.lastTouched = nowMillis()
    }

    private fun isStale(candidate: Pending): Boolean =
        wallClockMillis() - candidate.launchedAtMillis > MAX_PENDING_AGE_MS

    private fun readPending(directory: File): Pending? {
        val marker = File(directory, PENDING_MARKER)
        if (!marker.isFile) return null
        val launchedAt = try {
            val parts = marker.readText().trim().split(' ')
            if (parts.size != 3 || parts[0] != PENDING_MAGIC || parts[1] != PENDING_VERSION) return null
            parts[2].toLongOrNull()?.takeIf { it > 0L } ?: return null
        } catch (_: IOException) {
            return null
        }
        val staged = directory.listFiles().orEmpty().filter { it.isFile && it.name != PENDING_MARKER }
        if (staged.size != 1) return null
        val file = staged.single()
        if (!isSafeSegment(file.name)) return null
        return Pending(directory.name, directory, file, launchedAt)
    }

    private fun isSafeSegment(name: String): Boolean =
        name.isNotEmpty() && name.length <= MAX_SEGMENT_CHARS &&
            name != "." && name != ".." && name.none { it == '/' || it == '\\' || it.isISOControl() }

    companion object {
        const val PENDING_MARKER = "save-pending"
        private const val PENDING_MAGIC = "dsh-save-pending"
        private const val PENDING_VERSION = "1"
        private const val MAX_SEGMENT_CHARS = 200

        /** One activity deadline plus a minute: an older record cannot still be answered. */
        const val MAX_PENDING_AGE_MS = NativeBridgePolicy.ACTIVITY_REQUEST_TIMEOUT_MS + 60_000L
    }
}
