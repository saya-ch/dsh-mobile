import { readFileSync } from 'node:fs'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

const { verifyReleaseIdentity } = await import(new URL('../scripts/verify-android-apk-identity.mjs', import.meta.url).href) as {
  verifyReleaseIdentity: (gradle: string, tag: string, descriptor: object, apks: { path: string; badging: string }[]) => void
}

const gradle = `applicationId = "io.github.sayach.dshmobile"
versionCode = 77
versionName = "0.6.1"`
const tag = 'android-v0.6.1'
const descriptor = { releaseTag: tag, version: '0.6.1', versionCode: 77 }
const badging = "package: name='io.github.sayach.dshmobile' versionCode='77' versionName='0.6.1' compileSdkVersion='36'\r\nminSdkVersion:'29'\r\n"
const apks = [{ path: 'iroh.apk', badging }, { path: 'compat.apk', badging }]

describe('Android release APK identity', () => {
  it('accepts both manifests when they agree with Gradle, the tag and the generated descriptor', () => {
    expect(() => verifyReleaseIdentity(gradle, tag, descriptor, apks)).not.toThrow()
  })

  it.each(['iroh.apk', 'compat.apk'])('rejects each mismatched or ambiguous field in %s', path => {
    for (const [field, value] of [['name', 'other.app'], ['versionName', '0.6.2'], ['versionCode', '78']]) {
      const changed = apks.map(apk => apk.path === path
        ? { path, badging: badging.replace(new RegExp(`${field}='[^']+'`), `${field}='${value}'`) }
        : apk)
      expect(() => verifyReleaseIdentity(gradle, tag, descriptor, changed)).toThrow(`${path} ${field}`)
    }
    for (const output of ['', badging + badging, badging.replace("versionCode='77'", ''), badging.replace("versionCode='77'", "versionCode='77' versionCode='78'")]) {
      const changed = apks.map(apk => apk.path === path ? { path, badging: output } : apk)
      expect(() => verifyReleaseIdentity(gradle, tag, descriptor, changed)).toThrow(path)
    }
  })

  it('rejects a missing APK, an inconsistent tag or any stale descriptor field', () => {
    expect(() => verifyReleaseIdentity(gradle, tag, descriptor, apks.slice(0, 1))).toThrow('both')
    expect(() => verifyReleaseIdentity(gradle, 'android-v0.6.2', descriptor, apks)).toThrow('tag')
    for (const change of [{ releaseTag: 'android-v0.6.2' }, { version: '0.6.2' }, { versionCode: 78 }]) {
      expect(() => verifyReleaseIdentity(gradle, tag, { ...descriptor, ...change }, apks)).toThrow('descriptor')
    }
  })

  it('gates signature verification and upload on the generated descriptor and both signed APKs', () => {
    const workflow = load(readFileSync(new URL('../.github/workflows/android-release.yml', import.meta.url), 'utf8')) as {
      jobs: { android: { steps: { run?: string; uses?: string; if?: string }[] } }
    }
    const steps = workflow.jobs.android.steps
    const gate = steps.findIndex(step => step.run?.includes('node scripts/verify-android-apk-identity.mjs'))
    expect(gate).toBeGreaterThan(0)
    expect(steps[gate]?.if).toBeUndefined()
    const command = steps[gate]!.run!
    expect(command).toContain('"$ANDROID_HOME/build-tools/36.0.0/aapt2" "$GITHUB_REF_NAME"')
    expect(command).toContain('apps/mobile/android/app/build.gradle.kts dsh-mobile-android-release.json')
    expect(command).toContain('"dsh-mobile-android-v${version}-iroh.apk" "dsh-mobile-android-v${version}.apk"')
    const descriptorWrite = command.indexOf('writeFileSync("dsh-mobile-android-release.json"')
    expect(descriptorWrite).toBeGreaterThanOrEqual(0)
    expect(descriptorWrite).toBeLessThan(command.indexOf('node scripts/verify-android-apk-identity.mjs'))
    expect(steps.findIndex(step => step.run?.includes('node scripts/verify-android-signature.mjs'))).toBeGreaterThan(gate)
    expect(steps.findIndex(step => step.run?.includes('debug-files proguard upload'))).toBeGreaterThan(gate)
    expect(steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'))).toBeGreaterThan(gate)
  })
})
