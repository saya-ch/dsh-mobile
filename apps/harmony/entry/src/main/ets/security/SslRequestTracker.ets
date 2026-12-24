interface PendingSslRequest {
  generation: number
  cancel: () => void
}

/** Tracks concurrent ArkWeb SSL callbacks so cancellation settles each request once. */
export class SslRequestTracker {
  private readonly pending: Map<number, PendingSslRequest> = new Map<number, PendingSslRequest>()
  private readonly maxPending: number
  private nextId: number = 1

  constructor(maxPending: number = 32) {
    this.maxPending = maxPending
  }

  admit(generation: number, cancel: () => void): number | null {
    if (this.pending.size >= this.maxPending) return null
    const requestId: number = this.nextId
    this.nextId += 1
    this.pending.set(requestId, { generation, cancel })
    return requestId
  }

  take(requestId: number): boolean {
    return this.pending.delete(requestId)
  }

  cancelAll(): void {
    const entries: PendingSslRequest[] = []
    this.pending.forEach((entry: PendingSslRequest) => {
      entries.push(entry)
    })
    this.pending.clear()
    for (const entry of entries) {
      try {
        entry.cancel()
      } catch (_) {
        // Continue cancelling remaining SSL callbacks even if one already settled.
      }
    }
  }

  size(): number {
    return this.pending.size
  }
}
