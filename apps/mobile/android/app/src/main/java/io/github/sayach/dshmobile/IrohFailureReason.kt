package io.github.sayach.dshmobile

/**
 * The relay reasons the native transport reports.
 *
 * Every other cause keeps the generic pairing advice, so the relay reasons are
 * a closed set: an unreachable relay and an invalid relay address are told
 * apart instead of both being reported as the same failure.
 */
internal enum class IrohFailureReason {
    RELAY_UNREACHABLE,
    INVALID_RELAY,
}

/** The relay reason carried by a transport failure, or null for any other cause. */
internal fun irohFailureReason(error: Throwable): IrohFailureReason? {
    val message = error.message ?: return null
    return when {
        message.contains("iroh:relay_unreachable") -> IrohFailureReason.RELAY_UNREACHABLE
        message.contains("iroh:invalid_relay") || message.contains("iroh:relay_invalid") -> IrohFailureReason.INVALID_RELAY
        else -> null
    }
}
