package io.github.sayach.dshmobile

import java.io.IOException
import java.time.Instant
import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class IrohPairingDescriptorTest {
    private val now = Instant.parse("2026-10-21T00:00:00Z").toEpochMilli()
    private val binding = IrohDeviceBinding("a".repeat(64), 25443)
    private fun descriptor() = JSONObject()
        .put("version", 1).put("type", "dsh-mobile-iroh-pairing")
        .put("endpointId", binding.endpointId).put("localPort", binding.localPort).put("origin", binding.origin.serialized)
        .put("irohCode", "123456").put("gatewayToken", "A".repeat(43))
        .put("caCertificate", Base64.getEncoder().encodeToString(TestCertificates.ingressCa))
        .put("instanceId", TestCertificates.instanceIdOf(TestCertificates.ingressCa)).put("expiresAt", now + 60_000)

    @Test
    fun validatesScannedPublicCaAndKeepsSecretsOutOfToString() {
        val parsed = IrohPairingDescriptor.parse(descriptor().toString(), now)
        assertEquals(binding, parsed.binding)
        assertArrayEquals(TestCertificates.ingressCa, parsed.caCertificate)
        assertFalse(parsed.toString().contains("123456"))
        assertFalse(parsed.toString().contains("A".repeat(43)))
        assertEquals(binding, IrohPairingDescriptor.parse(descriptor().toString().replace("\"version\":1", "\"version\":1e0"), now).binding)
    }

    @Test
    fun theExistingScannerDecodesTheFullCertificateBearingDescriptor() {
        val encoded = descriptor().toString()
        val size = 900
        val qr = com.google.zxing.qrcode.QRCodeWriter().encode(encoded, com.google.zxing.BarcodeFormat.QR_CODE,
            size, size, mapOf(com.google.zxing.EncodeHintType.ERROR_CORRECTION to com.google.zxing.qrcode.decoder.ErrorCorrectionLevel.M))
        val luminance = ByteArray(size * size) { index -> if (qr[index % size, index / size]) 0 else 255.toByte() }
        assertEquals(encoded, QrDecoder.decodeNv21(luminance, size, size))
    }

    @Test
    fun descriptorByteBudgetFitsTheSharedMediumCorrectionQrCapacity() {
        assertEquals(2200, IrohPairingDescriptor.MAX_BYTES)
        val atLimit = descriptor().toString().padEnd(IrohPairingDescriptor.MAX_BYTES, ' ')
        assertEquals(2200, atLimit.toByteArray(Charsets.UTF_8).size)
        assertEquals(binding, IrohPairingDescriptor.parse(atLimit, now).binding)
        com.google.zxing.qrcode.QRCodeWriter().encode(atLimit, com.google.zxing.BarcodeFormat.QR_CODE,
            900, 900, mapOf(com.google.zxing.EncodeHintType.ERROR_CORRECTION to com.google.zxing.qrcode.decoder.ErrorCorrectionLevel.M))
        assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(atLimit + " ", now) }
    }

    @Test
    fun certificateLengthStringsParseAtTheByteLimitBeforeAndAfterOtherFields() {
        val fields = descriptor()
        val ca = fields.getString("caCertificate")
        assertTrue("The regression needs a certificate-length JSON string", ca.length >= 1000)
        val certificateEntry = "\"caCertificate\":" + JSONObject.quote(ca)
        val remaining = fields.keys().asSequence().filter { it != "caCertificate" }.map { key ->
            val value = fields.get(key)
            JSONObject.quote(key) + ":" + if (value is String) JSONObject.quote(value) else value.toString()
        }.toList()
        for (entries in listOf(listOf(certificateEntry) + remaining, remaining + certificateEntry)) {
            val encoded = "{" + entries.joinToString(",") + "}"
            assertTrue(encoded.toByteArray(Charsets.UTF_8).size <= IrohPairingDescriptor.MAX_BYTES)
            val atLimit = encoded.padEnd(IrohPairingDescriptor.MAX_BYTES, ' ')
            val parsed = IrohPairingDescriptor.parse(atLimit, now)
            assertEquals(binding, parsed.binding)
            assertArrayEquals(TestCertificates.ingressCa, parsed.caCertificate)
        }
    }

    @Test
    fun standardEscapesAndExponentNumbersRemainJsonWhileEscapedDuplicateKeysAreRejected() {
        val valid = descriptor().toString()
        val escaped = valid.replace("\"version\":1", "\"\\u0076ersion\":1e0")
            .replace("https://", "https:\\/\\/")
            .replace("\"caCertificate\":\"M", "\"caCertificate\":\"\\u004d")
        assertTrue(escaped.contains("\"\\u0076ersion\":1e0"))
        assertTrue(escaped.contains("https:\\/\\/"))
        assertTrue(escaped.contains("\"caCertificate\":\"\\u004d"))
        assertTrue(escaped.toByteArray(Charsets.UTF_8).size <= IrohPairingDescriptor.MAX_BYTES)
        assertEquals(binding, IrohPairingDescriptor.parse(escaped, now).binding)
        for (suffix in listOf(
            ",\"version\":1}",
            ",\"\\u0076ersion\":1}",
            ",\"\\u0075nknown\":1}",
        )) {
            val encoded = valid.dropLast(1) + suffix
            assertTrue(encoded.toByteArray(Charsets.UTF_8).size <= IrohPairingDescriptor.MAX_BYTES)
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(encoded, now) }
        }
    }

    @Test
    fun manyFlatUnknownFieldsRejectWithinTheDescriptorBudget() {
        val encoded = (0 until 200).joinToString(",", "{", "}") { "\"x$it\":0" }
        assertTrue(encoded.toByteArray(Charsets.UTF_8).size <= IrohPairingDescriptor.MAX_BYTES)
        assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(encoded, now) }
    }

    @Test
    fun longEscapedStringsAndMalformedEscapeTailsRejectWithinTheDescriptorBudget() {
        val valid = descriptor().toString()
        val ca = descriptor().getString("caCertificate")
        for (payload in listOf(
            "\\x41", "\\u004", "\\u00G0",
            "\\u0041".repeat(200) + "\\u00G0",
            "\\\"".repeat(350) + "\\x",
            "\\\\".repeat(600) + "\\",
            "A".repeat(1200) + "\n",
            "A".repeat(1200) + "\u0000",
        )) {
            val encoded = valid.replace(JSONObject.quote(ca), "\"$payload\"")
            assertTrue(encoded.toByteArray(Charsets.UTF_8).size <= IrohPairingDescriptor.MAX_BYTES)
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(encoded, now) }
        }
    }

    @Test
    fun rejectsUnknownDuplicateNonJsonAndOversizedPayloadsBeforeParsingNestedData() {
        val valid = descriptor().toString()
        for (text in listOf(
            valid.dropLast(1) + ",\"version\":1}",
            valid.dropLast(1) + ",\"version\":1,\"unknown\":true}",
            valid.dropLast(1) + ",}",
            valid.replace("\"version\":1", "version:1"),
            valid.replace("\"version\":1", "'version':1"),
            valid.replace("\"version\":1", "\"version\":01"),
            valid.replace("\"version\":1", "/* comment */\"version\":1"),
            valid + " ".repeat(IrohPairingDescriptor.MAX_BYTES),
            "[".repeat(1400) + "]".repeat(1400),
        )) assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(text, now) }
    }

    @Test
    fun optionalRelayIsNormalizedDeduplicatedAndBound() {
        val withRelay = descriptor().put("relay", org.json.JSONArray().put("https://Relay.Saya.Work:443/").put("https://relay.saya.work/"))
        val parsed = IrohPairingDescriptor.parse(withRelay.toString(), now)
        assertEquals(listOf("https://relay.saya.work/"), parsed.binding.relayUrls)
        assertEquals(emptyList<String>(), IrohPairingDescriptor.parse(descriptor().toString(), now).binding.relayUrls)
    }

    @Test
    fun strictRelayPoliciesRequireANonemptyRelayListAndExactWireValue() {
        val relay = org.json.JSONArray().put("https://relay.example.com/")
        for (policy in IrohRelayPolicy.entries) {
            val strict = descriptor().put("relay", relay).put("relayPolicy", policy.wireName)
            val parsed = IrohPairingDescriptor.parse(strict.toString(), now)
            assertEquals(policy, parsed.binding.relayPolicy)
            assertEquals(listOf("https://relay.example.com/"), parsed.binding.relayUrls)
            val duplicate = strict.toString().dropLast(1) + ",\"relayPolicy\":\"${policy.wireName}\"}"
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(duplicate, now) }
            strict.remove("relay")
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(strict.toString(), now) }
            strict.put("relay", org.json.JSONArray())
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(strict.toString(), now) }
        }
        val mixed = descriptor().put("relay", relay)
        assertNull(IrohPairingDescriptor.parse(mixed.toString(), now).binding.relayPolicy)
        for (value in listOf("", "mixed", "CUSTOM-ONLY", "relay-only ", 1, JSONObject.NULL, relay)) {
            mixed.put("relayPolicy", value)
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(mixed.toString(), now) }
        }
    }

    @Test
    fun strictPoliciesRejectDefaultInfrastructureWhileMixedDescriptorsRemainCompatible() {
        for (host in listOf("relay.saya.work", "iroh.link", "a.iroh.link", "n0.computer", "a.n0.computer",
            "iroh.network", "a.iroh.network")) {
            for (url in listOf("https://$host/", "https://${host.uppercase()}.:8443/")) {
                val json = descriptor().put("relay", org.json.JSONArray().put(url))
                assertNull(IrohPairingDescriptor.parse(json.toString(), now).binding.relayPolicy)
                for (policy in IrohRelayPolicy.entries) {
                    json.put("relayPolicy", policy.wireName)
                    assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(json.toString(), now) }
                }
            }
        }
        val own = descriptor().put("relay", org.json.JSONArray().put("https://not-iroh.link.example.com/"))
            .put("relayPolicy", "custom-only")
        assertEquals(IrohRelayPolicy.CUSTOM_ONLY, IrohPairingDescriptor.parse(own.toString(), now).binding.relayPolicy)
    }

    @Test
    fun authenticatedRelaySyncOnlyUpdatesNodesWithinThePairedPolicy() {
        val nodes = listOf("https://new.example.com/")
        val mixed = IrohDeviceBinding("a".repeat(64), 48443, listOf("https://old.example.com/"))
        assertEquals(nodes, mixed.withSyncedRelays(nodes).relayUrls)
        assertEquals(nodes, mixed.withSyncedRelays(nodes, "mixed").relayUrls)
        for (policy in listOf("custom-only", "relay-only", "unknown", "")) {
            assertEquals(mixed, mixed.withSyncedRelays(nodes, policy))
        }
        assertEquals(mixed, mixed.withSyncedRelays(listOf("http://bad.example.com/")))
        for (policy in IrohRelayPolicy.entries) {
            val strict = mixed.copy(relayPolicy = policy)
            assertEquals(strict, strict.withSyncedRelays(nodes))
            for (other in listOf("mixed", "unknown", "", "${policy.wireName} ") + IrohRelayPolicy.entries.filter { it != policy }.map { it.wireName }) {
                assertEquals(strict, strict.withSyncedRelays(nodes, other))
            }
            assertEquals(strict.copy(relayUrls = nodes), strict.withSyncedRelays(nodes, policy.wireName))
            assertEquals(strict.copy(relayUrls = nodes), strict.withSyncedRelays(listOf("https://NEW.example.com:443"), policy.wireName))
            for (invalid in listOf(emptyList(), listOf("https://relay.saya.work/"), listOf("https://a.iroh.link./"), listOf("http://bad.example.com/"))) {
                assertEquals(strict, strict.withSyncedRelays(invalid, policy.wireName))
            }
        }
    }

    @Test
    fun invalidRelayArraysAreRejected() {
        val valid = descriptor()
        for (relay in listOf<Any>(
            org.json.JSONArray(),
            org.json.JSONArray().put("http://relay.saya.work/"),
            org.json.JSONArray().put("https://user@relay.saya.work/"),
            org.json.JSONArray().put("https://relay.saya.work/path"),
            org.json.JSONArray().put("https://relay.saya.work/?q=1"),
            org.json.JSONArray().put("not-a-url"),
            org.json.JSONArray().put("https://192.0.2.7/"),
            org.json.JSONArray().put("https://[2001:db8::1]/"),
            org.json.JSONArray().put("https://[::1]:7842/"),
            org.json.JSONArray().put("https://2130706433/"),
            org.json.JSONArray().put("https://0177.0.0.1/"),
            org.json.JSONArray().put("https://relay.example.123/"),
            org.json.JSONArray().apply { repeat(9) { put("https://relay$it.example.com/") } },
            org.json.JSONArray().put("https://relay.saya.work/").put(1),
            "https://relay.saya.work/",
        )) {
            val mutated = descriptor().put("relay", relay)
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(mutated.toString(), now) }
        }
        assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(valid.put("unknown", true).toString(), now) }
    }

    @Test
    fun relayHostsAreDomainNamesAndTheListIsBounded() {
        // A relay with a port is still a domain name.
        assertEquals(
            listOf("https://relay.example.com:8443/"),
            IrohDeviceBinding.normalizeRelayUrls(listOf("https://relay.example.com:8443/")),
        )
        // An address is not a relay host name, in any of its spellings.
        for (relay in listOf(
            "https://192.0.2.7/",
            "https://203.0.113.9:7842/",
            "https://[2001:db8::1]/",
            "https://[::1]:7842/",
            "https://2130706433/",
            "https://0177.0.0.1/",
            "https://relay.example.123/",
        )) {
            assertNull(relay, IrohDeviceBinding.normalizeRelayUrls(listOf(relay)))
        }
        // The length is bounded before deduplication.
        assertNull(IrohDeviceBinding.normalizeRelayUrls((0..8).map { "https://relay$it.example.com/" }))
        // The encoded list has to fit the pairing descriptor.
        val longName = { index: Int -> "https://relay-$index-${"n".repeat(60)}.example.com/" }
        assertEquals(5, IrohDeviceBinding.normalizeRelayUrls((0..4).map(longName))?.size)
        assertNull(IrohDeviceBinding.normalizeRelayUrls((0..5).map(longName)))
    }

    @Test
    fun relayHostsFollowTheSharedAddressPolicy() {
        // The plugin, the sidecar, the Android app and the Windows client share
        // one policy: an address is never a relay host name, in any spelling.
        for (relay in listOf(
            "https://2130706433./",
            "https://0177.0.0.1./",
            "https://1./",
            "https://relay.example.123./",
            "https://0x7f000001/",
            "https://0xdeadbeef/",
            "https://0x1ffffffff/",
            "https://relay.example.0x7f/",
            "https://1.2.3.4.5/",
            // A truncated hexadecimal address and a port that names no
            // transport are refused as well.
            "https://0x/",
            "https://relay.example.0x/",
            "https://relay.example.com:0/",
        )) {
            assertNull(relay, IrohDeviceBinding.normalizeRelayUrls(listOf(relay)))
        }
        // A name that only looks like an address stays a name.
        assertEquals(
            listOf("https://0xzz/", "https://0xzz.example.com/", "https://relay.example.com./"),
            IrohDeviceBinding.normalizeRelayUrls(
                listOf("https://0xzz/", "https://0xzz.example.com/", "https://relay.example.com./")),
        )
    }

    @Test
    fun rejectsIdentityOriginCodesExpiryAndCertificateSubstitution() {
        val mutations: List<(JSONObject) -> Unit> = listOf(
            { it.put("version", 2) }, { it.put("type", "other") },
            { it.put("endpointId", "A".repeat(64)) }, { it.put("localPort", 1023) },
            { it.put("origin", "https://other.example") }, { it.put("origin", binding.origin.serialized + "/") },
            { it.put("irohCode", "１２３４５６") }, { it.put("gatewayToken", "B".repeat(43)) },
            { it.put("expiresAt", now) }, { it.put("expiresAt", now + 600_001) },
            { it.put("instanceId", "b".repeat(64)) },
            { it.put("caCertificate", Base64.getEncoder().encodeToString(TestCertificates.foreignCa)) },
            { it.put("caCertificate", Base64.getEncoder().encodeToString(TestCertificates.ingressCa + byteArrayOf(0))) },
            { it.put("caCertificate", Base64.getEncoder().encodeToString(TestCertificates.expiredCa)).put("instanceId", TestCertificates.instanceIdOf(TestCertificates.expiredCa)) },
        )
        for (mutate in mutations) {
            val value = descriptor().also(mutate)
            assertThrows(IOException::class.java) { IrohPairingDescriptor.parse(value.toString(), now) }
        }
    }
}
