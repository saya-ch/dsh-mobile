package io.github.sayach.dshmobile

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream

class NativeAuthClientTest {
    private val origin = GatewayOrigin.parse("https://example.r8.cpolar.cn")!!
    private val instanceId = "a".repeat(64)
    private val now = 1_700_000_000_000L

    @Test
    fun optionalInstallationIdentityIsStrictAndBackwardsCompatible() {
        assertNull(parseSession(validPairResponse(), true).installationId)
        assertEquals("b".repeat(64), parseSession(validPairResponse().put("installationId", "b".repeat(64)), true).installationId)
        assertEquals("b".repeat(64), parseSession(validRenewResponse().put("installationId", "b".repeat(64)), false).installationId)
        val probe = validProbeResponse().put("installationId", "b".repeat(64))
        assertEquals("b".repeat(64), parseNativeProbeResponse(ByteArrayInputStream(probe.toString().toByteArray()), origin, instanceId, now).installationId)
        listOf(JSONObject.NULL, 1, "", "B".repeat(64), "b".repeat(63)).forEach { bad ->
            assertThrows(NativeAuthFailure::class.java) { parseSession(validPairResponse().put("installationId", bad), true) }
            assertThrows(NativeAuthFailure::class.java) {
                parseNativeProbeResponse(ByteArrayInputStream(validProbeResponse().put("installationId", bad).toString().toByteArray()), origin, instanceId, now)
            }
        }
        assertThrows(NativeAuthFailure::class.java) {
            parseSession(validPairResponse().put("installationId", "b".repeat(64)).put("instanceId", "b".repeat(64)), true)
        }
    }

    @Test
    fun optionalIrohRelayUrlsAreStrictAndBackwardsCompatible() {
        val canonical = listOf("https://relay-a.example.com/", "https://relay-b.example.com:8443/")
        val canonicalArray = JSONArray(canonical)

        // Absent -> null (legacy server without relay sync capability).
        assertNull(parseSession(validPairResponse(), true).irohRelayUrls)
        assertNull(parseSession(validRenewResponse(), false).irohRelayUrls)
        assertNull(parseProbe(validProbeResponse()).irohRelayUrls)

        // Empty list -> valid emptyList() (default n0 relay mode).
        assertEquals(emptyList<String>(), parseSession(validPairResponse().put("irohRelay", JSONArray()), true).irohRelayUrls)
        assertEquals(emptyList<String>(), parseSession(validRenewResponse().put("irohRelay", JSONArray()), false).irohRelayUrls)
        assertEquals(emptyList<String>(), parseProbe(validProbeResponse().put("irohRelay", JSONArray())).irohRelayUrls)

        // Canonical list preserved verbatim.
        assertEquals(canonical, parseSession(validPairResponse().put("irohRelay", canonicalArray), true).irohRelayUrls)
        assertEquals(canonical, parseSession(validRenewResponse().put("irohRelay", canonicalArray), false).irohRelayUrls)
        assertEquals(canonical, parseProbe(validProbeResponse().put("irohRelay", canonicalArray)).irohRelayUrls)

        val tooMany = JSONArray((1..9).map { "https://r$it.example.com/" })
        val oversized = JSONArray((1..8).map { "https://${"a".repeat(55)}-$it.example.com/" })
        val invalidValues: List<Any> = listOf(
            "https://relay.example.com/",
            JSONObject.NULL,
            42,
            JSONObject(),
            JSONArray().put(42),
            JSONArray().put(JSONObject.NULL),
            JSONArray().put("http://relay.example.com/"),
            JSONArray().put("https://127.0.0.1/"),
            JSONArray().put("https://[::1]/"),
            JSONArray().put("https://relay.example.com"),
            JSONArray().put("https://RELAY.example.com/"),
            JSONArray().put("https://relay.example.com:443/"),
            JSONArray().put("https://relay.example.com/").put("https://relay.example.com/"),
            tooMany,
            oversized,
        )
        invalidValues.forEach { bad ->
            assertEquals(
                NativeAuthFailureKind.INVALID_RESPONSE,
                assertThrows("pair should reject $bad", NativeAuthFailure::class.java) {
                    parseSession(validPairResponse().put("irohRelay", bad), true)
                }.kind,
            )
            assertEquals(
                NativeAuthFailureKind.INVALID_RESPONSE,
                assertThrows("renew should reject $bad", NativeAuthFailure::class.java) {
                    parseSession(validRenewResponse().put("irohRelay", bad), false)
                }.kind,
            )
            assertEquals(
                NativeAuthFailureKind.INVALID_RESPONSE,
                assertThrows("probe should reject $bad", NativeAuthFailure::class.java) {
                    parseProbe(validProbeResponse().put("irohRelay", bad))
                }.kind,
            )
        }
    }

    @Test
    fun nativeAuthRequestsOptInToPolicyAwareRelaySyncWithoutRealNetwork() {
        for (operation in listOf("pair", "renew", "probe")) {
            var connection: javax.net.ssl.HttpsURLConnection? = null
            val response = when (operation) {
                "pair" -> validPairResponse()
                "renew" -> validRenewResponse()
                else -> validProbeResponse()
            }.apply {
                put("sessionExpiresAt", System.currentTimeMillis() + 30_000)
                if (operation != "renew") put("deviceExpiresAt", System.currentTimeMillis() + 60_000)
                if (operation == "probe") remove("sessionExpiresAt")
                put("irohRelay", JSONArray().put("https://relay.example.com/"))
                put("irohRelayPolicy", "custom-only")
            }
            val transport = object : TransportEndpoint {
                override fun open(origin: GatewayOrigin, path: String): javax.net.ssl.HttpsURLConnection =
                    object : javax.net.ssl.HttpsURLConnection(java.net.URL(origin.serialized + path)) {
                        override fun disconnect() = Unit
                        override fun usingProxy() = false
                        override fun connect() = Unit
                        override fun getResponseCode() = 200
                        override fun getContentType() = "application/json"
                        override fun getInputStream() = ByteArrayInputStream(response.toString().toByteArray())
                        override fun getOutputStream() = java.io.ByteArrayOutputStream()
                        override fun getCipherSuite() = ""
                        override fun getLocalCertificates() = null
                        override fun getServerCertificates() = emptyArray<java.security.cert.Certificate>()
                    }.also { connection = it }
            }
            val policy = when (operation) {
                "pair" -> NativeAuthClient.pair(origin, "token", null, instanceId, transport = transport).irohRelayPolicy
                "renew" -> NativeAuthClient.renew(origin, "token", null, instanceId, transport = transport).irohRelayPolicy
                else -> NativeAuthClient.probe(origin, "token", null, instanceId, transport = transport).irohRelayPolicy
            }
            assertEquals("1", connection!!.getRequestProperty("X-DSH-Mobile-Iroh-Relay"))
            assertEquals("1", connection!!.getRequestProperty("X-DSH-Mobile-Iroh-Relay-Policy"))
            assertEquals("custom-only", policy)
            assertEquals(if (operation == "probe") 8_000 else 30_000, connection!!.readTimeout)
        }
        // Iroh probes allow HEAL_BUDGET (12s) to finish before timing out.
        var irohConnection: javax.net.ssl.HttpsURLConnection? = null
        val irohOrigin = GatewayOrigin.parse("https://${"a".repeat(32)}.${"b".repeat(32)}.iroh.localhost")!!
        val irohResponse = validProbeResponse().put("deviceExpiresAt", System.currentTimeMillis() + 60_000)
        val irohTransport = object : TransportEndpoint {
            override fun open(origin: GatewayOrigin, path: String): javax.net.ssl.HttpsURLConnection =
                object : javax.net.ssl.HttpsURLConnection(java.net.URL(origin.serialized + path)) {
                    override fun disconnect() = Unit
                    override fun usingProxy() = false
                    override fun connect() = Unit
                    override fun getResponseCode() = 200
                    override fun getContentType() = "application/json"
                    override fun getInputStream() = ByteArrayInputStream(irohResponse.toString().toByteArray())
                    override fun getOutputStream() = java.io.ByteArrayOutputStream()
                    override fun getCipherSuite() = ""
                    override fun getLocalCertificates() = null
                    override fun getServerCertificates() = emptyArray<java.security.cert.Certificate>()
                }.also { irohConnection = it }
        }
        NativeAuthClient.probe(irohOrigin, "token", null, instanceId, transport = irohTransport)
        assertEquals(14_000, irohConnection!!.readTimeout)
    }

    @Test
    fun relayPolicyAttestationIsStrictAndBackwardsCompatible() {
        assertNull(parseSession(validPairResponse(), true).irohRelayPolicy)
        assertNull(parseProbe(validProbeResponse().put("irohRelay", JSONArray())).irohRelayPolicy)
        for (policy in listOf("mixed", "custom-only", "relay-only")) {
            val relay = JSONArray().put("https://relay.example.com/")
            assertEquals(policy, parseSession(validPairResponse().put("irohRelay", relay).put("irohRelayPolicy", policy), true).irohRelayPolicy)
            assertEquals(policy, parseSession(validRenewResponse().put("irohRelay", relay).put("irohRelayPolicy", policy), false).irohRelayPolicy)
            assertEquals(policy, parseProbe(validProbeResponse().put("irohRelay", relay).put("irohRelayPolicy", policy)).irohRelayPolicy)
        }
        assertEquals("mixed", parseProbe(validProbeResponse().put("irohRelay", JSONArray()).put("irohRelayPolicy", "mixed")).irohRelayPolicy)
        val mutations = listOf<(JSONObject) -> Unit>(
            { it.put("irohRelayPolicy", "mixed") }, // Policy without its list is not an attestation.
            { it.put("irohRelay", JSONArray()).put("irohRelayPolicy", "custom-only") },
            { it.put("irohRelay", JSONArray()).put("irohRelayPolicy", "relay-only") },
        ) + listOf<Any>("", "CUSTOM-ONLY", "custom-only ", "unknown", 1, JSONObject.NULL).map { bad ->
            { response: JSONObject -> response.put("irohRelay", JSONArray().put("https://relay.example.com/")).put("irohRelayPolicy", bad); Unit }
        } + IrohRelayPolicy.entries.flatMap { policy ->
            listOf("relay.saya.work", "a.iroh.link", "n0.computer", "a.iroh.network.").map { host ->
                { response: JSONObject -> response.put("irohRelay", JSONArray().put("https://$host/")).put("irohRelayPolicy", policy.wireName); Unit }
            }
        }
        for (mutate in mutations) {
            assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, assertThrows(NativeAuthFailure::class.java) {
                parseSession(validPairResponse().apply(mutate), true)
            }.kind)
            assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, assertThrows(NativeAuthFailure::class.java) {
                parseSession(validRenewResponse().apply(mutate), false)
            }.kind)
            assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, assertThrows(NativeAuthFailure::class.java) {
                parseProbe(validProbeResponse().apply(mutate))
            }.kind)
        }
    }

    @Test
    fun readsTheCompleteResponseBeforeTheLimit() {
        val source = "discovery".toByteArray()

        assertArrayEquals(source, readAtMost(ByteArrayInputStream(source), source.size + 1))
    }

    @Test
    fun stopsAtTheConfiguredLimit() {
        val source = byteArrayOf(1, 2, 3, 4, 5)

        assertArrayEquals(byteArrayOf(1, 2, 3), readAtMost(ByteArrayInputStream(source), 3))
    }

    @Test
    fun rejectsANegativeLimit() {
        assertThrows(IllegalArgumentException::class.java) {
            readAtMost(ByteArrayInputStream(byteArrayOf()), -1)
        }
    }

    @Test
    fun parsesStrictPairAndRenewResponses() {
        val paired = parseSession(validPairResponse(), requireDeviceCredential = true)
        assertEquals(origin, paired.origin)
        assertEquals(instanceId, paired.instanceId)
        assertEquals("D".repeat(43), paired.deviceToken)
        assertEquals(now + 60_000, paired.deviceExpiresAt)

        val renewed = parseSession(validRenewResponse(), requireDeviceCredential = false)
        assertEquals(origin, renewed.origin)
        assertNull(renewed.deviceToken)
        assertNull(renewed.deviceExpiresAt)
    }

    @Test
    fun parsesAProbeWithoutAcceptingSessionFields() {
        val probe = parseNativeProbeResponse(
            ByteArrayInputStream(validProbeResponse().toString().toByteArray()),
            origin,
            instanceId,
            now,
        )

        assertEquals(origin, probe.origin)
        assertEquals(instanceId, probe.instanceId)
        assertEquals("d".repeat(32), probe.deviceId)
        assertEquals(now + 60_000, probe.deviceExpiresAt)
    }

    @Test
    fun rejectsProbeResponsesThatContainSessionMaterial() {
        val response = validProbeResponse().put("sessionToken", "S".repeat(43))
        val failure = assertThrows(NativeAuthFailure::class.java) {
            parseNativeProbeResponse(
                ByteArrayInputStream(response.toString().toByteArray()),
                origin,
                instanceId,
                now,
            )
        }
        assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, failure.kind)
    }

    @Test
    fun rejectsMalformedNativeSessions() {
        val malformed = listOf(
            JSONObject(validPairResponse().toString()).apply { remove("csrfToken") },
            JSONObject(validPairResponse().toString()).put("csrfToken", 7),
            JSONObject(validPairResponse().toString()).put("sessionToken", "short"),
            JSONObject(validPairResponse().toString()).put("instanceId", "b".repeat(64)),
            JSONObject(validPairResponse().toString()).put("sessionExpiresAt", now),
            JSONObject(validPairResponse().toString()).put("deviceExpiresAt", now + 10_000)
                .put("sessionExpiresAt", now + 20_000),
            JSONObject(validPairResponse().toString()).put("unexpected", true),
        )

        malformed.forEach { response ->
            val failure = assertThrows(NativeAuthFailure::class.java) {
                parseSession(response, requireDeviceCredential = true)
            }
            assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, failure.kind)
        }
    }

    @Test
    fun rejectsMalformedNativeSessionJson() {
        val failure = assertThrows(NativeAuthFailure::class.java) {
            parseNativeSessionResponse(
                ByteArrayInputStream("not json".toByteArray()),
                origin,
                instanceId,
                requireDeviceCredential = true,
                now = now,
            )
        }

        assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, failure.kind)
    }

    @Test
    fun rejectsOversizedNativeSessionResponses() {
        val failure = assertThrows(NativeAuthFailure::class.java) {
            parseNativeSessionResponse(
                ByteArrayInputStream(ByteArray(MAX_NATIVE_AUTH_RESPONSE_BYTES + 1) { 'x'.code.toByte() }),
                origin,
                instanceId,
                requireDeviceCredential = true,
                now = now,
            )
        }

        assertEquals(NativeAuthFailureKind.INVALID_RESPONSE, failure.kind)
    }

    @Test
    fun parsesBoundedCompatibilityMetadata() {
        assertEquals(
            GatewayMetadata(1, "0.3.0", "0.2.2", 1),
            parseGatewayMetadata(JSONObject("""{"version":1,"pluginVersion":"0.3.0","minimumAndroidAppVersion":"0.2.2","discoveryProtocol":1}""")),
        )
        assertNull(parseGatewayMetadata(JSONObject("{}")))
    }

    @Test
    fun classifiesAuthenticationStatusesWithoutExposingServerBodies() {
        assertEquals(NativeAuthFailureKind.PAIRING_EXPIRED, nativeAuthFailureForStatus(401))
        assertEquals(NativeAuthFailureKind.DEVICE_REVOKED, nativeAuthFailureForStatus(401, "device_revoked"))
        assertEquals(NativeAuthFailureKind.DEVICE_EXPIRED, nativeAuthFailureForStatus(401, "device_expired"))
        assertEquals(NativeAuthFailureKind.SOURCE_NETWORK_UNTRUSTED, nativeAuthFailureForStatus(403, "source_network_untrusted"))
        assertEquals(NativeAuthFailureKind.PAIRING_EXPIRED, nativeAuthFailureForStatus(403))
        assertEquals(NativeAuthFailureKind.DEVICE_LIMIT, nativeAuthFailureForStatus(409))
        assertEquals(NativeAuthFailureKind.RATE_LIMITED, nativeAuthFailureForStatus(429))
        assertEquals(NativeAuthFailureKind.SERVER_UNAVAILABLE, nativeAuthFailureForStatus(503))
    }

    @Test
    fun allowsRemoteRelaysMoreTimeWithoutSlowingLanFailures() {
        val lan = nativeAuthTimeouts("192.168.1.20")
        val remote = nativeAuthTimeouts("example.r8.cpolar.cn")
        val iroh = nativeAuthTimeouts("${"a".repeat(32)}.${"b".repeat(32)}.iroh.localhost")

        assertEquals(500, lan.bootstrapConnectMs)
        assertEquals(800, lan.bootstrapReadMs)
        assertEquals(3_000, lan.authConnectMs)
        assertEquals(5_000, lan.authReadMs)
        assertEquals(5_000, lan.probeReadMs)
        assertEquals(5_000, lan.irohProbeReadMs)
        assertEquals(3_000, remote.bootstrapConnectMs)
        assertEquals(5_000, remote.bootstrapReadMs)
        assertEquals(10_000, remote.authConnectMs)
        assertEquals(30_000, remote.authReadMs)
        assertEquals(8_000, remote.probeReadMs)
        assertEquals(14_000, remote.irohProbeReadMs)
        assertEquals(remote, iroh)
    }

    private fun parseSession(response: JSONObject, requireDeviceCredential: Boolean): NativeSession =
        parseNativeSessionResponse(
            ByteArrayInputStream(response.toString().toByteArray()),
            origin,
            instanceId,
            requireDeviceCredential,
            now,
        )

    private fun parseProbe(response: JSONObject): NativeProbe =
        parseNativeProbeResponse(
            ByteArrayInputStream(response.toString().toByteArray()),
            origin,
            instanceId,
            now,
        )

    private fun validPairResponse(): JSONObject = validRenewResponse()
        .put("deviceToken", "D".repeat(43))
        .put("deviceExpiresAt", now + 60_000)

    private fun validRenewResponse(): JSONObject = JSONObject()
        .put("instanceId", instanceId)
        .put("deviceId", "d".repeat(32))
        .put("sessionToken", "S".repeat(43))
        .put("csrfToken", "C".repeat(43))
        .put("sessionExpiresAt", now + 30_000)

    private fun validProbeResponse(): JSONObject = JSONObject()
        .put("instanceId", instanceId)
        .put("deviceId", "d".repeat(32))
        .put("deviceExpiresAt", now + 60_000)

}
