/** Native request admission: a cancelled generation cannot create a new transport. */
export class RequestOwner {
  private generation: number = 0

  begin(generation: number): void {
    this.generation = generation
  }

  cancel(): void {
    this.generation += 1
  }

  assert(generation: number): void {
    if (generation !== this.generation) throw new Error('CANCELLED')
  }

  admit<T>(generation: number, factory: () => T): T {
    this.assert(generation)
    return factory()
  }
}
