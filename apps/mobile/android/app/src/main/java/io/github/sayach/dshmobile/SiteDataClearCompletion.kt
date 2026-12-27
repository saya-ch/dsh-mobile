package io.github.sayach.dshmobile

/** Finish physical cleanup even after navigation, but never give its old UI owner a late result. */
internal class SiteDataClearCompletion(
    private val isCurrent: () -> Boolean,
    private val flush: (() -> Unit) -> Unit,
    private val complete: () -> Unit,
) {
    fun removed() {
        val removalOwned = isCurrent()
        flush {
            if (removalOwned && isCurrent()) complete()
        }
    }
}
