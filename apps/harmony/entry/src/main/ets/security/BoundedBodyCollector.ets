/** Bounds streaming HTTP response bodies before buffering or decoding. */
export class BoundedBodyCollector {
  private readonly maxBytes: number
  private chunks: Uint8Array[] = []
  private totalBytes: number = 0
  private overflowed: boolean = false

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes
  }

  checkContentLength(raw: string | string[] | undefined): boolean {
    if (this.overflowed) return false
    if (raw === undefined) return true
    const values: string[] = typeof raw === 'string' ? [raw] : raw
    for (const item of values) {
      const trimmed: string = item.trim()
      if (!/^[0-9]+$/.test(trimmed)) continue
      const declared: number = Number(trimmed)
      if (!Number.isSafeInteger(declared) || declared > this.maxBytes) {
        this.overflowed = true
        this.chunks = []
        this.totalBytes = 0
        return false
      }
    }
    return true
  }

  append(chunk: ArrayBuffer): boolean {
    if (this.overflowed) return false
    if (chunk.byteLength === 0) return true
    if (this.totalBytes + chunk.byteLength > this.maxBytes) {
      this.overflowed = true
      this.chunks = []
      this.totalBytes = 0
      return false
    }
    // Copy incoming data because the transport may reuse its native buffer.
    const copy: Uint8Array = new Uint8Array(chunk.byteLength)
    copy.set(new Uint8Array(chunk))
    this.chunks.push(copy)
    this.totalBytes += copy.byteLength
    return true
  }

  isOverflowed(): boolean {
    return this.overflowed
  }

  byteLength(): number {
    return this.totalBytes
  }

  toUint8Array(): Uint8Array {
    const output: Uint8Array = new Uint8Array(this.totalBytes)
    let offset: number = 0
    for (const chunk of this.chunks) {
      output.set(chunk, offset)
      offset += chunk.byteLength
    }
    return output
  }
}
