package io.github.sayach.dshmobile

import android.content.Context
import android.os.SystemClock
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.security.KeyStore
import java.security.cert.X509Certificate
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.fail

/**
 * One native HTTPS/SSE fixture for the island device tests.
 *
 * `strict` keeps the full request validation used by the foreground-stream
 * regression: exact `native-renew` JSON keys, Origin + Sec-Fetch-Site, both SSE
 * cookies and the heartbeat writer. The resident-recovery regression runs the
 * same server with `strict = false` and `polling = true`, which also exposes the
 * `device-revoked` push and the polling snapshot route it needs.
 */
internal class NativeSseFixture(
    private val instrumentationContext: Context,
    private val strict: Boolean = true,
    private val polling: Boolean = false,
    private val heartbeat: Boolean = false,
) : Closeable {
    private val deviceToken = "d".repeat(43)
    @Volatile private var sessionToken = "s".repeat(43)
    private val csrfToken = "c".repeat(43)
    private val certificate: X509Certificate
    private val serverSocket: SSLServerSocket
    private val closed = AtomicBoolean(false)
    private val heartbeatWriter = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "dsh-test-sse-heartbeat").apply { isDaemon = true }
    }
    private val outputLock = Any()
    private val serverThread: Thread
    private val requestWorkers = Executors.newFixedThreadPool(4)
    private val clientSockets = ConcurrentHashMap.newKeySet<SSLSocket>()
    val eventConnected = CountDownLatch(1)
    val heartbeatCount = AtomicInteger()
    val progressEventCount = AtomicInteger()
    val eventConnectionCount = AtomicInteger()
    val snapshotRequestCount = AtomicInteger()
    val renewCount = AtomicInteger()
    /** Make the next task snapshot requests answer 401, as an expired/evicted session does. */
    val tasksUnauthorized = AtomicInteger()
    val eventPaths: MutableList<String> = Collections.synchronizedList(mutableListOf())
    // Names the resident-recovery regression already reads.
    val polls = snapshotRequestCount
    val streams = eventConnectionCount
    @Volatile private var eventSocket: SSLSocket? = null
    @Volatile private var eventOutput: BufferedOutputStream? = null
    @Volatile private var fixtureFailure: Throwable? = null
    @Volatile var latest: String = JSONObject().put("version", 1).put("generatedAt", 0)
        .put("tasks", JSONArray()).toString()
    /** Host error code the next renew answers with 401, for revocation cleanup tests. */
    @Volatile var renewError: String? = null
    val origin: GatewayOrigin
    val peer: PairedDeviceRecord

    init {
        val password = KEYSTORE_PASSWORD.toCharArray()
        val keyStore = KeyStore.getInstance("PKCS12").apply {
            instrumentationContext.assets.open(KEYSTORE_ASSET).use { load(it, password) }
        }
        certificate = keyStore.getCertificate(KEY_ALIAS) as X509Certificate
        certificate.checkValidity()
        val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(keyStore, password)
        }.keyManagers
        val tls = SSLContext.getInstance("TLS").apply { init(keyManagers, null, null) }
        serverSocket = (tls.serverSocketFactory.createServerSocket(0, 8, InetAddress.getByName("127.0.0.1")) as SSLServerSocket).apply {
            soTimeout = 1_000
        }
        origin = requireNotNull(GatewayOrigin.parse("https://127.0.0.1:" + serverSocket.localPort))
        peer = PairedDeviceRecord(
            instanceId = PairingTrust.fingerprint(certificate),
            deviceId = (if (strict) "1" else "2").repeat(32),
            displayName = if (strict) "Background live test" else "Resident recovery fixture",
            mode = AccessMode.LAN,
            origin = origin,
            deviceToken = deviceToken,
            expiresAt = System.currentTimeMillis() + 600_000,
            caCertificate = certificate.encoded,
            lastConnectedAt = null,
            lastReachableAt = null,
            status = PairedDeviceStatus.UNKNOWN,
        )
        serverThread = Thread(::serve, "dsh-test-https-sse").apply { isDaemon = true; start() }
    }

    fun deviceRecord(): PairedDeviceRecord = peer

    fun setSnapshotForPolling(payload: String) { latest = payload }

    fun pushSnapshot(payload: String) = push(payload)

    fun push(payload: String) {
        latest = payload
        check(eventConnected.await(TIMEOUT_MS, TimeUnit.MILLISECONDS)) { "SSE endpoint never connected" }
        synchronized(outputLock) {
            val output = requireNotNull(eventOutput) { "SSE connection closed" }
            output.write(("event: task-progress\ndata: " + payload + "\n\n").toByteArray(Charsets.UTF_8))
            output.flush()
            progressEventCount.incrementAndGet()
        }
        assertHealthy()
    }

    fun pushCompletion(sessionId: String, turn: Int) {
        check(eventConnected.await(TIMEOUT_MS, TimeUnit.MILLISECONDS)) { "SSE endpoint never connected" }
        val payload = JSONObject().put("sessionId", sessionId).put("turn", turn).toString()
        synchronized(outputLock) {
            val output = requireNotNull(eventOutput) { "SSE connection closed" }
            output.write(("event: task-notify\ndata: " + payload + "\n\n").toByteArray(Charsets.UTF_8))
            output.flush()
        }
        assertHealthy()
    }

    fun pushDeviceRevoked() = synchronized(outputLock) {
        requireNotNull(eventOutput) { "SSE connection closed" }
            .write("event: device-revoked\ndata: \n\n".toByteArray(Charsets.UTF_8))
        requireNotNull(eventOutput).flush()
    }

    fun awaitHeartbeatAfter(count: Int) {
        val deadline = SystemClock.elapsedRealtime() + TIMEOUT_MS
        while (SystemClock.elapsedRealtime() < deadline) {
            assertHealthy()
            if (eventConnected.count == 0L && heartbeatCount.get() > count) return
            SystemClock.sleep(40)
        }
        fail("SSE heartbeat did not advance from " + count + " (current=" + heartbeatCount.get() + ")")
    }

    fun assertHealthy() {
        fixtureFailure?.let { throw AssertionError("HTTPS fixture rejected a request", it) }
    }

    private fun serve() {
        while (!closed.get()) {
            try {
                val socket = serverSocket.accept() as SSLSocket
                clientSockets += socket
                // Probes, snapshot reads and SSE handshakes can overlap in the real App.
                requestWorkers.execute {
                    try { handle(socket) }
                    catch (_: java.net.SocketTimeoutException) { /* An idle TLS peer is not a route failure. */ }
                    catch (failure: javax.net.ssl.SSLHandshakeException) {
                        // MainActivity may make an ordinary WebView/probe preconnect which
                        // rejects this test-only CA before sending any HTTP request. Native
                        // pinned requests still have to pass every route/auth assertion.
                        if (!closed.get() && !(polling && failure.message.orEmpty().contains("CERTIFICATE_UNKNOWN"))) {
                            fixtureFailure = failure
                        }
                    }
                    catch (failure: Throwable) { if (!closed.get()) fixtureFailure = failure }
                    finally {
                        if (socket !== eventSocket) { runCatching { socket.close() }; clientSockets -= socket }
                    }
                }
            } catch (_: java.net.SocketTimeoutException) {
                // Check the close flag on the next accept timeout.
            } catch (failure: Throwable) {
                if (!closed.get()) fixtureFailure = failure
                break
            }
        }
    }

    private fun handle(socket: SSLSocket) {
        socket.soTimeout = 15_000
        val input = BufferedInputStream(socket.inputStream)
        val request = readLine(input)?.split(' ') ?: throw IOException("empty request")
        if (request.size != 3) throw IOException("malformed request line")
        val headers = linkedMapOf<String, String>()
        while (true) {
            val line = readLine(input) ?: throw IOException("incomplete request headers")
            if (line.isEmpty()) break
            val separator = line.indexOf(':')
            if (separator <= 0) throw IOException("malformed request header")
            headers[line.substring(0, separator).trim().lowercase()] = line.substring(separator + 1).trim()
        }
        when {
            request[0] == "POST" && request[1] == "/mobile-access/auth/native-renew" -> handleRenew(socket, input, headers)
            request[0] == "GET" && request[1] == "/mobile-access/background-events" -> handleEvents(socket, headers)
            strict && polling && request[0] == "POST" && request[1] == "/mobile-access/auth/native-probe" -> {
                validateDeviceRequest(input, headers)
                val body = JSONObject().put("instanceId", PairingTrust.fingerprint(certificate))
                    .put("deviceId", peer.deviceId).put("deviceExpiresAt", System.currentTimeMillis() + 3_600_000L)
                writeResponse(socket, "application/json; charset=utf-8", body.toString().toByteArray(Charsets.UTF_8))
            }
            polling && request[0] == "GET" && request[1] == "/mobile-access/tasks" -> {
                val cookies = headers["cookie"].orEmpty()
                if (strict) {
                    if (headers["origin"] != origin.serialized || !cookies.contains("dsh_ma_session=" + sessionToken)) {
                        throw IOException("polling authentication headers mismatch")
                    }
                } else {
                    check(cookies.contains("dsh_ma_session=$sessionToken"))
                }
                snapshotRequestCount.incrementAndGet()
                if (tasksUnauthorized.getAndDecrement() > 0) {
                    writeResponse(socket, "application/json; charset=utf-8", "{}".toByteArray(Charsets.UTF_8), "401 Unauthorized")
                    return
                }
                writeResponse(socket, "application/json; charset=utf-8", latest.toByteArray(Charsets.UTF_8))
            }
            else -> throw IOException("unexpected route " + request[0] + " " + request[1] + "; no page/document routes are served")
        }
    }

    private fun validateDeviceRequest(input: BufferedInputStream, headers: Map<String, String>) {
        val length = headers["content-length"]?.toIntOrNull() ?: throw IOException("renew request lacks Content-Length")
        if (length !in 1..4096) throw IOException("renew request length out of bounds")
        val bytes = ByteArray(length)
        DataInputStream(input).readFully(bytes)
        val request = JSONObject(bytes.toString(Charsets.UTF_8))
        if (request.optString("deviceToken") != deviceToken) {
            throw IOException("native-renew JSON did not match the disposable device token")
        }
        if (strict) {
            val keys = mutableSetOf<String>()
            val iterator = request.keys()
            while (iterator.hasNext()) keys += iterator.next()
            if (keys != setOf("deviceToken")) throw IOException("native-renew JSON did not match the disposable device token")
            if (headers["origin"] != origin.serialized || headers["sec-fetch-site"] != "same-origin") {
                throw IOException("native-renew origin headers mismatch")
            }
        } else {
            check(headers["origin"] == origin.serialized)
        }
    }

    private fun handleRenew(socket: SSLSocket, input: BufferedInputStream, headers: Map<String, String>) {
        validateDeviceRequest(input, headers)
        val generation = renewCount.incrementAndGet()
        sessionToken = "s$generation".padEnd(43, 's')
        renewError?.let { error ->
            writeResponse(
                socket, "application/json; charset=utf-8",
                JSONObject().put("error", error).toString().toByteArray(Charsets.UTF_8),
                "401 Unauthorized",
            )
            return
        }
        val response = JSONObject()
            .put("instanceId", peer.instanceId)
            .put("deviceId", peer.deviceId)
            .put("sessionToken", sessionToken)
            .put("csrfToken", csrfToken)
            .put("sessionExpiresAt", System.currentTimeMillis() + 60 * 60_000L)
            .toString().toByteArray(Charsets.UTF_8)
        writeResponse(socket, "application/json; charset=utf-8", response)
    }

    private fun handleEvents(socket: SSLSocket, headers: Map<String, String>) {
        val cookies = headers["cookie"].orEmpty()
        if (strict) {
            if (headers["accept"]?.contains("text/event-stream") != true ||
                headers["origin"] != origin.serialized || headers["sec-fetch-site"] != "same-origin" ||
                !cookies.contains("dsh_ma_session=" + sessionToken) ||
                !cookies.contains("__Host-dsh_ma_session=" + sessionToken)
            ) throw IOException("background SSE authentication headers mismatch")
        } else {
            check(headers["origin"] == origin.serialized)
            check(cookies.contains("dsh_ma_session=$sessionToken"))
        }
        eventPaths += "/mobile-access/background-events"
        val output = BufferedOutputStream(socket.outputStream)
        synchronized(outputLock) {
            runCatching { eventOutput?.close() }
            runCatching { eventSocket?.close() }
            eventSocket = socket
            eventOutput = output
            output.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n".toByteArray(Charsets.US_ASCII))
            output.flush()
        }
        eventConnectionCount.incrementAndGet()
        eventConnected.countDown()
        if (!heartbeat || eventConnectionCount.get() != 1) return
        heartbeatWriter.scheduleAtFixedRate({
            synchronized(outputLock) {
                val target = eventOutput ?: return@synchronized
                try {
                    target.write(": heartbeat\n\n".toByteArray(Charsets.US_ASCII))
                    target.flush()
                    heartbeatCount.incrementAndGet()
                } catch (failure: IOException) {
                    if (polling) {
                        // Real Activity onStop intentionally closes this stream; a resume opens another.
                        runCatching { eventSocket?.close() }
                        eventSocket = null
                        eventOutput = null
                    } else if (!closed.get()) fixtureFailure = failure
                }
            }
        }, 250, 1_000, TimeUnit.MILLISECONDS)
    }

    private fun writeResponse(socket: SSLSocket, contentType: String, body: ByteArray, status: String = "200 OK") {
        val output = BufferedOutputStream(socket.outputStream)
        output.write(("HTTP/1.1 " + status + "\r\nContent-Type: " + contentType + "\r\nContent-Length: " + body.size + "\r\nConnection: close\r\n\r\n").toByteArray(Charsets.US_ASCII))
        output.write(body)
        output.flush()
    }

    private fun readLine(input: BufferedInputStream): String? {
        val bytes = ByteArrayOutputStream()
        while (true) {
            val value = input.read()
            if (value < 0) return if (bytes.size() == 0) null else String(bytes.toByteArray(), Charsets.ISO_8859_1)
            if (value == 10) {
                val line = bytes.toByteArray()
                val length = if (line.lastOrNull() == 13.toByte()) line.size - 1 else line.size
                return String(line, 0, length, Charsets.ISO_8859_1)
            }
            bytes.write(value)
            if (bytes.size() > 16 * 1024) throw IOException("TLS request header too long")
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        heartbeatWriter.shutdownNow()
        synchronized(outputLock) {
            runCatching { eventOutput?.close() }
            eventOutput = null
            runCatching { eventSocket?.close() }
            eventSocket = null
        }
        runCatching { serverSocket.close() }
        clientSockets.forEach { runCatching { it.close() } }
        requestWorkers.shutdownNow()
        check(requestWorkers.awaitTermination(2, TimeUnit.SECONDS)) { "HTTPS request workers leaked" }
        serverThread.join(2_000)
        check(!serverThread.isAlive) { "HTTPS fixture thread leaked" }
    }

    private companion object {
        const val KEYSTORE_ASSET = "background-live-test-server.p12"
        const val KEY_ALIAS = "background-live-test-server"
        const val KEYSTORE_PASSWORD = "dsh-mobile-test-only"
        const val TIMEOUT_MS = 30_000L
    }
}
