package io.github.sayach.dshmobile

/** Process recovery needs both a user-established session and its surviving OS record. */
internal object ResidentIslandSessionPolicy {
    fun shouldRestore(
        sessionDevice: String?, selectedDevice: String?, enabled: Boolean,
        dismissed: Boolean, hasResidentRecord: Boolean,
    ): Boolean = !sessionDevice.isNullOrEmpty() && sessionDevice == selectedDevice &&
        enabled && !dismissed && hasResidentRecord
}
