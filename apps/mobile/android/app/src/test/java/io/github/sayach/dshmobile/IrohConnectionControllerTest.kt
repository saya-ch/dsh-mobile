package io.github.sayach.dshmobile

import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class IrohConnectionControllerTest {
    private val request = IrohConnectionRequest("a".repeat(64), "123456", "phone", "/private/test")
    private class Queue : Executor {
        private val tasks = ArrayDeque<Runnable>()
        override fun execute(task: Runnable) { tasks.add(task) }
        fun drain() { while (tasks.isNotEmpty()) tasks.removeFirst().run() }
    }
    private class Native : IrohTransportNative {
        val connected = mutableListOf<Long>()
        val closed = mutableListOf<Long>()
        var action: (() -> Unit)? = null
        var failure: Exception? = null
        override fun connect(requestId: Long, request: IrohConnectionRequest): String {
            connected += requestId
            action?.invoke()
            failure?.let { throw it }
            return metadata
        }
        override fun close(requestId: Long) { closed += requestId }
    }

    @Test
    fun nativeRelayArgumentPrefixesOnlyStrictPoliciesAndPreservesUrlOrder() {
        val urls = listOf("https://one.example.com/", "https://two.example.com/")
        val mixed = request.copy(relayUrls = urls)
        assertEquals("", request.nativeRelayArgument())
        assertEquals(urls.joinToString("\n"), mixed.nativeRelayArgument())
        for (policy in IrohRelayPolicy.entries) {
            val strict = mixed.copy(relayPolicy = policy)
            assertEquals("policy:${policy.wireName}\n${urls.joinToString("\n")}", strict.nativeRelayArgument())
            assertThrows(IllegalArgumentException::class.java) { strict.copy(relayUrls = emptyList()).nativeRelayArgument() }
            val controller = IrohConnectionController(Native(), Executor { it.run() }, { it() })
            controller.connect(strict, { session ->
                assertEquals(policy, session.relayPolicy)
                assertEquals(urls, session.relayUrls)
            }, { fail() })
            controller.close()
        }
    }

    @Test
    fun cancelBeforeQueuedWorkerNeverEntersNativeOrDeliversSuccess() {
        val worker = Queue()
        val ui = Queue()
        val native = Native()
        val controller = IrohConnectionController(native, worker, { ui.execute(it) })
        var delivered = false
        val id = controller.connect(request, { delivered = true }, { fail("unexpected failure callback") })
        assertTrue(controller.cancel(id))
        assertFalse(controller.cancel(id))
        worker.drain(); ui.drain()
        assertFalse(delivered)
        assertTrue(native.connected.isEmpty())
        assertEquals(listOf(id), native.closed)
    }

    @Test
    fun replacementRejectsQueuedUiResultAndKeepsNextOwner() {
        val worker = Queue()
        val ui = Queue()
        val native = Native()
        val controller = IrohConnectionController(native, worker, { ui.execute(it) })
        val delivered = mutableListOf<Long>()
        val first = controller.connect(request, { delivered += it.requestId }, { fail() })
        worker.drain()
        val second = controller.connect(request.copy(pairingCode = null), { delivered += it.requestId }, { fail() })
        assertTrue(second > first)
        worker.drain(); ui.drain()
        assertEquals(listOf(second), delivered)
        assertFalse(native.closed.contains(second))
        assertFalse(controller.cancel(first))
        controller.close()
        assertEquals(second, native.closed.last())
    }

    @Test
    fun cancellationInsideNativeCallRejectsItsLateResult() {
        val worker = Queue()
        val ui = Queue()
        val native = Native()
        val controller = IrohConnectionController(native, worker, { ui.execute(it) })
        var delivered = false
        val id = controller.connect(request, { delivered = true }, { fail() })
        native.action = { controller.cancel(id) }
        worker.drain(); ui.drain()
        assertFalse(delivered)
        assertTrue(native.closed.all { it == id })
    }

    @Test
    fun disposeWithdrawsQueuedCallbackAndCannotStartAgain() {
        val worker = Queue()
        val ui = Queue()
        val native = Native()
        val controller = IrohConnectionController(native, worker, { ui.execute(it) })
        var delivered = false
        controller.connect(request, { delivered = true }, { fail() })
        worker.drain()
        controller.close(); controller.close(); ui.drain()
        assertFalse(delivered)
        assertThrows(IllegalStateException::class.java) { controller.connect(request, {}, {}) }
    }

    @Test
    fun nativeFailureIsDeliveredOnceWithoutRetainingResources() {
        val worker = Queue()
        val native = Native().apply { failure = java.io.IOException("iroh:connection_failed") }
        val controller = IrohConnectionController(native, worker, { it() })
        var failures = 0
        val id = controller.connect(request, { fail() }, { failures++ })
        worker.drain()
        assertEquals(1, failures)
        assertEquals(listOf(id), native.closed)
        assertFalse(controller.cancel(id))
        controller.close()
    }

    @Test
    fun cancellationDoesNotWaitForBlockedConnectWorker() {
        val entered = CountDownLatch(1)
        val cancelled = CountDownLatch(1)
        val completed = CountDownLatch(1)
        val native = object : IrohTransportNative {
            override fun connect(requestId: Long, request: IrohConnectionRequest): String {
                entered.countDown()
                check(cancelled.await(2, TimeUnit.SECONDS))
                return metadata
            }
            override fun close(requestId: Long) { cancelled.countDown() }
        }
        val worker = Executors.newSingleThreadExecutor()
        val controller = IrohConnectionController(native, { task ->
            worker.execute { try { task.run() } finally { completed.countDown() } }
        }, { it() })
        try {
            val id = controller.connect(request, { fail("cancelled work was delivered") }, { fail() })
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            assertTrue(controller.cancel(id))
            assertTrue(completed.await(2, TimeUnit.SECONDS))
        } finally {
            controller.close()
            worker.shutdownNow()
            assertTrue(worker.awaitTermination(2, TimeUnit.SECONDS))
        }
    }

    @Test
    fun cleanupFailureIsVisibleButDoesNotRestoreWithdrawnOwner() {
        val native = object : IrohTransportNative {
            override fun connect(requestId: Long, request: IrohConnectionRequest) = metadata
            override fun close(requestId: Long) { throw java.io.IOException("cleanup failed") }
        }
        var failures = 0
        val controller = IrohConnectionController(native, Queue(), { it() }, { failures++ })
        val id = controller.connect(request, {}, {})
        assertTrue(controller.cancel(id))
        assertEquals(1, failures)
        assertFalse(controller.cancel(id))
    }

    @Test
    fun statusIsScopedAndUnknownOrNetworkFailuresCannotBecomeRevoked() {
        val worker = Queue()
        var state = IrohTransportStatus.READY
        val native = object : IrohTransportNative {
            override fun connect(requestId: Long, request: IrohConnectionRequest) = metadata
            override fun close(requestId: Long) = Unit
            override fun status(requestId: Long) = state
        }
        val controller = IrohConnectionController(native, worker, { it() })
        val first = controller.connect(request, {}, { fail() })
        worker.drain()
        assertEquals(IrohTransportStatus.READY, controller.status(first))
        state = IrohTransportStatus.REVOKED
        assertEquals(IrohTransportStatus.REVOKED, controller.status(first))
        val second = controller.connect(request, {}, { fail() })
        assertEquals(IrohTransportStatus.INACTIVE, controller.status(first))
        controller.cancel(second)
        assertEquals(IrohTransportStatus.INACTIVE, controller.status(second))
        assertEquals(IrohTransportStatus.DISCONNECTED, IrohTransportStatus.parse("network_error"))
        assertEquals(IrohTransportStatus.DISCONNECTED, IrohTransportStatus.parse("Revoked"))
    }

    @Test
    fun notifyNetworkChangeRunsOnWorkerOnlyForTheCurrentOwner() {
        val worker = Queue()
        val notified = mutableListOf<Long>()
        val native = object : IrohTransportNative {
            override fun connect(requestId: Long, request: IrohConnectionRequest) = metadata
            override fun close(requestId: Long) = Unit
            override fun networkChange(requestId: Long) { notified += requestId }
        }
        val controller = IrohConnectionController(native, worker, { it() })
        controller.notifyNetworkChange()
        worker.drain()
        assertTrue(notified.isEmpty())

        val first = controller.connect(request, {}, { fail() })
        worker.drain()
        controller.notifyNetworkChange()
        assertTrue(notified.isEmpty())
        worker.drain()
        assertEquals(listOf(first), notified)

        // Replacing or cancelling before the worker runs suppresses the stale notification.
        controller.notifyNetworkChange()
        controller.cancel(first)
        worker.drain()
        assertEquals(listOf(first), notified)

        controller.close()
        controller.notifyNetworkChange()
        worker.drain()
        assertEquals(listOf(first), notified)
    }

    @Test
    fun nativeNotificationPrecedesProbeAndLateCompletionCannotReachCancelledOwner() {
        val worker = Queue()
        val dispatch = Queue()
        val events = mutableListOf<String>()
        val native = object : IrohTransportNative {
            override fun connect(requestId: Long, request: IrohConnectionRequest) = metadata
            override fun close(requestId: Long) = Unit
            override fun networkChange(requestId: Long) { events += "native" }
        }
        val controller = IrohConnectionController(native, worker, { dispatch.execute(it) })
        val id = controller.connect(request, {}, { fail() })
        worker.drain(); dispatch.drain()
        controller.notifyNetworkChange { events += "probe" }
        assertTrue(events.isEmpty())
        worker.drain()
        assertEquals(listOf("native"), events)
        dispatch.drain()
        assertEquals(listOf("native", "probe"), events)
        controller.notifyNetworkChange { fail("cancelled owner started a probe") }
        worker.drain()
        controller.cancel(id)
        dispatch.drain()
        controller.close()
    }

    @Test
    fun notifyNetworkChangeRunsImmediatelyWithoutOwnerAndSuppressesCallbackOnNativeFailureOrRejection() {
        var immediate = 0
        val failingNative = object : IrohTransportNative {
            override fun connect(requestId: Long, request: IrohConnectionRequest) = metadata
            override fun close(requestId: Long) = Unit
            override fun networkChange(requestId: Long) { throw IllegalStateException("native failed") }
        }
        val worker = Queue()
        val controller = IrohConnectionController(failingNative, worker, { it() })
        controller.notifyNetworkChange { immediate++ }
        assertEquals(1, immediate)

        controller.connect(request, {}, { fail() })
        worker.drain()
        controller.notifyNetworkChange { fail("failed native notification must not trigger probe") }
        worker.drain()
        controller.close()

        var reject = false
        val toggleWorker = Queue()
        val rejectingController = IrohConnectionController(
            object : IrohTransportNative {
                override fun connect(requestId: Long, request: IrohConnectionRequest) = metadata
                override fun close(requestId: Long) = Unit
                override fun networkChange(requestId: Long) = Unit
            },
            Executor { task -> if (reject) throw java.util.concurrent.RejectedExecutionException("shutting down") else toggleWorker.execute(task) },
            { it() },
        )
        // With no active owner, rejection does not block non-iroh completion.
        reject = true
        rejectingController.notifyNetworkChange { immediate++ }
        assertEquals(2, immediate)
        reject = false
        rejectingController.connect(request, {}, { fail() })
        toggleWorker.drain()
        reject = true
        rejectingController.notifyNetworkChange { fail("rejected worker must not claim native notification succeeded") }
        rejectingController.close()
    }

    companion object {
        private val metadata = "{\"version\":1,\"peerId\":\"${"a".repeat(64)}\",\"localPort\":25443,\"connectProxyPort\":25444}"
    }
}
