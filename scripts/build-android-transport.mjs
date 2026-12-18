import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIBRARY = 'libdsh_mobile_iroh_android_transport.so'
const SYMBOL_PREFIX = 'Java_io_github_sayach_dshmobile_IrohNative_'

/** Explicit supported ABI/compiler pairs; API 29 matches this app's minimum SDK. */
export const ABI_TARGETS = Object.freeze({
  'arm64-v8a': { rust: 'aarch64-linux-android', clang: 'aarch64-linux-android29', machine: 183 },
  'x86_64': { rust: 'x86_64-linux-android', clang: 'x86_64-linux-android29', machine: 62 },
})

/** Validate native LOAD/RELRO segments without relying on localized tool output. */
export function inspectElf(bytes, expectedMachine) {
  if (bytes.length < 64 || !bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))
    || bytes[4] !== 2 || bytes[5] !== 1) throw new Error('expected a little-endian ELF64 shared library')
  if (bytes.readUInt16LE(16) !== 3 || bytes.readUInt16LE(18) !== expectedMachine) {
    throw new Error('native library type or architecture differs from its APK ABI')
  }
  const offset = Number(bytes.readBigUInt64LE(32))
  const entrySize = bytes.readUInt16LE(54)
  const count = bytes.readUInt16LE(56)
  if (!Number.isSafeInteger(offset) || entrySize < 56 || count === 0
    || offset + entrySize * count > bytes.length) throw new Error('invalid ELF program headers')
  const loads = []
  for (let index = 0; index < count; index += 1) {
    const at = offset + index * entrySize
    const type = bytes.readUInt32LE(at)
    if (type === 1) {
      const alignment = bytes.readBigUInt64LE(at + 48)
      if (alignment < 16_384n) throw new Error('ELF LOAD is not 16 KB aligned')
      loads.push(alignment.toString())
    }
    if (type === 0x6474e552) {
      const end = bytes.readBigUInt64LE(at + 16) + bytes.readBigUInt64LE(at + 40)
      if (end % 16_384n !== 0n) throw new Error('ELF RELRO end is not 16 KB aligned')
    }
  }
  if (loads.length === 0) throw new Error('ELF has no LOAD segments')
  return { machine: expectedMachine, loadAlignments: loads }
}

/** Validate the command line before any Cargo command or output mutation. */
export function parseOptions(args) {
  const options = { abis: ['arm64-v8a', 'x86_64'], output: join(ROOT, 'artifacts/android/jniLibs') }
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    const value = args[++index]
    if (!['--ndk', '--abis', '--output', '--verify-apk', '--build-tools', '--variant'].includes(flag) || !value) {
      throw new Error(`invalid Android transport argument: ${flag}`)
    }
    if (flag === '--abis') options.abis = value.split(',')
    else if (flag === '--output') options.output = resolve(value)
    else if (flag === '--ndk') options.ndk = resolve(value)
    else if (flag === '--build-tools') options.buildTools = resolve(value)
    else if (flag === '--variant') options.variant = value
    else options.apk = resolve(value)
  }
  if (options.abis.length === 0 || new Set(options.abis).size !== options.abis.length
    || options.abis.some(abi => !Object.hasOwn(ABI_TARGETS, abi))) throw new Error('unsupported or duplicate ABI')
  if (options.variant && !['full', 'compatibility'].includes(options.variant)) throw new Error('unsupported APK variant')
  return options
}

/** A passing zip alignment check alone is insufficient for a native-enabled APK. */
export function verifyApkEntries(entries, abis) {
  for (const abi of abis) {
    const expected = `lib/${abi}/${LIBRARY}`
    if (entries.filter(entry => entry === expected).length !== 1) throw new Error(`APK must contain exactly one ${abi} transport library`)
  }
  const unexpected = entries.filter(entry => entry.startsWith('lib/') && entry.endsWith(`/${LIBRARY}`)
    && !abis.some(abi => entry === `lib/${abi}/${LIBRARY}`))
  if (unexpected.length) throw new Error('APK contains an unselected transport ABI')
}

/** Compatibility downloads must remain installable without a supported native ABI. */
export function verifyCompatibilityApkEntries(entries) {
  if (entries.some(entry => entry.startsWith('lib/'))) throw new Error('compatibility APK must not contain native libraries')
}

/** Native TLS needs its JVM verifier even when R8 cannot see the JNI references. */
export function verifyNativeDex(bytes) {
  const dex = bytes.toString('latin1')
  for (const name of ['Lio/github/sayach/dshmobile/IrohNative;',
    'Lorg/rustls/platformverifier/CertificateVerifier;', 'Lorg/rustls/platformverifier/VerificationResult;',
    'nativeInitialize', 'nativeConnect', 'nativeClose', 'nativeStatus']) {
    if (!dex.includes(name)) throw new Error(`APK is missing a JNI/TLS runtime entry: ${name}`)
  }
}

/** Room instantiates this exact class by reflection during AndroidX Startup. */
export function hasWorkDatabaseConstructor(dump) {
  const database = dump.split(/^\s*Class descriptor\s*:\s*/mu)
    .find(block => block.startsWith("'Landroidx/work/impl/WorkDatabase_Impl;'"))
  return database !== undefined
    && /Superclass\s*:\s*'Landroidx\/work\/impl\/WorkDatabase;'/u.test(database)
    && /name\s*:\s*'<init>'\s+type\s*:\s*'\(\)V'\s+access\s*:\s*0x[\da-fA-F]+\s+\(PUBLIC\b/u.test(database)
}

function run(command, args, env = process.env, capture = false) {
  const result = spawnSync(command, args, { cwd: ROOT, env, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${capture ? result.stderr : ''}`)
  return result.stdout ?? ''
}

async function resolveNdk(options) {
  if (options.ndk) return options.ndk
  const configured = process.env.ANDROID_NDK_HOME || process.env.ANDROID_NDK_ROOT
  if (configured) return resolve(configured)
  throw new Error('pass --ndk or set ANDROID_NDK_HOME to an explicitly selected NDK version')
}

async function main() {
  const options = parseOptions(process.argv.slice(2))
  if (options.apk) {
    if (!options.buildTools) throw new Error('--verify-apk requires an explicit --build-tools directory')
    // Android builds already require a JDK; its archive reader avoids an owned ZIP parser.
    const entries = run('jar', ['tf', options.apk], process.env, true).split(/\r?\n/u).filter(Boolean)
    if (options.variant === 'compatibility') verifyCompatibilityApkEntries(entries)
    else verifyApkEntries(entries, options.abis)
    const dexEntries = entries.filter(entry => /^classes(?:[1-9]\d*)?\.dex$/u.test(entry))
    if (dexEntries.length === 0) throw new Error('APK has no DEX entries')
    const temporary = await mkdtemp(join(tmpdir(), 'dsh-mobile-apk-dex-'))
    try {
      const result = spawnSync('jar', ['xf', options.apk, ...dexEntries], { cwd: temporary, encoding: 'utf8', windowsHide: true })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error('Cannot extract APK DEX for JNI/TLS verification')
      const dexdump = join(options.buildTools, process.platform === 'win32' ? 'dexdump.exe' : 'dexdump')
      const callable = dexEntries.some(entry => {
        const dump = spawnSync(dexdump, [join(temporary, entry)], {
          encoding: 'utf8', windowsHide: true, maxBuffer: 128 * 1024 * 1024,
        })
        if (dump.error) throw dump.error
        if (dump.status !== 0) throw new Error('Cannot inspect APK startup classes')
        return hasWorkDatabaseConstructor(dump.stdout)
      })
      if (!callable) throw new Error('Missing public WorkDatabase_Impl() required by AndroidX Startup')
      if (options.variant !== 'compatibility') verifyNativeDex(Buffer.concat(await Promise.all(dexEntries.map(entry => readFile(join(temporary, entry))))))
    } finally {
      if (dirname(temporary) !== resolve(tmpdir())) throw new Error('Unowned APK verification directory')
      await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
    if (entries.filter(entry => entry === 'assets/THIRD_PARTY_NOTICES.txt').length !== 1) {
      throw new Error('APK must contain its third-party notices')
    }
    const executable = join(options.buildTools, process.platform === 'win32' ? 'zipalign.exe' : 'zipalign')
    run(executable, ['-c', '-P', '16', '-v', '4', options.apk])
    return
  }
  const ndk = await resolveNdk(options)
  const sourceProperties = await readFile(join(ndk, 'source.properties'), 'utf8')
  const revision = /^Pkg\.Revision\s*=\s*(.+)$/mu.exec(sourceProperties)?.[1]?.trim()
  if (!revision) throw new Error('selected NDK has no package revision')
  const host = process.platform === 'win32' ? 'windows-x86_64'
    : process.platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64'
  const bin = join(ndk, 'toolchains/llvm/prebuilt', host, 'bin')
  const exe = process.platform === 'win32' ? '.exe' : ''
  const clang = join(bin, `clang${exe}`)
  const ar = join(bin, `llvm-ar${exe}`)
  const nm = join(bin, `llvm-nm${exe}`)
  const strip = join(bin, `llvm-strip${exe}`)
  const targetDirectory = resolve(process.env.CARGO_TARGET_DIR || join(ROOT, 'target'))
  if (!isAbsolute(targetDirectory)) throw new Error('Cargo target directory must be absolute')
  const evidence = { ndk: revision, profile: 'release', api: 29, libraries: {} }
  for (const abi of options.abis) {
    const spec = ABI_TARGETS[abi]
    const key = spec.rust.replaceAll('-', '_')
    const env = {
      ...process.env,
      CARGO_TARGET_DIR: targetDirectory,
      [`CARGO_TARGET_${key.toUpperCase()}_LINKER`]: clang,
      [`CARGO_TARGET_${key.toUpperCase()}_RUSTFLAGS`]:
        `-C link-arg=--target=${spec.clang} -C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-z,common-page-size=16384`,
      [`CC_${key}`]: clang,
      [`CXX_${key}`]: join(bin, `clang++${exe}`),
      [`AR_${key}`]: ar,
      [`CFLAGS_${key}`]: `--target=${spec.clang}`,
      [`CXXFLAGS_${key}`]: `--target=${spec.clang}`,
    }
    // The shared Rust workspace lives in native/, not the repository root, so
    // the manifest is named explicitly; outputs still land in the Cargo
    // target directory above.
    run('cargo', ['build', '--locked', '--release', '--manifest-path', join(ROOT, 'native', 'Cargo.toml'), '--package', 'dsh-mobile-iroh-android-transport', '--target', spec.rust], env)
    const library = join(targetDirectory, spec.rust, 'release', LIBRARY)
    const output = join(options.output, abi)
    await mkdir(output, { recursive: true })
    const packagedLibrary = join(output, LIBRARY)
    await copyFile(library, packagedLibrary)
    run(strip, ['--strip-unneeded', packagedLibrary], env)
    const bytes = await readFile(packagedLibrary)
    const elf = inspectElf(bytes, spec.machine)
    const symbols = run(nm, ['--dynamic', '--defined-only', packagedLibrary], env, true)
    for (const name of ['nativeInitialize', 'nativeConnect', 'nativeClose', 'nativeStatus']) {
      if (!symbols.includes(`${SYMBOL_PREFIX}${name}`)) throw new Error(`missing JNI export: ${name}`)
    }
    evidence.libraries[abi] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...elf }
  }
  const unexpected = (await readdir(options.output, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !options.abis.includes(entry.name))
  if (unexpected.length) throw new Error(`stale unselected ABI output: ${unexpected.map(entry => entry.name).join(', ')}`)
  await writeFile(join(options.output, 'verification.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
}
