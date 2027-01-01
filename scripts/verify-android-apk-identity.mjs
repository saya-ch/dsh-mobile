import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function singleMatch(source, pattern, label) {
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw new Error(`${label} must appear exactly once`)
  return matches[0][1]
}

export function verifyReleaseIdentity(gradle, tag, descriptor, apks) {
  const name = singleMatch(gradle, /^\s*applicationId\s*=\s*"([^"]+)"\s*$/gm, 'Gradle applicationId')
  const versionName = singleMatch(gradle, /^\s*versionName\s*=\s*"([^"]+)"\s*$/gm, 'Gradle versionName')
  const versionCode = singleMatch(gradle, /^\s*versionCode\s*=\s*([1-9]\d*)\s*$/gm, 'Gradle versionCode')
  if (tag !== `android-v${versionName}`) throw new Error(`Android tag ${tag} does not match Gradle versionName ${versionName}`)
  if (descriptor.releaseTag !== tag || descriptor.version !== versionName || descriptor.versionCode !== Number(versionCode)) {
    throw new Error('Android release descriptor does not match the tag and Gradle versions')
  }

  if (apks.length !== 2) throw new Error('Expected both iroh and compatibility APKs')
  for (const { path, badging } of apks) {
    // Only the package header describes the APK itself. Other lines describe its components.
    const header = singleMatch(badging, /^package: (.+)$/gm, `${path} package header`)
    for (const [field, expected] of Object.entries({ name, versionName, versionCode })) {
      const actual = singleMatch(header, new RegExp(`(?:^| )${field}='([^']+)'(?= |$)`, 'g'), `${path} ${field}`)
      if (actual !== expected) throw new Error(`${path} ${field}: expected ${expected}, got ${actual}`)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [aapt2, tag, gradlePath, descriptorPath, ...paths] = process.argv.slice(2)
  if (paths.length !== 2 || paths[0] === paths[1]) {
    throw new Error('Expected aapt2, tag, Gradle file, release descriptor and two distinct APK paths')
  }
  const gradle = readFileSync(gradlePath, 'utf8')
  const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'))
  const apks = paths.map(path => ({
    path,
    badging: execFileSync(aapt2, ['dump', 'badging', path], { encoding: 'utf8' }),
  }))
  verifyReleaseIdentity(gradle, tag, descriptor, apks)
  console.log(`Verified both APK identities for ${tag} (versionCode ${descriptor.versionCode}).`)
}
