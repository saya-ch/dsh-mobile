/** Wire format of the one-time Mobile browser pairing token. */
export const BROWSER_PAIRING_CODE = /^[A-Za-z0-9_-]{43}$/u

/** Only extract a code from a browser pairing URL issued for the active HTTPS origin. */
export function browserPairingCode(pairUrl: string, origin: string): string | undefined {
  // The gateway issues this exact path, with the token in the fragment (never the query).
  if (!pairUrl.startsWith(`${origin}/mobile-access/pair#`)) return undefined
  try {
    const url = new URL(pairUrl)
    if (url.protocol !== 'https:' || url.origin !== origin) return undefined
    const fragment = new URLSearchParams(url.hash.slice(1))
    const [token, ...duplicates] = fragment.getAll('token')
    return token !== undefined && duplicates.length === 0 && !fragment.has('key') && BROWSER_PAIRING_CODE.test(token) ? token : undefined
  } catch {
    return undefined
  }
}
