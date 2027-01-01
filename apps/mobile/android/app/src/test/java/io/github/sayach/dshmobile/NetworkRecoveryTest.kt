package io.github.sayach.dshmobile

import java.io.File
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.*
import org.junit.Test

/** JVM ownership behavior and source wiring only; not Android network or JNI integration evidence. */
class NetworkRecoveryTest {
    @Test fun successorAndCancellationWithdrawLateProbeResults() {
        val gate = NetworkRecoveryGate()
        val first = gate.changed()
        assertTrue(gate.current(first))
        val second = gate.changed()
        assertFalse(gate.current(first))
        assertTrue(gate.current(second))
        gate.cancel()
        assertFalse(gate.current(second))
        val laterNetwork = gate.changed()
        assertTrue(gate.current(laterNetwork))
    }

    @Test fun notificationCompletionAndTimeoutAreSingleUseAndCannotReleaseSuccessor() {
        val gate = NetworkRecoveryGate()
        val first = gate.changed()
        assertTrue(gate.awaitingNotification)
        val successor = gate.changed()
        assertFalse(gate.notified(first))
        assertTrue(gate.awaitingNotification)
        // The bounded notification timeout uses the same single-use completion.
        assertTrue(gate.notified(successor))
        assertFalse(gate.awaitingNotification)
        assertFalse(gate.notified(successor))
        val cancelled = gate.changed()
        gate.cancel()
        assertFalse(gate.awaitingNotification)
        assertFalse(gate.notified(cancelled))
    }

    @Test fun defaultNetworkHintsNotifyBeforeChecksAndCoalesce() {
        val source = source("SameHostNetworkMonitor.kt")
        val task = source.substringAfter("private val task = Runnable").substringBefore("private val periodic")
        assertTrue(task.indexOf("onNetworkChanged()") < task.indexOf("check()"))
        assertTrue(source.contains("networkChangePending = networkChangePending || networkChanged"))
        assertTrue(source.contains("if (!checkScheduled)"))
        assertTrue(source.contains("owner != generation"))
        assertTrue(source.contains("if (network != lastNetwork) return@post"))
        assertTrue(source.contains("override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties)"))
        assertTrue(source.contains("linkSignature != lastLinkSignature"))
        assertEquals(3, Regex("lastLinkSignature = null").findAll(source).count())
        assertTrue(source.substringAfter("override fun onLost(").substringBefore("override fun onCapabilitiesChanged(").contains("lastLinkSignature = null"))
        assertTrue(source.substringAfter("fun stop()").contains("lastLinkSignature = null"))
    }

    @Test fun linkPropertiesSignatureIsCompactAndOrderIndependent() {
        val first = formatLinkPropertiesSignature(
            interfaceName = "wlan0",
            linkAddresses = listOf("192.168.1.10/24", "fe80::1/64"),
            dnsServers = listOf("8.8.8.8", "1.1.1.1"),
        )
        val reordered = formatLinkPropertiesSignature(
            interfaceName = "wlan0",
            linkAddresses = listOf("fe80::1/64", "192.168.1.10/24"),
            dnsServers = listOf("1.1.1.1", "8.8.8.8"),
        )
        val changedIp = formatLinkPropertiesSignature(
            interfaceName = "wlan0",
            linkAddresses = listOf("192.168.1.11/24", "fe80::1/64"),
            dnsServers = listOf("1.1.1.1", "8.8.8.8"),
        )
        val changedDns = formatLinkPropertiesSignature(
            interfaceName = "wlan0",
            linkAddresses = listOf("192.168.1.10/24", "fe80::1/64"),
            dnsServers = listOf("9.9.9.9", "1.1.1.1"),
        )
        val changedIface = formatLinkPropertiesSignature(
            interfaceName = "rmnet0",
            linkAddresses = listOf("192.168.1.10/24", "fe80::1/64"),
            dnsServers = listOf("1.1.1.1", "8.8.8.8"),
        )
        val nullIface = formatLinkPropertiesSignature(null, emptyList(), emptyList())

        assertEquals(first, reordered)
        assertNotEquals(first, changedIp)
        assertNotEquals(first, changedDns)
        assertNotEquals(first, changedIface)
        assertEquals("||", nullIface)
    }

    @Test fun deadIrohCarrierIsStoppedBeforeRecoveryAndTimeoutTriggersRecovery() {
        val activity = source("MainActivity.kt")
        val hasTransport = activity.substringAfter("private fun hasIrohTransport(binding: IrohDeviceBinding)")
            .substringBefore("private fun transportFor(")
        assertTrue(hasTransport.contains("irohController.status(it.requestId) == IrohTransportStatus.READY"))

        val recover = activity.substringAfter("fun recover()").substringBefore("networkRecoveryTimeout?.let")
        val stopIdx = recover.indexOf("if (requested.iroh != null) stopIrohTransport()")
        val schedIdx = recover.indexOf("scheduleAutomaticRecovery()")
        assertTrue(stopIdx >= 0 && schedIdx > stopIdx)

        val renew = activity.substringAfter("private fun renewSessionFromPage(").substringBefore("private fun cancelPageSessionRenewal(")
        val renewFailure = renew.substringAfter(") { disposition ->")
        assertTrue(renewFailure.contains("disposition == RestoreFailureDisposition.RETRY_TRANSIENT && device.iroh != null"))
        assertTrue(renewFailure.contains("stopIrohTransport()"))

        val timeout = activity.substringAfter("val notificationTimeout = object : Runnable")
            .substringBefore("networkNotificationTimeout = notificationTimeout")
        assertTrue(timeout.contains("if (!networkRecoveryGate.notified(owner)) return"))
        assertTrue(timeout.contains("generation != restoreGeneration || !activityResumed || isFinishing || isDestroyed"))
        assertTrue(timeout.contains("checkNetworkRecovery(owner, generation)"))
        assertTrue(timeout.contains("checkSameHostConnection()"))
    }

    @Test fun probeUsesShorterReadTimeoutThanAuthRequestsAndAllowsIrohHealBudget() {
        val remote = nativeAuthTimeouts("example.r8.cpolar.cn")
        val iroh = nativeAuthTimeouts("${"a".repeat(32)}.${"b".repeat(32)}.iroh.localhost")
        val lan = nativeAuthTimeouts("192.168.1.20")
        assertEquals(8_000, remote.probeReadMs)
        assertEquals(14_000, remote.irohProbeReadMs)
        assertEquals(30_000, remote.authReadMs)
        assertEquals(remote.probeReadMs, iroh.probeReadMs)
        assertEquals(remote.irohProbeReadMs, iroh.irohProbeReadMs)
        assertEquals(5_000, lan.probeReadMs)
        assertEquals(5_000, lan.irohProbeReadMs)
        val authSource = source("NativeAuthClient.kt")
        val probeMethod = authSource.substringAfter("fun probe(").substringBefore("fun fetchPairingCa(")
        assertTrue(probeMethod.contains("IrohDeviceBinding.isIrohHost(origin.host)"))
        assertTrue(probeMethod.contains("timeouts.irohProbeReadMs"))
        assertTrue(probeMethod.contains("timeouts.probeReadMs"))
    }

    @Test fun newerAcceptedTaskDropsOlderDeferredTask() {
        var rejectFirst = true
        val executed = mutableListOf<String>()
        val scheduledRetries = mutableListOf<Runnable>()
        val executor = java.util.concurrent.Executor { runnable ->
            if (rejectFirst) {
                rejectFirst = false
                throw java.util.concurrent.RejectedExecutionException("full")
            }
            runnable.run()
        }
        val scheduler = LatestProbeScheduler(
            delegate = executor,
            dispatch = { runnable -> runnable.run() },
            scheduleRetry = { _, runnable -> scheduledRetries.add(runnable) },
        )
        scheduler.submit { executed.add("older") }
        scheduler.submit { executed.add("newer") }
        scheduledRetries.forEach { it.run() }
        assertEquals(listOf("newer"), executed)
    }

    @Test fun recoveryIsBoundedAuthenticatedAndDoesNotDependOnCrossHostPreference() {
        val source = source("MainActivity.kt")
        val recovery = source.substringAfter("private fun onDefaultNetworkChanged()").substringBefore("private var capturedDraft")
        assertTrue(recovery.contains("irohController.notifyNetworkChange"))
        assertFalse(recovery.contains("if (activeIroh != null)"))
        assertFalse(recovery.contains("automaticSameHost()"))
        assertTrue(recovery.contains("val timeoutMs = if (requested.iroh != null) 15_000L else 10_000L"))
        assertTrue(recovery.contains("postDelayed(timeout, timeoutMs)"))
        assertTrue(recovery.contains("val probeStarted = java.util.concurrent.atomic.AtomicBoolean(false)"))
        assertTrue(recovery.contains("if (probeStarted.get() && current()) recover()"))
        assertTrue(recovery.contains("fun workerCurrent(): Boolean = networkRecoveryGate.current(owner) && !cancellation.isCancelled"))
        val worker = recovery.substringAfter("networkProbeScheduler.submit {").substringBefore("NativeAuthClient.probe")
        assertTrue(worker.trimStart().startsWith("if (!workerCurrent())"))
        assertTrue(recovery.contains("probeStarted.set(true)"))
        assertTrue(recovery.contains("recoveryCancelledBrowser !== browser && !showingSetup"))
        assertTrue(recovery.contains("pendingConnection == null && !restoreAttemptGate.restorePending"))
        assertTrue(recovery.contains("networkProbeScheduler.submit"))
        assertTrue(recovery.contains("NativeAuthClient.probe"))
        assertTrue(recovery.contains("transportFor(requested.origin)"))
        assertTrue(recovery.contains("generation == restoreGeneration"))
        assertTrue(recovery.contains("PairedDeviceStatusPolicy.mayApplyResult(it, requested)"))
        assertTrue(recovery.contains("recoveryCancelledBrowser === browser"))
        assertTrue(recovery.contains("recoveryAttempt >= RECOVERY_DELAYS_MS.size"))
        assertTrue(recovery.contains("scheduleAutomaticRecovery()"))
        assertTrue(recovery.contains("handleDeviceRevoked()"))
        assertFalse(recovery.contains("pairedDeviceStore.remove"))
        assertFalse(recovery.contains("credentialStore("))
    }

    @Test fun boundedExecutorRetainsOnlyNewestRejectedProbeAndSkipsStaleOwners() {
        val executor = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1))
        try {
            val gate = NetworkRecoveryGate()
            val executed = AtomicReference<Int?>(null)
            val ranCount = AtomicInteger(0)
            val blockFirst = CountDownLatch(1)
            val firstEntered = CountDownLatch(1)
            val thirdDone = CountDownLatch(1)
            val scheduler = LatestProbeScheduler(executor, dispatch = { runnable -> runnable.run() })

            val first = gate.changed()
            scheduler.submit {
                firstEntered.countDown()
                blockFirst.await(5, TimeUnit.SECONDS)
                if (gate.current(first)) { executed.set(first); ranCount.incrementAndGet() }
            }
            assertTrue(firstEntered.await(5, TimeUnit.SECONDS))

            val second = gate.changed()
            scheduler.submit {
                if (gate.current(second)) { executed.set(second); ranCount.incrementAndGet() }
            }

            // Third submission overflows the size-1 queue and must run once the worker frees.
            val third = gate.changed()
            scheduler.submit {
                if (gate.current(third)) {
                    executed.set(third)
                    ranCount.incrementAndGet()
                    thirdDone.countDown()
                }
            }

            blockFirst.countDown()
            assertTrue(thirdDone.await(5, TimeUnit.SECONDS))
            assertEquals(third, executed.get())
            assertEquals(1, ranCount.get())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test fun cancellingCoalescingSchedulerPreventsDeferredProbeFromReviving() {
        val executor = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1))
        try {
            val gate = NetworkRecoveryGate()
            val blockFirst = CountDownLatch(1)
            val firstEntered = CountDownLatch(1)
            val secondDone = CountDownLatch(1)
            val thirdRan = AtomicInteger(0)
            val scheduler = LatestProbeScheduler(executor, dispatch = { runnable -> runnable.run() })

            val first = gate.changed()
            scheduler.submit {
                firstEntered.countDown()
                blockFirst.await(5, TimeUnit.SECONDS)
                if (gate.current(first)) thirdRan.incrementAndGet()
            }
            assertTrue(firstEntered.await(5, TimeUnit.SECONDS))

            scheduler.submit { secondDone.countDown() }
            val third = gate.changed()
            scheduler.submit {
                if (gate.current(third)) thirdRan.incrementAndGet()
            }

            gate.cancel()
            scheduler.cancel()
            blockFirst.countDown()
            executor.shutdown()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
            assertEquals("Cancelled queued task must not run", 1L, secondDone.count)
            assertEquals(0, thirdRan.get())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test fun externalFullExecutorRetriesBoundedWithoutStackOverflowAndShutdownDropsRetry() {
        val executor = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1))
        try {
            val release = CountDownLatch(1)
            val entered = CountDownLatch(1)
            executor.execute {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            // Fill the size-1 queue outside the scheduler so activeCount stays 0.
            executor.execute { release.await(5, TimeUnit.SECONDS) }

            val retries = AtomicInteger(0)
            val ran = AtomicInteger(0)
            val scheduler = LatestProbeScheduler(
                delegate = executor,
                dispatch = { runnable -> runnable.run() },
                scheduleRetry = { _, runnable -> retries.incrementAndGet(); runnable.run() },
            )
            scheduler.submit { ran.incrementAndGet() }
            assertEquals(LatestProbeScheduler.MAX_EXTERNAL_RETRIES, retries.get())
            assertEquals(0, ran.get())

            release.countDown()
            executor.shutdown()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))

            val shutdownRetries = AtomicInteger(0)
            val shutdownScheduler = LatestProbeScheduler(
                delegate = executor,
                dispatch = { runnable -> runnable.run() },
                scheduleRetry = { _, runnable -> shutdownRetries.incrementAndGet(); runnable.run() },
            )
            shutdownScheduler.submit { ran.incrementAndGet() }
            assertEquals(0, shutdownRetries.get())
            assertEquals(0, ran.get())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test fun sharedOrdinaryWorkWakesLatestProbeWithoutDependingOnRetryBudget() {
        val executor = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1))
        val release = CountDownLatch(1)
        try {
            val entered = CountDownLatch(1)
            val newestDone = CountDownLatch(1)
            val ran = mutableListOf<String>()
            val retries = AtomicInteger(0)
            val scheduler = LatestProbeScheduler(
                delegate = executor,
                dispatch = { it.run() },
                // Virtualize the old 4 x 250 ms budget while ordinary work remains blocked.
                scheduleRetry = { _, runnable -> retries.incrementAndGet(); runnable.run() },
            )
            scheduler.externalExecutor.execute {
                entered.countDown()
                assertTrue(release.await(5, TimeUnit.SECONDS))
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            scheduler.externalExecutor.execute { }
            assertEquals(1, executor.queue.size)
            scheduler.submit { synchronized(ran) { ran.add("older") } }
            scheduler.submit {
                synchronized(ran) { ran.add("newest") }
                newestDone.countDown()
            }
            // Tracked physical completion is the wakeup, not another timer or network event.
            assertEquals(1L, newestDone.count)
            assertEquals(1, executor.queue.size)
            release.countDown()
            assertTrue("The final probe must wake after ordinary work exits", newestDone.await(5, TimeUnit.SECONDS))
            assertEquals(0, retries.get())
            executor.shutdown()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
            assertEquals(listOf("newest"), synchronized(ran) { ran.toList() })
        } finally {
            release.countDown()
            executor.shutdownNow()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test fun cancelFencesProbeAlreadyPoppedByOrdinaryWorkerCompletion() {
        val executor = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1))
        val release = CountDownLatch(1)
        try {
            val entered = CountDownLatch(1)
            val dispatched = CountDownLatch(1)
            val popped = AtomicReference<Runnable?>(null)
            val ran = AtomicInteger(0)
            val scheduler = LatestProbeScheduler(executor, dispatch = {
                popped.set(it)
                dispatched.countDown()
            })
            scheduler.externalExecutor.execute {
                entered.countDown()
                assertTrue(release.await(5, TimeUnit.SECONDS))
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            scheduler.externalExecutor.execute { }
            scheduler.submit { ran.incrementAndGet() }
            release.countDown()
            assertTrue(dispatched.await(5, TimeUnit.SECONDS))
            scheduler.cancel()
            requireNotNull(popped.get()).run()
            executor.shutdown()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
            assertEquals(0, ran.get())
        } finally {
            release.countDown()
            executor.shutdownNow()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test fun ordinaryExecutorPreservesRejectionAndReleasesFailedSubmissionSlot() {
        var reject = true
        val delegate = java.util.concurrent.Executor {
            if (reject) throw java.util.concurrent.RejectedExecutionException("full")
            it.run()
        }
        val retries = mutableListOf<Runnable>()
        val scheduler = LatestProbeScheduler(delegate, dispatch = { it.run() },
            scheduleRetry = { _, runnable -> retries.add(runnable) })
        assertThrows(java.util.concurrent.RejectedExecutionException::class.java) {
            scheduler.externalExecutor.execute { fail("Rejected ordinary work must not run") }
        }
        scheduler.submit { }
        assertEquals("Failed ordinary submission must not retain a physical slot", 1, retries.size)
        scheduler.cancel()
        retries.single().run()
        reject = false
        val ran = AtomicInteger(0)
        scheduler.externalExecutor.execute { ran.incrementAndGet() }
        scheduler.submit { ran.incrementAndGet() }
        assertEquals(2, ran.get())
    }

    @Test fun activityRoutesOrdinaryWorkThroughSharedSchedulerWithoutReplacingCredentialGate() {
        val activity = source("MainActivity.kt")
        val check = activity.substringAfter("private fun checkSameHostConnection()")
            .substringBefore("private fun requestSameHostSwitch(")
        assertTrue(check.contains("restoreWorkGate.submit("))
        assertTrue(check.contains("workExecutor = networkProbeScheduler.externalExecutor"))
        assertFalse(check.contains("workExecutor = sameHostProbeExecutor"))
        assertTrue(activity.contains("delegate = sameHostProbeExecutor"))
    }

    @Test fun cancelBlocksAlreadyDequeuedDeferredTaskBeforeDispatchRuns() {
        val executor = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1))
        try {
            val releaseFirst = CountDownLatch(1)
            val firstEntered = CountDownLatch(1)
            val secondDone = CountDownLatch(1)
            val dispatched = mutableListOf<Runnable>()
            val thirdRan = AtomicInteger(0)
            val scheduler = LatestProbeScheduler(
                delegate = executor,
                dispatch = { runnable -> synchronized(dispatched) { dispatched.add(runnable) } },
            )

            scheduler.submit {
                firstEntered.countDown()
                releaseFirst.await(5, TimeUnit.SECONDS)
            }
            assertTrue(firstEntered.await(5, TimeUnit.SECONDS))
            scheduler.submit { secondDone.countDown() }
            scheduler.submit { thirdRan.incrementAndGet() }

            releaseFirst.countDown()
            assertTrue(secondDone.await(5, TimeUnit.SECONDS))
            // Wait for the first task's finally block to enqueue the already-popped runnable.
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (synchronized(dispatched) { dispatched.isEmpty() } && System.nanoTime() < deadline) {
                Thread.sleep(10)
            }
            val popped = synchronized(dispatched) { dispatched.toList() }
            assertEquals(1, popped.size)
            scheduler.cancel()
            popped.forEach { it.run() }
            executor.shutdown()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
            assertEquals(0, thirdRan.get())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test fun nonRejectedThrowableDoesNotLeakActiveCount() {
        var throwOnce = true
        val executor = java.util.concurrent.Executor { runnable ->
            if (throwOnce) {
                throwOnce = false
                throw IllegalStateException("boom")
            }
            runnable.run()
        }
        val retries = AtomicInteger(0)
        val ran = AtomicInteger(0)
        val scheduler = LatestProbeScheduler(
            delegate = executor,
            dispatch = { runnable -> runnable.run() },
            scheduleRetry = { _, runnable -> retries.incrementAndGet(); runnable.run() },
        )
        assertThrows(IllegalStateException::class.java) { scheduler.submit { ran.incrementAndGet() } }
        scheduler.submit { ran.incrementAndGet() }
        assertEquals(1, ran.get())
        assertEquals(0, retries.get())
    }

    private fun source(name: String) = File("src/main/java/io/github/sayach/dshmobile/$name").readText()
}
