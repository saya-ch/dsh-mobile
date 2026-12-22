import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertPinnedSslSource } from './android-ssl-release-policy.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const alphaColorTypes = new Set([4, 6])

function fail(message) {
  throw new Error(message)
}

async function read(relativePath, encoding) {
  return readFile(resolve(root, relativePath), encoding)
}

function singleMatch(source, pattern, label) {
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1 || matches[0][1] === undefined) {
    fail(`${label} must appear exactly once`)
  }
  return matches[0][1]
}

function androidResourceNames(source, element) {
  return [...source.matchAll(new RegExp(`<${element}\\s+name="([^"]+)"`, 'gu'))]
    .map(match => match[1])
    .filter(value => value !== undefined)
    .sort()
}

function requireSameResourceNames(referenceSource, candidateSource, element, candidateLabel) {
  const reference = androidResourceNames(referenceSource, element)
  const candidate = androidResourceNames(candidateSource, element)
  if (reference.length === 0 || JSON.stringify(candidate) !== JSON.stringify(reference)) {
    fail(`${candidateLabel} must define the same Android ${element} resources as the default locale`)
  }
}

/**
 * The Android format tokens of one resource, in order.
 *
 * Android's getString takes positional arguments (%1$s), so the index, the conversion and
 * the precision all have to match between locales: a changed token renders wrong content
 * without raising anything.
 */
/**
 * Extract Android format tokens from one string body.
 *
 * Shapes that must be seen: %1$s, %2$d, %1$.1f, %1$02d and the plain %s / %d. A percent that
 * is not followed directly by a conversion character ("100% ready", "50%off") produces no
 * token, and "%1$s" / "%s" normalise to different keys on purpose: the position is part of
 * what the translation has to line up.
 */
function formatTokens(body) {
  const tokens = []
  // A conversion is % + optional position + optional width/precision + a conversion char,
  // with no spaces anywhere: "100% ready" is copy, not a format.
  for (const match of body.matchAll(/%(\d+\$)?[-#+0,(]*\d*(?:\.(\d+))?([a-zA-Z])/gu)) {
    // The precision is part of the identity: %1$.1f and %1$.2f print different numbers, so a
    // language that changes one changes what the user reads. Leaving it out made that
    // mutation invisible.
    const precision = match[2] === undefined ? '' : `.${match[2]}`
    tokens.push(`${match[1] ?? ''}${precision}${match[3]}`)
  }
  return tokens.sort()
}

function androidFormatTokens(source, name) {
  const pattern = new RegExp(
    `<string\\b[^>]*\\bname="${name}"[^>]*>([\\s\\S]*?)</string>`, 'u')
  const match = pattern.exec(source)
  if (match === null) return null
  return formatTokens(match[1])
}

/** The format tokens of every quantity of a plurals resource, keyed by quantity. */
function androidPluralTokens(source, name) {
  const pattern = new RegExp(`<plurals\\s+name="${name}"[^>]*>([\\s\\S]*?)</plurals>`, 'u')
  const match = pattern.exec(source)
  if (match === null) return null
  const result = {}
  for (const item of match[1].matchAll(/<item\s+quantity="([^"]+)"[^>]*>([\s\S]*?)<\/item>/gu)) {
    result[item[1]] = formatTokens(item[2])
  }
  return result
}

/** The quantity keys a plurals resource declares, e.g. ["one", "other"]. */
function androidPluralQuantities(source, name) {
  const pattern = new RegExp(`<plurals\\s+name="${name}"[^>]*>([\\s\\S]*?)</plurals>`, 'u')
  const match = pattern.exec(source)
  if (match === null) return null
  return [...match[1].matchAll(/quantity="([^"]+)"/gu)].map(item => item[1]).sort()
}

function requireSameFormatTokens(referenceSource, candidateSource, candidateLabel) {
  const names = androidResourceNames(referenceSource, 'string')
  for (const name of names) {
    const reference = androidFormatTokens(referenceSource, name)
    const candidate = androidFormatTokens(candidateSource, name)
    if (reference === null || candidate === null) continue
    if (JSON.stringify(reference) !== JSON.stringify(candidate)) {
      fail(`${candidateLabel} must use the same Android format tokens as the default locale for "${name}"`)
    }
  }
}

/**
 * The plural quantities each language must provide.
 *
 * Android resolves a missing quantity through the same locale's "other" and then the default
 * locale, so a dropped "one" is not a crash: the plural renders with the wrong grammar
 * ("Trovate 1 installazioni"). That is still a defect, so the forms each language needs are
 * required explicitly. CLDR differs per language, which is why this is a per-language list
 * rather than an exact set match — Italian also has "many", and requiring it everywhere would
 * reject correct translations.
 */
const REQUIRED_PLURAL_FORMS = {
  'values': ['one', 'other'],
  'values-de': ['one', 'other'],
  'values-es': ['one', 'other'],
  'values-fr': ['one', 'other'],
  'values-it': ['one', 'other'],
  'values-ja': ['other'],
  'values-ko': ['other'],
  'values-zh-rCN': ['other'],
}

function requireSamePluralQuantities(referenceSource, candidateSource, candidateLabel, folder) {
  const required = REQUIRED_PLURAL_FORMS[folder] ?? ['other']
  for (const name of androidResourceNames(referenceSource, 'plurals')) {
    const reference = androidPluralQuantities(referenceSource, name)
    const candidate = androidPluralQuantities(candidateSource, name)
    if (reference === null || candidate === null) continue
    for (const form of required) {
      if (!candidate.includes(form)) {
        fail(`${candidateLabel} is missing the "${form}" plural form for "${name}"`)
      }
    }
    // A plural item's own format tokens matter as much as a string's: getQuantityString
    // throws IllegalFormatConversionException when a quantity changes %d to %1$s.
    const referenceTokens = androidPluralTokens(referenceSource, name)
    const candidateTokens = androidPluralTokens(candidateSource, name)
    if (referenceTokens === null || candidateTokens === null) continue
    for (const quantity of Object.keys(referenceTokens)) {
      const expected = referenceTokens[quantity]
      const actual = candidateTokens[quantity]
      if (actual === undefined) continue
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        fail(`${candidateLabel} must use the same format tokens as the default locale `
          + `for the "${quantity}" form of "${name}"`)
      }
    }
  }
}

function pngMetadata(buffer, label) {
  if (buffer.length < 33 || !buffer.subarray(0, pngSignature.length).equals(pngSignature)) {
    fail(`${label} is not a valid PNG`)
  }
  const ihdrLength = buffer.readUInt32BE(8)
  const ihdrName = buffer.toString('ascii', 12, 16)
  if (ihdrLength !== 13 || ihdrName !== 'IHDR') fail(`${label} has an invalid IHDR chunk`)

  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  const colorType = buffer[25]
  if (colorType === undefined) fail(`${label} has a truncated IHDR chunk`)

  let offset = 8
  let hasTransparencyChunk = false
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const chunkEnd = offset + 12 + length
    if (chunkEnd > buffer.length) fail(`${label} has a truncated PNG chunk`)
    const chunkName = buffer.toString('ascii', offset + 4, offset + 8)
    if (chunkName === 'tRNS') hasTransparencyChunk = true
    offset = chunkEnd
    if (chunkName === 'IEND') break
  }

  return {
    width,
    height,
    hasAlpha: alphaColorTypes.has(colorType) || hasTransparencyChunk,
  }
}

async function checkPng(relativePath, expectedWidth, expectedHeight = expectedWidth, requireAlpha = false) {
  const metadata = pngMetadata(await read(relativePath), relativePath)
  if (metadata.width !== expectedWidth || metadata.height !== expectedHeight) {
    fail(`${relativePath} must be ${expectedWidth}x${expectedHeight}, got ${metadata.width}x${metadata.height}`)
  }
  if (requireAlpha && !metadata.hasAlpha) {
    fail(`${relativePath} must contain an alpha channel for its transparent background`)
  }
}

async function checkBrandAndStoreIcon() {
  const masterPath = 'apps/mobile/brand/app-icon-master.png'
  const master = pngMetadata(await read(masterPath), masterPath)
  if (master.width !== master.height || master.width < 1024) {
    fail(`${masterPath} must be square and at least 1024x1024, got ${master.width}x${master.height}`)
  }
  if (!master.hasAlpha) fail(`${masterPath} must contain an alpha channel`)
  await checkPng('apps/mobile/store/android/icon-512.png', 512, 512, true)
}

/**
 * Every non-default Android locale, read from the resource directory.
 *
 * The list used to be hardcoded, so a new values-xx folder would have been skipped by every
 * check below — the gate would have passed while the app showed untranslated strings. The
 * count is asserted as well, so adding a language has to be a deliberate act.
 */
const ANDROID_LOCALE_LABEL = {
  'values-de': 'German',
  'values-es': 'Spanish',
  'values-fr': 'French',
  'values-it': 'Italian',
  'values-ja': 'Japanese',
  'values-ko': 'Korean',
  'values-zh-rCN': 'Chinese',
}

async function readAndroidLocales() {
  const directory = resolve(root, 'apps/mobile/android/app/src/main/res')
  const entries = await readdir(directory, { withFileTypes: true })
  const folders = entries
    .filter(entry => entry.isDirectory() && /^values-[A-Za-z-]+$/u.test(entry.name))
    .map(entry => entry.name)
    .sort()
  const locales = []
  for (const folder of folders) {
    const path = resolve(directory, folder, 'strings.xml')
    try {
      await stat(path)
    } catch {
      // A values-night or values-v21 folder carries no strings of its own.
      continue
    }
    locales.push({
      folder,
      label: ANDROID_LOCALE_LABEL[folder] ?? folder,
      source: await readFile(path, 'utf8'),
    })
  }
  return locales
}

async function checkAndroid() {
  const discovered = await readAndroidLocales()
  if (discovered.length !== Object.keys(ANDROID_LOCALE_LABEL).length) {
    fail(`the Android app must ship exactly ${Object.keys(ANDROID_LOCALE_LABEL).length} translated locales, `
      + `found ${discovered.length}: ${discovered.map(locale => locale.folder).join(', ')}`)
  }
  const [gradle, manifest, networkSecurity, discovery, nativeAuth, nativeSessionReuse, nsdDiscovery, credentialStore, pairedDeviceStore, credentialStorage, webViewClient, scanActivity, qrDecoder, nativeBridge, taskNotificationPublisher, backgroundNotificationService, nativeBridgePolicy, mainActivity, defaultStrings, defaultColors, nightColors, clientSource, mobileLayoutSource, nativeMobileSource] = await Promise.all([
    read('apps/mobile/android/app/build.gradle.kts', 'utf8'),
    read('apps/mobile/android/app/src/main/AndroidManifest.xml', 'utf8'),
    read('apps/mobile/android/app/src/main/res/xml/network_security_config.xml', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/LanDiscovery.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/NativeAuthClient.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/NativeSessionReuse.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/NsdDiscovery.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/DeviceCredentialStore.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/PairedDeviceStore.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/CredentialStorage.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/SecureWebViewClient.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/ScanActivity.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/QrDecoder.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/NativeBridge.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/TaskNotificationPublisher.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/BackgroundNotificationService.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/NativeBridgePolicy.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/MainActivity.kt', 'utf8'),
    read('apps/mobile/android/app/src/main/res/values/strings.xml', 'utf8'),
    read('apps/mobile/android/app/src/main/res/values/colors.xml', 'utf8'),
    read('apps/mobile/android/app/src/main/res/values-night/colors.xml', 'utf8'),
    read('src/client.ts', 'utf8'),
    read('src/mobile-layout.ts', 'utf8'),
    read('src/native-mobile.ts', 'utf8'),
  ])
  const compileSdk = singleMatch(gradle, /^\s*compileSdk\s*=\s*(\d+)\s*$/gm, 'Android compileSdk')
  const targetSdk = singleMatch(gradle, /^\s*targetSdk\s*=\s*(\d+)\s*$/gm, 'Android targetSdk')
  const versionName = singleMatch(gradle, /^\s*versionName\s*=\s*"([^"]+)"\s*$/gm, 'Android versionName')
  if (compileSdk !== '36' || targetSdk !== '36') {
    fail(`Android compileSdk and targetSdk must both be 36, got ${compileSdk} and ${targetSdk}`)
  }
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(versionName)) {
    fail('Android versionName must be a stable numeric SemVer independent of the plugin version')
  }
  if (!/android:icon="@mipmap\/ic_launcher"/.test(manifest)
    || !/android:roundIcon="@mipmap\/ic_launcher"/.test(manifest)) {
    fail('Android manifest must use the checked launcher icon for icon and roundIcon')
  }
  if (!/android:usesCleartextTraffic="false"/.test(manifest)) {
    fail('Android manifest must keep cleartext traffic disabled')
  }
  for (const permission of [
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.NEARBY_WIFI_DEVICES',
    'android.permission.CHANGE_WIFI_MULTICAST_STATE',
  ]) {
    if (!manifest.includes(permission)) fail(`Android manifest must declare ${permission}`)
  }
  if (!nativeAuth.includes('/mobile-access/discovery') || !nativeAuth.includes('/mobile-access/auth/native-probe')
    || !nativeAuth.includes('HttpsURLConnection')) {
    fail('Android LAN discovery and reachability must probe the HTTPS gateway endpoints')
  }
  if (!discovery.includes('NsdDiscovery.scan') || !nsdDiscovery.includes('_dsh-mobile._tcp.')) {
    fail('Android LAN discovery must listen for DSH DNS-SD services')
  }
  if (!credentialStore.includes('AndroidCredentialEncryption') || !credentialStorage.includes('AndroidKeyStore') || !credentialStorage.includes('AES/GCM/NoPadding')) {
    fail('Android device credentials must remain encrypted by Android Keystore AES-GCM')
  }
  for (const marker of ['AndroidCredentialEncryption', 'dsh_mobile_devices_v1', 'deviceToken', 'caCertificate', 'PairedDeviceStatus', 'CredentialRead.Unreadable -> throw CredentialStorageUnavailable()']) {
    if (!pairedDeviceStore.includes(marker)) fail(`Android paired-device store is missing ${marker}`)
  }
  if (networkSecurity.includes('src="user"')) {
    fail('Android must not trust system-wide user-installed CAs')
  }
  if (!manifest.includes('android.permission.CAMERA')) {
    fail('Android manifest must declare CAMERA for QR pairing')
  }
  if (!manifest.includes('android.permission.POST_NOTIFICATIONS')) {
    fail('Android manifest must declare POST_NOTIFICATIONS for task reminders')
  }
  if (!manifest.includes('android.permission.RECORD_AUDIO')) {
    fail('Android manifest must declare RECORD_AUDIO for in-app voice input')
  }
  // Keep communication-audio support available to WebView voice input.
  if (!manifest.includes('android.permission.MODIFY_AUDIO_SETTINGS')) {
    fail('Android manifest must declare MODIFY_AUDIO_SETTINGS for WebView communication audio support')
  }
  for (const marker of ['WebViewPermissionPolicy.shouldGrantAudioCapture', 'VOICE_PERMISSION_REQUEST']) {
    if (!mainActivity.includes(marker)) fail(`Android WebView microphone grant is missing ${marker}`)
  }
  if (!qrDecoder.includes('MultiFormatReader') || !scanActivity.includes('QrDecoder.decodeNv21')) {
    fail('Android QR pairing must keep ZXing decoding wired to the scanner')
  }
  if (/\.\s*addJavascriptInterface\s*\(/u.test(nativeBridge)
    || /^\s*@(?:android\.webkit\.)?JavascriptInterface\b/mu.test(nativeBridge)) {
    fail('Android native bridge must not use the legacy JavascriptInterface API')
  }
  for (const marker of ['WebViewCompat.addWebMessageListener', 'setOf(origin.serialized)', 'MAX_MESSAGE_BYTES', 'MAX_PENDING', 'files.pick', 'camera.capture']) {
    if (!nativeBridge.includes(marker)) fail(`Android native bridge is missing ${marker}`)
  }
  for (const marker of ['notification.notify']) {
    if (!nativeBridge.includes(marker)) fail(`Android task reminders are missing ${marker}`)
  }
  for (const marker of ['NotificationChannel', 'notification_channel_tasks', 'ic_task_notification', 'VISIBILITY_PRIVATE']) {
    if (!taskNotificationPublisher.includes(marker)) fail(`Android task notification publisher is missing ${marker}`)
  }
  if (!manifest.includes('android.permission.FOREGROUND_SERVICE_DATA_SYNC')) {
    fail('Android background notification service must declare FOREGROUND_SERVICE_DATA_SYNC')
  }
  for (const marker of ['/mobile-access/background-events', 'taskProgressSessionReuse.session(record, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)', 'PinnedTls.socketFactory']) {
    if (!backgroundNotificationService.includes(marker)) fail(`Android background notification service is missing ${marker}`)
  }
  if (!nativeSessionReuse.includes('NativeAuthClient.renew(')) {
    fail('Android native session reuse is missing NativeAuthClient.renew')
  }
  for (const marker of ['event.target instanceof Element', 'scrollPositions.get(scroller)', "event: 'page.scroll'"]) {
    if (!nativeBridge.includes(marker)) fail(`Android floating toolbar scroll tracking is missing ${marker}`)
  }
  for (const marker of ['POST_NOTIFICATIONS', 'TASK_NOTIFICATION_PERMISSION_REQUEST', 'ACTION_APP_NOTIFICATION_SETTINGS']) {
    if (!mainActivity.includes(marker)) fail(`Android task-reminder permission UI is missing ${marker}`)
  }
  for (const marker of ['showDeviceList', 'PairedDeviceStore', 'setOnLongClickListener', 'PREFERENCE_LAUNCH_BEHAVIOR', 'device_status_revoked', 'confirmDeleteDevice']) {
    if (!mainActivity.includes(marker)) fail(`Android paired-device management is missing ${marker}`)
  }
  if (!nativeBridgePolicy.includes('TASK_NOTIFICATION_CHANNEL_ID')
    || !nativeBridgePolicy.includes('sanitizeNotificationField')
    || !nativeBridgePolicy.includes('sanitizeNotificationTag')) {
    fail('Android task reminders must bound notification text through NativeBridgePolicy')
  }
  if (!nativeBridge.includes('NativeBridgePolicy.isTrustedMessage(origin, sourceOrigin.toString(), isMainFrame)')
    || !nativeBridgePolicy.includes('isMainFrame && GatewayOrigin.parse(sourceOrigin) == origin')) {
    fail('Android native bridge must accept only exact-origin main-frame WebMessages')
  }
  requireSameResourceNames(defaultColors, nightColors, 'color', 'Night theme')
  // The screens paint their own wash, grid and base fill; a hardcoded translucent
  // white scrim is what made the old artwork unreadable in one of the two themes.
  for (const resource of ['app_background', 'app_grid_line', 'app_aurora_one']) {
    if (!defaultColors.includes(`name="${resource}"`) || !nightColors.includes(`name="${resource}"`)) {
      fail(`Android screen background resource ${resource} is missing from one theme`)
    }
  }
  for (const marker of ['R.color.app_background', 'R.color.app_grid_line', 'R.color.app_aurora_one']) {
    if (!mainActivity.includes(marker)) fail(`Android screen backgrounds must use ${marker}`)
  }
  if (mainActivity.includes('0x99FFFFFF')) {
    fail('Android screen backgrounds must not hardcode a translucent white scrim')
  }
  if (!mainActivity.includes('DSHMobile/${BuildConfig.VERSION_NAME}')) {
    fail('Android WebView user agent must report BuildConfig.VERSION_NAME')
  }
  // Every non-default locale must declare the same resources. A language added here
  // without this list would drift silently: the checks would pass while the app showed
  // untranslated strings.
  for (const { folder, label, source } of discovered) {
    requireSameResourceNames(defaultStrings, source, 'string', label)
    requireSameResourceNames(defaultStrings, source, 'plurals', label)
    requireSameFormatTokens(defaultStrings, source, label)
    requireSamePluralQuantities(defaultStrings, source, label, folder)
  }
  if (![clientSource, mobileLayoutSource, nativeMobileSource].every(source => !source.includes('dsh-mobile-control-locale'))) {
    fail('Web plugin language must follow DSH and must not persist an independent locale preference')
  }
  assertPinnedSslSource(webViewClient)

  const densitySizes = {
    mdpi: 48,
    hdpi: 72,
    xhdpi: 96,
    xxhdpi: 144,
    xxxhdpi: 192,
  }
  await Promise.all(Object.entries(densitySizes).map(([density, size]) =>
    checkPng(`apps/mobile/android/app/src/main/res/mipmap-${density}/ic_launcher.png`, size, size, true)))
}

/** Every Funnel sidecar ships as its own optional package keyed by runtime target. */
const FUNNEL_TARGETS = [
  { os: 'win32', cpu: 'x64', header: 'MZ' },
  { os: 'linux', cpu: 'x64', header: 'ELF' },
  { os: 'linux', cpu: 'arm64', header: 'ELF' },
  { os: 'darwin', cpu: 'x64', header: 'Mach-O', cpuType: 0x01000007 },
  { os: 'darwin', cpu: 'arm64', header: 'Mach-O', cpuType: 0x0100000c },
]

/**
 * The main package no longer carries the sidecars: each target is published as
 * `dsh-mobile-funnel-<os>-<cpu>` and declared as an optional dependency, so npm
 * installs only the binary this machine can run. Both halves have to agree — a
 * package that is not declared is unreachable, and a declaration with no package
 * breaks every install of that platform.
 */
async function checkFunnelHost() {
  const [manifestSource, goModule, goSum, source, thirdPartyLicenses] = await Promise.all([
    read('package.json', 'utf8'),
    read('native/funnel-host/go.mod', 'utf8'),
    read('native/funnel-host/go.sum', 'utf8'),
    read('native/funnel-host/main.go', 'utf8'),
    read('FUNNEL_THIRD_PARTY_LICENSES.txt', 'utf8'),
  ])
  const manifest = JSON.parse(manifestSource)
  const mainFiles = Array.isArray(manifest.files) ? manifest.files : []
  if (manifest.files?.some(file => file.startsWith('bin/dsh-mobile-funnel-'))) {
    fail('the main package must not bundle Funnel binaries; they ship as optional packages')
  }
  if (!manifest.files?.includes('THIRD_PARTY_NOTICES.md')) fail('package files must include third-party notices')
  if (!manifest.files?.includes('FUNNEL_THIRD_PARTY_LICENSES.txt')) {
    fail('package files must include the generated Funnel third-party licenses')
  }
  if (!/^go 1\.26\.6$/mu.test(goModule) || !/^require tailscale\.com v1\.102\.3$/mu.test(goModule)) {
    fail('Funnel host must pin Go 1.26.6 and Tailscale 1.102.3')
  }
  if (goSum.length === 0 || !source.includes('tailscale.com/tsnet')) fail('Funnel host source and module checksums are incomplete')
  for (const { os, cpu, header, cpuType } of FUNNEL_TARGETS) {
    const name = `dsh-mobile-funnel-${os}-${cpu}`
    const directory = `packages/funnel-${os}-${cpu}`
    const fileName = os === 'win32' ? `${name}.exe` : name
    const [source, binary] = await Promise.all([
      read(`${directory}/package.json`, 'utf8'),
      read(`${directory}/${fileName}`),
    ])
    const metadata = JSON.parse(source)
    if (metadata.name !== name) fail(`${directory}/package.json must be named ${name}`)
    // The version is the platform package's own: these ship a compiled Go binary that
    // changes far less often than the plugin. The plugin resolves the package by name,
    // so only the declared pin has to name an existing version, not the main one.
    if (typeof metadata.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(metadata.version)) {
      fail(`${name} must declare a publishable version, found ${JSON.stringify(metadata.version)}`)
    }
    if (metadata.private === true) fail(`${name} must be publishable`)
    // Exactly one entry each: npm reads a multi-entry array as "this package serves
    // all of them", so a stray second value would install the wrong architecture and
    // fail at exec time instead of being skipped at install time.
    if (!Array.isArray(metadata.os) || metadata.os.length !== 1 || metadata.os[0] !== os) {
      fail(`${name} must declare os exactly [${os}], found ${JSON.stringify(metadata.os)}`)
    }
    if (!Array.isArray(metadata.cpu) || metadata.cpu.length !== 1 || metadata.cpu[0] !== cpu) {
      fail(`${name} must declare cpu exactly [${cpu}], found ${JSON.stringify(metadata.cpu)}`)
    }
    if (typeof metadata.license !== 'string' || metadata.license.length === 0) {
      fail(`${name} must declare a licence`)
    }
    if (!Array.isArray(metadata.files) || !metadata.files.includes(fileName)) {
      fail(`${name} must publish ${fileName}`)
    }
    if (!(await stat(`${directory}/LICENSE`).catch(() => undefined))?.isFile()) {
      fail(`${name} must carry a LICENSE file`)
    }
    if (metadata.repository?.directory !== directory) {
      fail(`${name} must point repository.directory at ${directory}`)
    }
    if (manifest.optionalDependencies?.[name] !== metadata.version) {
      fail(`the main package must pin ${name}@${metadata.version}, found ${JSON.stringify(manifest.optionalDependencies?.[name])}`)
    }
    if (binary.byteLength >= 40 * 1024 * 1024) fail(`${name} must remain below 40 MiB`)
    if (binary.byteLength < 8) fail(`${name} is truncated`)
    if (header === 'MZ') {
      if (binary.subarray(0, 2).toString('ascii') !== 'MZ') fail(`${name} must be a Windows executable`)
    } else if (header === 'ELF') {
      if (binary[0] !== 0x7f || binary.subarray(1, 4).toString('ascii') !== 'ELF') {
        fail(`${name} must be a Linux executable`)
      }
    } else {
      // A cross-build silently producing the other architecture has to fail here
      // rather than reach a package whose whole purpose is that architecture.
      if (binary.readUInt32LE(0) !== 0xfeedfacf) fail(`${name} must be a 64-bit Mach-O executable`)
      if (binary.readUInt32LE(4) !== cpuType) fail(`${name} must be built for its declared CPU type`)
    }
  }
  for (const entry of mainFiles) {
    if (entry.startsWith('packages/funnel-')) fail(`the main package must not bundle ${entry}`)
    if (entry.startsWith('bin/dsh-mobile-funnel-')) fail(`the main package must not bundle ${entry}`)
  }
  const declared = Object.keys(manifest.optionalDependencies ?? {}).filter(name => name.startsWith('dsh-mobile-funnel-'))
  const expected = FUNNEL_TARGETS.map(({ os, cpu }) => `dsh-mobile-funnel-${os}-${cpu}`)
  if (declared.length !== expected.length || expected.some(name => !declared.includes(name))) {
    fail(`the main package must declare exactly these optional Funnel packages: ${expected.join(', ')}`)
  }
  const lock = JSON.parse(await read('package-lock.json', 'utf8'))
  for (const { os, cpu } of FUNNEL_TARGETS) {
    const name = `dsh-mobile-funnel-${os}-${cpu}`
    const entry = lock.packages?.[`node_modules/${name}`]
    if (entry === undefined) fail(`package-lock.json has no entry for ${name}; npm ci will refuse to run`)
    const platformManifest = JSON.parse(await read(`packages/funnel-${os}-${cpu}/package.json`, 'utf8'))
    if (entry.version !== platformManifest.version) {
      fail(`package-lock.json pins ${name}@${entry.version}, its own manifest declares ${platformManifest.version}`)
    }
    if (entry.resolved !== `file:packages/funnel-${os}-${cpu}`) {
      fail(`package-lock.json must resolve ${name} from its source directory, found ${entry.resolved}`)
    }
  }
  if (lock.packages?.['']?.version !== manifest.version) {
    fail(`package-lock.json root version must be ${manifest.version}`)
  }

  if (!thirdPartyLicenses.includes('Go toolchain: go1.26.6')
    || !thirdPartyLicenses.includes('Embedded third-party modules:')
    || !thirdPartyLicenses.includes('--- BEGIN Go toolchain LICENSE ---')
    || !thirdPartyLicenses.includes('--- BEGIN Go toolchain PATENTS ---')) {
    fail('Funnel third-party license artifact is incomplete')
  }
}

async function main() {
  await Promise.all([
    checkBrandAndStoreIcon(),
    checkAndroid(),
    checkFunnelHost(),
  ])
  console.log('mobile release assets ok: transparent Android icons and Android API 36')
}

main().catch((error) => {
  console.error(`mobile release check failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
