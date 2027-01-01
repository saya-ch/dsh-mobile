package io.github.sayach.dshmobile

import java.io.ByteArrayInputStream
import java.io.IOException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import org.json.JSONObject

internal enum class IrohRelayPolicy(val wireName: String) {
    CUSTOM_ONLY("custom-only"),
    RELAY_ONLY("relay-only");

    companion object {
        fun parse(value: Any?): IrohRelayPolicy? = entries.firstOrNull { it.wireName == value }
    }
}

/** Non-secret persisted routing metadata; it cannot authorize an unpaired HTTPS request. */
internal data class IrohDeviceBinding(
    val endpointId: String,
    val localPort: Int,
    val relayUrls: List<String> = emptyList(),
    val relayPolicy: IrohRelayPolicy? = null,
) {
    val origin: GatewayOrigin
        get() = GatewayOrigin.parse("https://${endpointId.take(32)}.${endpointId.drop(32)}.iroh.localhost:$localPort")
            ?: throw IOException("Invalid iroh device origin")

    fun isValid(): Boolean = HEX.matches(endpointId) && localPort in 1024..65535 &&
        (relayPolicy == null || (relayUrls.isNotEmpty() && relayUrls.none(::isDefaultRelay))) &&
        relayUrls.size <= MAX_RELAYS && relayUrls == normalizeRelayUrls(relayUrls)

    /** Authenticated sync may update nodes, but never the policy selected during pairing. */
    fun withSyncedRelays(urls: List<String>?, policy: String? = null): IrohDeviceBinding {
        if (urls == null) return this
        if (relayPolicy != null) {
            // A legacy response cannot attest that strict routing is still in effect.
            if (policy != relayPolicy.wireName) return this
        } else if (policy != null && policy != "mixed") return this
        val normalized = normalizeRelayUrls(urls) ?: return this
        return copy(relayUrls = normalized).takeIf { it.isValid() } ?: this
    }

    companion object {
        /** Strict descriptors cannot select public/default infrastructure as a custom relay. */
        private fun isDefaultRelay(url: String): Boolean {
            val host = runCatching { java.net.URI(url).host?.lowercase()?.trimEnd('.') }.getOrNull() ?: return true
            return host == "relay.saya.work" || listOf("iroh.link", "n0.computer", "iroh.network").any {
                host == it || host.endsWith(".$it")
            }
        }

        const val MAX_RELAYS = 8
        /** The encoded relay list has to fit the pairing descriptor. */
        const val MAX_RELAY_TOTAL_BYTES = 512
        private val HEX = Regex("^[a-f0-9]{64}$")
        /** A host label spelled in hexadecimal, the shorthand for an IPv4 address. */
        private val HEX_LABEL = Regex("^0[xX][0-9a-fA-F]*$")
        fun isIrohHost(host: String): Boolean = host == "iroh.localhost" || host.endsWith(".iroh.localhost")

        /** Accept only canonical https domain origins, deduplicated in order; null means invalid. */
        fun normalizeRelayUrls(values: List<String>): List<String>? {
            if (values.size > MAX_RELAYS) return null
            val out = mutableListOf<String>()
            for (raw in values) {
                val text = raw.trim()
                if (text.isEmpty()) return null
                val uri = runCatching { java.net.URI(text) }.getOrNull() ?: return null
                if (!uri.isAbsolute || !uri.scheme.equals("https", ignoreCase = true) || uri.host.isNullOrEmpty()
                    || uri.userInfo != null || uri.rawQuery != null || uri.rawFragment != null
                    || (uri.rawPath != null && uri.rawPath != "/" && uri.rawPath.isNotEmpty())
                    || (uri.port != -1 && uri.port !in 1..65535)
                ) return null
                // Only relay domain names are accepted: an IP literal pins an
                // address the operator cannot rename.
                if (isIpLiteral(uri.host)) return null
                val host = uri.host
                val port = if (uri.port == -1 || uri.port == 443) "" else ":${uri.port}"
                val normalized = "https://${host.lowercase()}$port/"
                if (out.none { it == normalized }) out += normalized
            }
            // The encoded relay list has to fit the pairing descriptor, so its
            // total size is bounded as well as its length.
            val totalBytes = out.sumOf { it.toByteArray(Charsets.UTF_8).size }
            if (totalBytes > MAX_RELAY_TOTAL_BYTES) return null
            return out
        }

        /** IPv4 and IPv6 literals, with or without brackets, are not relay host names. */
        private fun isIpLiteral(host: String?): Boolean {
            if (host.isNullOrEmpty()) return false
            // A trailing dot is the root label of a fully qualified name; it must
            // not hide the address the name points at.
            val bare = host.removeSurrounding("[", "]").trimEnd('.')
            if (bare.isEmpty()) return false
            if (bare.contains(':')) return bare.all { it.isDigit() || it in "abcdefABCDEF:." }
            // A host whose last label is only digits is an address shorthand
            // (2130706433, 0177.0.0.1), never a relay domain name.
            val lastLabel = bare.substringAfterLast('.', bare)
            if (lastLabel.isNotEmpty() && lastLabel.all { it.isDigit() }) return true
            // A hexadecimal last label is an address shorthand too
            // (0x7f000001, relay.example.0x7f), never a relay domain name.
            if (HEX_LABEL.matches(lastLabel)) return true
            val parts = bare.split('.')
            if (parts.size != 4) return false
            return parts.all { part -> part.isNotEmpty() && part.length <= 3 && part.all { it.isDigit() } }
        }
    }
}

/** The two one-time pairing secrets never belong in saved device records or logs. */
internal class IrohPairingDescriptor private constructor(
    val binding: IrohDeviceBinding,
    val irohCode: String,
    val gatewayToken: String,
    val caCertificate: ByteArray,
    val instanceId: String,
    val expiresAt: Long,
) {
    override fun toString(): String = "IrohPairingDescriptor(redacted)"

    companion object {
        const val MAX_BYTES = 2200
        private const val MAX_CA_BYTES = 1536
        private const val MAX_LIFETIME_MS = 600_000L
        private val HEX = Regex("^[a-f0-9]{64}$")
        private val CODE = Regex("^[0-9]{6}$")
        private val TOKEN = Regex("^[A-Za-z0-9_-]{43}$")
        private val FIELDS = setOf("version", "type", "endpointId", "origin", "localPort", "irohCode", "gatewayToken", "caCertificate", "instanceId", "expiresAt")
        private val KEY = Regex(""""(?:[^"\\]|\\[\s\S])*+"\s*+:""")
        private const val JSON_STRING = "\"(?:[^\"\\\\\\x00-\\x1f]|\\\\(?:[\"\\\\/bfnrt]|u[0-9a-fA-F]{4}))*+\""
        private const val JSON_NUMBER = "-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?"
        private const val WS = "[ \\t\\r\\n]*+"
        // Android JSONObject accepts non-JSON syntax; the shared QR protocol does not.
        // Possessive token repetitions keep certificate-length strings off the regex call stack.
        // Android's ICU regex engine requires both literal object braces escaped.
        private val FLAT_VALUE = "(?:$JSON_STRING|$JSON_NUMBER|\\[$WS(?:$JSON_STRING$WS(?:,$WS$JSON_STRING$WS)*+)?\\])"
        private val FLAT_JSON = Regex("\\A$WS\\{$WS(?:$JSON_STRING$WS:$WS$FLAT_VALUE$WS(?:,$WS$JSON_STRING$WS:$WS$FLAT_VALUE$WS)*+)?\\}$WS\\z")

        /** Validate exact flat fields, the scanned CA, full peer origin and a short future expiry. */
        fun parse(encoded: String, now: Long = System.currentTimeMillis()): IrohPairingDescriptor {
            fun reject(): Nothing = throw IOException("Invalid or expired iroh pairing information")
            if (now !in 0L..9_007_199_254_740_991L || encoded.toByteArray(Charsets.UTF_8).size > MAX_BYTES || !FLAT_JSON.matches(encoded)) reject()
            val json = try { JSONObject(encoded) } catch (_: Exception) { reject() }
            val keys = json.keys().asSequence().toSet()
            val hasRelay = "relay" in keys
            if (keys - setOf("relay", "relayPolicy") != FIELDS || KEY.findAll(encoded).count() != keys.size) reject()
            val relayPolicy = if ("relayPolicy" in keys) {
                IrohRelayPolicy.parse(json.opt("relayPolicy")) ?: reject()
            } else null
            if (integer(json.opt("version")) != 1L || json.opt("type") != "dsh-mobile-iroh-pairing") reject()
            val peer = json.opt("endpointId") as? String ?: reject()
            val port = integer(json.opt("localPort"))?.takeIf { it in 1024L..65535L }?.toInt() ?: reject()
            val relayUrls = if (hasRelay) {
                val array = json.optJSONArray("relay") ?: reject()
                if (array.length() == 0) reject()
                val values = (0 until array.length()).map { array.opt(it) as? String ?: reject() }
                IrohDeviceBinding.normalizeRelayUrls(values) ?: reject()
            } else emptyList()
            val binding = IrohDeviceBinding(peer, port, relayUrls, relayPolicy)
            if (!binding.isValid() || json.opt("origin") != binding.origin.serialized) reject()
            val code = (json.opt("irohCode") as? String)?.takeIf(CODE::matches) ?: reject()
            val token = (json.opt("gatewayToken") as? String)?.takeIf(TOKEN::matches) ?: reject()
            if (runCatching { Base64.getUrlEncoder().withoutPadding().encodeToString(Base64.getUrlDecoder().decode(token)) }.getOrNull() != token) reject()
            val instance = (json.opt("instanceId") as? String)?.takeIf(HEX::matches) ?: reject()
            val expiry = integer(json.opt("expiresAt"))?.takeIf { it > now && it - now <= MAX_LIFETIME_MS } ?: reject()
            val caText = json.opt("caCertificate") as? String ?: reject()
            if (caText.isEmpty() || caText.length > 2048) reject()
            val der = runCatching { Base64.getDecoder().decode(caText) }.getOrNull() ?: reject()
            if (der.isEmpty() || der.size > MAX_CA_BYTES || Base64.getEncoder().encodeToString(der) != caText) reject()
            val ca = runCatching {
                CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(der)) as X509Certificate
            }.getOrNull() ?: reject()
            if (!ca.encoded.contentEquals(der) || ca.basicConstraints < 0
                || ca.subjectX500Principal != ca.issuerX500Principal
                || now < ca.notBefore.time || expiry > ca.notAfter.time
                || PairingTrust.fingerprint(ca) != instance) reject()
            try { ca.verify(ca.publicKey) } catch (_: Exception) { reject() }
            return IrohPairingDescriptor(binding, code, token, der, instance, expiry)
        }

        private fun integer(value: Any?): Long? {
            val number = value as? Number ?: return null
            val numeric = number.toDouble()
            if (!numeric.isFinite() || numeric < 0 || numeric > 9_007_199_254_740_991.0 || numeric % 1.0 != 0.0) return null
            return numeric.toLong()
        }
    }
}
