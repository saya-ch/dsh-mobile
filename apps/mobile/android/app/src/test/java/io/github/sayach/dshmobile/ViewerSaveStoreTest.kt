package io.github.sayach.dshmobile

import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** The `files.save.*` staging layer: viewer-share transfer rules plus a record that outlives a bridge. */
class ViewerSaveStoreTest {
    private lateinit var root: File
    private var now = 1_000_000L
    private var wallNow = 1_700_000_000_000L
    private val ids = AtomicInteger(0)

    @Before fun setUp() {
        root = Files.createTempDirectory("viewer-save-test-").toFile()
    }

    @After fun tearDown() {
        root.deleteRecursively()
    }

    private fun store() = ViewerSaveStore(root, { now }, { wallNow }, { "t${ids.incrementAndGet()}" })

    private fun begin(
        store: ViewerSaveStore,
        name: String = "報告.xlsx",
        bytes: Long = 3,
        mime: String = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        live: ViewerShareStore.Transfer? = null,
    ): ViewerShareStore.Transfer {
        val result = store.begin(name, mime, bytes, live)
        assertTrue("begin rejected: $result", result is ViewerShareStore.BeginResult.Opened)
        return (result as ViewerShareStore.BeginResult.Opened).transfer
    }

    private fun staged(store: ViewerSaveStore, transfer: ViewerShareStore.Transfer): File {
        val result = transfer.finish()
        assertTrue("finish rejected: $result", result is ViewerShareStore.FinishResult.Staged)
        val file = (result as ViewerShareStore.FinishResult.Staged).file
        assertNotNull(store.markPending(transfer, file))
        return file
    }

    @Test fun beginAppendFinishStagesExactBytesUnderTheOriginalDisplayName() {
        val store = store()
        val transfer = begin(store)
        assertTrue(transfer.append(0, byteArrayOf(1, 2, 3)) is ViewerShareStore.AppendResult.Ok)
        val result = transfer.finish() as ViewerShareStore.FinishResult.Staged
        assertEquals(3, result.file.length())
        assertTrue(result.file.readBytes().contentEquals(byteArrayOf(1, 2, 3)))
        assertEquals("報告.xlsx", result.file.name)
        assertTrue(result.file.absolutePath.startsWith(File(root, ViewerShareStore.DIRECTORY_NAME).absolutePath))
        assertNotEquals(File(root, ViewerShareStore.DIRECTORY_NAME), result.file.parentFile)
    }

    @Test fun beginRefusesTheNameThisStoreUsesForItsOwnMarker() {
        val store = store()
        val result = store.begin(ViewerSaveStore.PENDING_MARKER, "text/plain", 3, null)
        // The marker is written beside the staged file, so this name belongs to the channel, not the user;
        // accepting it would let the marker overwrite the bytes and be copied into the document.
        assertEquals(ViewerShareStore.BeginResult.Rejected(ViewerShareStore.RejectReason.NAME_INVALID), result)
        assertEquals(0, store.usedBytes())
        assertEquals(0, store.entryCount())
    }

    @Test fun markPendingSurvivesARecreatedStoreWithItsBytesIntact() {
        val store1 = store()
        val transfer = begin(store1)
        assertTrue(transfer.append(0, byteArrayOf(7, 8, 9)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store1, transfer)

        // Rotation: the monotonic clock restarts and the picker has been open past the idle expiry.
        now = 10L
        wallNow += ViewerShareStore.IDLE_EXPIRY_MS + 1
        val store2 = store()
        val restored = store2.restored()
        assertNotNull(restored)
        assertEquals(transfer.id, restored!!.transferId)
        assertEquals(file.absolutePath, restored.file.absolutePath)
        assertTrue(restored.file.readBytes().contentEquals(byteArrayOf(7, 8, 9)))
        assertEquals(restored, store2.pending())
    }

    @Test fun aRecreatedStoresFirstSweepKeepsTheRestoredSave() {
        val store1 = store()
        val transfer = begin(store1, name = "report.pdf", mime = "application/pdf")
        assertTrue(transfer.append(0, byteArrayOf(1, 2, 3)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store1, transfer)

        now = 20L
        wallNow += ViewerShareStore.IDLE_EXPIRY_MS + 1
        val store2 = store()
        val restored = store2.restored()
        assertNotNull(restored)

        // The first reservation builds the underlying store, whose init sweep must keep the file.
        val next = begin(store2, name = "next.bin", mime = "application/octet-stream", bytes = 1)
        assertTrue("a pending save must survive the recreated store's sweep", file.isFile)
        assertTrue(next.append(0, byteArrayOf(4)) is ViewerShareStore.AppendResult.Ok)
        assertTrue(next.finish() is ViewerShareStore.FinishResult.Staged)
    }

    @Test fun anOpenPickerKeepsItsStagedBytesOutOfTheIdleSweep() {
        val store = store()
        val live = begin(store)
        assertTrue(live.append(0, byteArrayOf(1, 2, 3)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store, live)

        // The user keeps choosing a destination for longer than the idle expiry.
        now += ViewerShareStore.IDLE_EXPIRY_MS + 1
        val next = begin(store, name = "other.bin", mime = "application/octet-stream", bytes = 1, live = live)
        assertTrue("an open picker must not lose its staged bytes", file.isFile)
        assertTrue(file.readBytes().contentEquals(byteArrayOf(1, 2, 3)))
        assertTrue(next.append(0, byteArrayOf(9)) is ViewerShareStore.AppendResult.Ok)
    }

    @Test fun settlingThePickerDeletesTheStagedBytesAndReleasesTheQuota() {
        val store = store()
        val transfer = begin(store, bytes = 4)
        assertTrue(transfer.append(0, byteArrayOf(1, 2, 3, 4)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store, transfer)
        assertEquals(4L, store.usedBytes())

        store.release(transfer)

        assertFalse(file.exists())
        assertFalse(transfer.directory.exists())
        assertEquals(0L, store.usedBytes())
        assertEquals(0, store.entryCount())
        assertNull(store.pending())
    }

    @Test fun restoredSaveIsReleasedWithoutAnInMemoryTransfer() {
        val store1 = store()
        val transfer = begin(store1, name = "sheet.csv", mime = "text/csv")
        assertTrue(transfer.append(0, byteArrayOf(5, 6, 7)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store1, transfer)

        now = 30L
        val store2 = store()
        val restored = store2.restored()
        assertNotNull(restored)

        store2.release(null)

        assertFalse(file.exists())
        assertFalse("the staging directory goes with the settled save", restored!!.directory.exists())
        assertNull(store2.pending())
    }

    @Test fun aRecordOlderThanOneActivityDeadlineIsDroppedAtRestore() {
        val store1 = store()
        val transfer = begin(store1, bytes = 1)
        assertTrue(transfer.append(0, byteArrayOf(1)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store1, transfer)

        wallNow += ViewerSaveStore.MAX_PENDING_AGE_MS + 1
        now = 40L
        val store2 = store()

        assertNull(store2.restored())
        assertFalse("an unanswerable record must release its bytes", file.exists())
        assertFalse(transfer.directory.exists())
    }

    @Test fun aMarkerWithoutItsStagedFileIsDroppedAtRestore() {
        val store1 = store()
        val transfer = begin(store1, name = "gone.bin", mime = "application/octet-stream", bytes = 1)
        assertTrue(transfer.append(0, byteArrayOf(3)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store1, transfer)
        assertTrue(file.delete())

        now = 50L
        val store2 = store()

        assertNull(store2.restored())
        assertFalse("a marker that names no staged file is garbage", transfer.directory.exists())
    }

    @Test fun onlyTheNewestPendingRecordIsKept() {
        val store = store()
        val older = begin(store, name = "older.bin", mime = "application/octet-stream", bytes = 1)
        assertTrue(older.append(0, byteArrayOf(1)) is ViewerShareStore.AppendResult.Ok)
        val olderFile = staged(store, older)

        wallNow += 1_000L
        val newer = begin(store, name = "newer.bin", mime = "application/octet-stream", bytes = 1)
        assertTrue(newer.append(0, byteArrayOf(2)) is ViewerShareStore.AppendResult.Ok)
        val newerFile = staged(store, newer)

        now = 60L
        val restored = store().restored()

        assertNotNull(restored)
        assertEquals("newer.bin", restored!!.file.name)
        assertTrue(newerFile.isFile)
        assertFalse("only one destination picker can be open", olderFile.exists())
    }

    @Test fun savingUsesTheSharedTransferRulesForNamesMimeOffsetsAndLength() {
        val store = store()
        assertTrue(store.begin("", "text/plain", 1L, null) is ViewerShareStore.BeginResult.Rejected)
        assertTrue(store.begin("a/../../tmp", "text/plain", 1L, null) is ViewerShareStore.BeginResult.Rejected)
        assertTrue(store.begin("ok.txt", "", 1L, null) is ViewerShareStore.BeginResult.Rejected)
        assertTrue(store.begin("ok.txt", "bad mime", 1L, null) is ViewerShareStore.BeginResult.Rejected)
        assertTrue(store.begin("ok.txt", "text/plain", -1L, null) is ViewerShareStore.BeginResult.Rejected)
        assertTrue(
            store.begin("ok.txt", "text/plain", ViewerShareStore.MAX_FILE_BYTES + 1, null)
                is ViewerShareStore.BeginResult.Rejected,
        )
        val staging = File(root, ViewerShareStore.DIRECTORY_NAME)
        assertTrue(!staging.exists() || staging.listFiles()!!.isEmpty())

        val transfer = begin(store, name = "ok.txt", mime = "text/plain", bytes = 3)
        assertTrue(transfer.append(3, byteArrayOf(1, 2, 3)) is ViewerShareStore.AppendResult.Rejected)
        assertTrue(transfer.append(0, byteArrayOf(1, 2, 3)) is ViewerShareStore.AppendResult.Ok)
        assertTrue(transfer.append(0, byteArrayOf(9)) is ViewerShareStore.AppendResult.Rejected)

        val short = begin(store, name = "short.bin", mime = "application/octet-stream", bytes = 5)
        assertTrue(short.append(0, byteArrayOf(1, 2, 3)) is ViewerShareStore.AppendResult.Ok)
        assertEquals(
            ViewerShareStore.FinishResult.Rejected(ViewerShareStore.RejectReason.LENGTH_MISMATCH),
            short.finish(),
        )
    }

    @Test fun emptyFileIsStagedAsAZeroByteEntry() {
        val store = store()
        val transfer = begin(store, name = "empty.txt", mime = "text/plain", bytes = 0L)
        val file = staged(store, transfer)
        assertTrue(file.isFile)
        assertEquals(0, file.length())
    }

    @Test fun openPickerSurvivesWithoutATransferAfterRecreation() {
        val store1 = store()
        val transfer = begin(store1, name = "kept.bin", mime = "application/octet-stream", bytes = 2)
        assertTrue(transfer.append(0, byteArrayOf(4, 5)) is ViewerShareStore.AppendResult.Ok)
        val file = staged(store1, transfer)

        now = 70L
        val store2 = store()
        val restored = store2.restored()
        assertNotNull(restored)

        // A second reservation while the restored picker is open keeps both alive.
        val next = begin(store2, name = "second.bin", mime = "application/octet-stream", bytes = 1, live = null)
        assertTrue(file.isFile)
        assertTrue(next.append(0, byteArrayOf(6)) is ViewerShareStore.AppendResult.Ok)
        store2.release(null)
        assertFalse(file.exists())
        assertTrue(next.directory.isDirectory)
    }
}
