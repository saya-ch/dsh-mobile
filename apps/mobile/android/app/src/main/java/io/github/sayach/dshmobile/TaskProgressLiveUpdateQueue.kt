package io.github.sayach.dshmobile

import java.util.ArrayDeque
import java.util.concurrent.Executor

/** Called on main. Coalesce visual renders, or retain every accepted terminal transition. */
internal class TaskProgressLiveUpdateQueue(
    private val worker: Executor,
    private val main: Executor,
    private val onError: (Throwable) -> Unit = {},
    private val retainAll: Boolean = false,
) {
    private var generation = 0L
    private var cancellation = 0L
    private var busy = false
    private val pending = ArrayDeque<() -> Runnable>()

    fun submit(prepare: () -> Runnable) {
        generation++
        if (!retainAll) pending.clear()
        pending.addLast(prepare)
        if (!busy) startNext()
    }

    fun isIdle(): Boolean = !busy && pending.isEmpty()

    fun cancel() {
        generation++
        cancellation++
        pending.clear()
    }

    private fun startNext() {
        val prepare = pending.pollFirst() ?: return
        busy = true
        val requested = generation
        val cancelled = cancellation
        try {
            worker.execute {
                val publish = try {
                    prepare()
                } catch (failure: Throwable) {
                    onError(failure)
                    Runnable { }
                }
                main.execute {
                    busy = false
                    try {
                        if (cancelled == cancellation && (retainAll || requested == generation)) publish.run()
                    } finally {
                        if (!busy) startNext()
                    }
                }
            }
        } catch (failure: Throwable) {
            busy = false
            onError(failure)
        }
    }
}
