package io.github.sayach.dshmobile

/**
 * The structured failure reasons the native transport reports.
 *
 * Every other cause keeps the generic pairing advice, so known transport
 * failures are a closed set mapped to specific user guidance.
 */
internal enum class IrohFailureReason {
    RELAY_UNREACHABLE,
    INVALID_RELAY,
    PAIRING_FAILED,
    TIMEOUT,
    PORT_UNAVAILABLE,
    NO_ADDRESS,
    UNAVAILABLE,
}

/** The structured failure reason carried by a transport failure, or null for any other cause. */
internal fun irohFailureReason(error: Throwable): IrohFailureReason? {
    val message = error.message ?: return null
    return when {
        message.contains("iroh:relay_unreachable") -> IrohFailureReason.RELAY_UNREACHABLE
        message.contains("iroh:invalid_relay") || message.contains("iroh:relay_invalid") -> IrohFailureReason.INVALID_RELAY
        message.contains("iroh:pairing_failed") -> IrohFailureReason.PAIRING_FAILED
        message.contains("iroh:timeout") -> IrohFailureReason.TIMEOUT
        message.contains("iroh:port_unavailable") -> IrohFailureReason.PORT_UNAVAILABLE
        message.contains("iroh:no_address") -> IrohFailureReason.NO_ADDRESS
        message.contains("iroh:unavailable") -> IrohFailureReason.UNAVAILABLE
        else -> null
    }
}
