package io.github.sayach.dshmobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The shared task copy is authorized by the exact credential, never by the stable row key:
 * a re-pair keeps the key but replaces the token, and a revocation keeps the row but ends it.
 */
class DeviceBindingPolicyTest {
    private val now = 1_000_000L

    private fun record(
        instanceId: String = "a".repeat(64),
        deviceToken: String = "A".repeat(43),
        deviceId: String = "",
        status: PairedDeviceStatus = PairedDeviceStatus.REACHABLE,
        expiresAt: Long = now + 60_000,
    ) = PairedDeviceRecord(
        instanceId = instanceId,
        deviceId = deviceId,
        displayName = "Test computer",
        mode = AccessMode.LAN,
        origin = GatewayOrigin.parse("https://192.0.2.10:3443")!!,
        deviceToken = deviceToken,
        expiresAt = expiresAt,
        caCertificate = null,
        lastConnectedAt = null,
        lastReachableAt = null,
        status = status,
    )

    @Test fun exactCredentialAuthorizesWhileSelectedAndUsable() {
        val captured = record()
        assertTrue(DeviceBindingPolicy.authorizes(captured, record(), now))
    }

    @Test fun stableKeyDoesNotAuthorizeAReplacedCredential() {
        val captured = record()
        // Same row key (same computer and instance) after a re-pair replaced the token.
        val repaired = record(deviceToken = "B".repeat(43))
        assertTrue(captured.key == repaired.key)
        assertFalse(DeviceBindingPolicy.authorizes(captured, repaired, now))
    }

    @Test fun revokedOrExpiredSelectionRejectsALateResponse() {
        val captured = record()
        assertFalse(DeviceBindingPolicy.authorizes(captured, record(status = PairedDeviceStatus.REVOKED), now))
        assertFalse(DeviceBindingPolicy.authorizes(captured, record(status = PairedDeviceStatus.EXPIRED), now))
        assertFalse(DeviceBindingPolicy.authorizes(captured, record(expiresAt = now), now))
    }

    @Test fun anotherSelectedComputerRejectsTheResponse() {
        val captured = record()
        val other = record(instanceId = "b".repeat(64))
        assertFalse(DeviceBindingPolicy.authorizes(captured, other, now))
        assertFalse(DeviceBindingPolicy.authorizes(captured, null, now))
    }

    @Test fun noCapturedCredentialKeepsTheLegacyKeyCheck() {
        assertTrue(DeviceBindingPolicy.authorizes(null, null, now))
        assertTrue(DeviceBindingPolicy.authorizes(null, record(), now))
        // Even the legacy caller may not write once the selection is revoked.
        assertFalse(DeviceBindingPolicy.authorizes(null, record(status = PairedDeviceStatus.REVOKED), now))
    }

    @Test fun aLateServiceAttemptDoesNotOwnANewBinding() {
        val old = record()
        val new = record(instanceId = "b".repeat(64))
        assertFalse(DeviceBindingPolicy.ownsBinding(old, old.key, new))
        assertFalse(DeviceBindingPolicy.ownsBinding(old, new.key, new))
        assertTrue(DeviceBindingPolicy.ownsBinding(old, old.key, record()))
        // Same key, replaced credential: the row was re-paired under the old attempt.
        assertFalse(DeviceBindingPolicy.ownsBinding(old, old.key, record(deviceToken = "B".repeat(43))))
    }

    @Test fun aMissingBoundRowDoesNotClearANewerSelection() {
        val new = record(instanceId = "b".repeat(64))
        assertFalse(DeviceBindingPolicy.ownsBinding(null, "lan:" + "a".repeat(64), new))
        assertTrue(DeviceBindingPolicy.ownsBinding(null, null, new))
        assertTrue(DeviceBindingPolicy.ownsBinding(null, "lan:" + "a".repeat(64), null))
    }

    @Test fun aLiveStreamIsReboundOnlyWhenItsCredentialWasReplaced() {
        val streamed = record()
        assertFalse(DeviceBindingPolicy.streamNeedsRebind(streamed, record()))
        // A re-pair keeps the key and replaces the token.
        assertTrue(DeviceBindingPolicy.streamNeedsRebind(streamed, record(deviceToken = "B".repeat(43))))
        assertTrue(DeviceBindingPolicy.streamNeedsRebind(streamed, record(instanceId = "b".repeat(64))))
        // A missing side cannot prove a mismatch; the existing key path keeps its behavior.
        assertFalse(DeviceBindingPolicy.streamNeedsRebind(null, record()))
        assertFalse(DeviceBindingPolicy.streamNeedsRebind(streamed, null))
    }

    @Test fun snapshotReadRejectsARevokedSelectionButKeepsTheLegacyEmptyKey() {
        val selected = record()
        assertTrue(DeviceBindingPolicy.matchesSnapshot(selected.key, selected, now))
        assertFalse(DeviceBindingPolicy.matchesSnapshot(selected.key, record(status = PairedDeviceStatus.REVOKED), now))
        assertFalse(DeviceBindingPolicy.matchesSnapshot(null, selected, now))
        assertFalse(DeviceBindingPolicy.matchesSnapshot(selected.key, null, now))
        // Legacy rows keep the empty-key shape when no computer was ever selected.
        assertTrue(DeviceBindingPolicy.matchesSnapshot("", null, now))
    }
}
