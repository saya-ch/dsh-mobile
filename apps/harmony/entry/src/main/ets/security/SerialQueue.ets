/** A process-local serial queue for storage read-modify-write transactions. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  run<T>(operation: () => Promise<T>): Promise<T> {
    let value: T | undefined
    const next: Promise<void> = this.tail.then(async () => {
      value = await operation()
    }, async () => {
      value = await operation()
    })
    this.tail = next.then(() => {}, () => {})
    return next.then(() => value as T)
  }
}
