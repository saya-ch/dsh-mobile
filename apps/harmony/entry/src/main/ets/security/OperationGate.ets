/** Generation check fences late async callbacks; cancellation does not undo a granted pair. */
export class OperationGate {
  private generation: number = 0

  next(): number {
    this.generation += 1
    return this.generation
  }

  /** Capture a fence without starting work or invalidating another operation. */
  currentGeneration(): number {
    return this.generation
  }

  current(candidate: number): boolean {
    return candidate === this.generation
  }
}
