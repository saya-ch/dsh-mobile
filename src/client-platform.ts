/**
 * What a paired device is, in the few words that let a person recognise it.
 *
 * The paired-device list had only the stored label, and a phone's pairing screen asks for
 * the pairing code alone, so every row read "Mobile device" — the list could not say which
 * device was which, and revoking one meant guessing. A short id makes rows distinguishable
 * but still meaningless; the request that creates the pairing already carries the browser's
 * user-agent, which names the platform and the browser.
 *
 * Deliberately not a user-agent library: this only has to separate the devices a phone or a
 * desktop actually presents, and an unparsable string must degrade to no description rather
 * than to a wrong one.
 */

/** Platform markers in the order that matters: an Android UA also contains `Linux`. */
const PLATFORMS: readonly (readonly [RegExp, string])[] = Object.freeze([
  [/iPhone/u, 'iPhone'],
  [/iPad/u, 'iPad'],
  [/DSHMobileHarmonyOS\/|HarmonyOS|OpenHarmony/u, 'HarmonyOS'],
  [/Android/u, 'Android'],
  [/Windows NT/u, 'Windows'],
  [/Macintosh|Mac OS X/u, 'Mac'],
  [/Linux/u, 'Linux'],
])

/**
 * Browser markers, most specific first: Edge and Opera put `Chrome` in the string, and
 * every Chromium browser puts `Safari` in it, so a generic name would win by accident.
 */
const BROWSERS: readonly (readonly [RegExp, string])[] = Object.freeze([
  [/Edg[A-Z]?\//u, 'Edge'],
  [/OPR\/|Opera/u, 'Opera'],
  [/Firefox\//u, 'Firefox'],
  [/Chrome\//u, 'Chrome'],
  [/Safari\//u, 'Safari'],
])

const MAX_DESCRIPTION_LENGTH = 48

/**
 * Describe the client behind a user-agent string.
 *
 * @param userAgent - the request's `user-agent` header, when there was one.
 * @returns something like `iPhone · Safari`, or `undefined` when neither part is known.
 */
export function describeClient(userAgent: string | undefined): string | undefined {
  if (userAgent === undefined) return undefined
  const platform = PLATFORMS.find(([pattern]) => pattern.test(userAgent))?.[1]
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1]
  const parts = [platform, browser].filter((part): part is string => part !== undefined)
  if (parts.length === 0) return undefined
  return parts.join(' · ').slice(0, MAX_DESCRIPTION_LENGTH)
}