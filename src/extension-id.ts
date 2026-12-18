/** Shared by the standalone CLI and the host's manifest validator. */
export function isExtensionId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value)
}
