/**
 * Prepare the R8 mapping upload for a release build.
 *
 * A release build is R8 output, so a crash report carries obfuscated names and
 * only the mapping can turn them back. The mapping exists on the machine that
 * built the APK and nowhere else, so it has to be uploaded with the release —
 * once it is gone, the crashes it would have explained cannot be read.
 *
 * The SDK finds the mapping by a UUID: the app carries it in its manifest and
 * the upload names it. Both must be the same one, and the upload happens after
 * the build, so the UUID is written to a file the build reads.
 *
 * The two variants of a release — the full one with the native transport and
 * the compatibility one without it — are built from different inputs and so
 * produce different mappings, even though they share an application id. Each
 * therefore needs its own UUID, which is why the UUID is chosen per variant
 * rather than once per release.
 *
 * Usage: node scripts/prepare-android-proguard.mjs --write-uuid [--variant name]
 *        node scripts/prepare-android-proguard.mjs --mapping <path> --apk <path>
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index < 0 ? undefined : args[index + 1]
}

/** Where the build reads the UUID from. One file per variant. */
const uuidFile = (variant) => resolve(`apps/mobile/android/sentry-proguard-uuid${variant === undefined ? '' : `-${variant}`}.txt`)

if (args.includes('--write-uuid')) {
  const uuid = randomUUID()
  const file = uuidFile(option('variant'))
  writeFileSync(file, `${uuid}\n`, 'utf8')
  console.log(uuid)
  process.exit(0)
}

const mapping = option('mapping')
const apk = option('apk')
const variant = option('variant')

if (mapping === undefined || apk === undefined) {
  console.error('usage: --mapping <path> --apk <path> [--variant name]')
  process.exit(2)
}

const uuidPath = uuidFile(variant)
if (!existsSync(uuidPath)) {
  console.error(`missing ${uuidPath}: the build was not given a mapping UUID`)
  process.exit(1)
}

const uuid = readFileSync(uuidPath, 'utf8').trim()
if (uuid === '') {
  console.error('the mapping UUID file is empty')
  process.exit(1)
}

/**
 * Whether the APK carries the UUID.
 *
 * The manifest inside an APK is binary XML: its values live in a string pool
 * as UTF-16, and the pool's alignment is not known in advance, so the bytes
 * are searched at every offset rather than decoded as one long string. The
 * entry is stored compressed, so it is read back out of the archive first.
 */
function apkCarriesUuid(path, value) {
  const needle = Buffer.from(value, 'utf16le')
  const bytes = readFileSync(path)
  const find = (buffer) => {
    for (let offset = 0; offset + needle.length <= buffer.length; offset++) {
      if (buffer.compare(needle, 0, needle.length, offset, offset + needle.length) === 0) {
        return true
      }
    }
    return false
  }
  if (find(bytes)) return true
  // The archive itself stores the manifest deflated, so the entry is read back
  // rather than searched in place.
  const manifest = readManifestEntry(path)
  return manifest !== null && find(manifest)
}

/** The APK's manifest, uncompressed, or null when it cannot be read. */
function readManifestEntry(path) {
  try {
    const listing = execFileSync('tar', ['-tf', path], { encoding: 'utf8' })
    if (!listing.split('\n').some(line => line.trim() === 'AndroidManifest.xml')) return null
    // Read as bytes: the default hands back a decoded string, which would
    // corrupt the UTF-16 string pool this searches.
    return execFileSync('tar', ['-xOf', path, 'AndroidManifest.xml'], { maxBuffer: 64 * 1024 * 1024 })
  } catch {
    return null
  }
}

if (!apkCarriesUuid(apk, uuid)) {
  console.error(`the APK does not carry the mapping UUID ${uuid}`)
  process.exit(1)
}

console.log(JSON.stringify({ uuid, mapping, apk }))
