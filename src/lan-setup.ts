import { execFileText as execFile } from './exec-file.js'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { parseJsonText } from './json-file.js'
import {
  ensureManagedCa,
  parseManagedSetup,
  refreshManagedServerCertificate,
  type LanNetwork,
  type ManagedSetup,
} from './managed-setup.js'
import { restrictPrivateFile } from './private-file.js'

const FIREWALL_TCP_RULE = 'DSH Mobile HTTPS'
const FIREWALL_UDP_RULE = 'DSH Mobile Discovery'
const MIN_MANAGED_PORT = 1024
const MAX_MANAGED_PORT = 65535

/** Files and active address produced by one explicit LAN setup confirmation. */
export interface ManagedLanSetupResult {
  readonly setup: ManagedSetup
  readonly network: LanNetwork
  readonly origin: string
  readonly androidCertificate: string
}

/** Inputs required to prepare the managed LAN listener without starting it. */
export interface ManagedLanSetupOptions {
  readonly setupFile: string
  readonly controlFile: string
  readonly network: LanNetwork
  readonly listenPort: number
  readonly dshPort: number
  readonly configureFirewall: boolean
}

function assertManagedPort(port: number, name: string): void {
  if (!Number.isSafeInteger(port) || port < MIN_MANAGED_PORT || port > MAX_MANAGED_PORT) {
    throw new Error(`${name} must be from ${String(MIN_MANAGED_PORT)} through ${String(MAX_MANAGED_PORT)}`)
  }
}

/** Longest failure detail carried in the thrown message. */
const MAX_FAILURE_DETAIL_CHARS = 512
/** How much of the end to keep, where PowerShell puts its error id. */
const TAIL_DETAIL_CHARS = 200

/**
 * Strip the elevated invocation and filesystem locations from PowerShell text.
 *
 * The launcher's stderr quotes the command it ran, including the base64
 * `-EncodedCommand` payload, and the elevated script quotes its own scratch
 * path. Neither helps an operator, and both can push the one useful line past
 * the length bound, so they are replaced before the detail is bounded.
 */
function redactPowerShellDetail(value: string): string {
  return value
    .replace(/EncodedCommand\s+\S+/giu, 'EncodedCommand <redacted>')
    .replace(/\b[A-Za-z0-9+/]{64,}={0,2}\b/gu, '<redacted>')
    .replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s'"]*/gu, '<path>')
}

/** Bounded, redacted detail for a failed elevated Windows operation. */
export function powerShellFailureDetail(error: unknown, innerError = ''): string {
  if (!(error instanceof Error)) return 'unknown failure'
  // A non-zero exit surfaces as a numeric code; a spawn failure uses a string.
  const code = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
    ? ` (${String(error.code)})`
    : ''
  // The elevated process cannot write to the launcher's stderr, so its own
  // catch block persists the record first; that text wins over the launcher's.
  const stderr = innerError.trim() === '' && 'stderr' in error && typeof error.stderr === 'string'
    ? error.stderr
    : innerError
  const cleaned = redactPowerShellDetail(stderr).trim().replace(/\s+/gu, ' ')
  // PowerShell puts its error id on the last line, and that id is the part that
  // survives localisation. Trimming only the head would cut it off on a long
  // launcher line, so keep both ends when the text has to be shortened.
  const detail = cleaned.length <= MAX_FAILURE_DETAIL_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_FAILURE_DETAIL_CHARS - TAIL_DETAIL_CHARS - 1)}…${cleaned.slice(-TAIL_DETAIL_CHARS)}`
  return `${code}${detail === '' ? '' : `: ${detail}`}`
}

/**
 * Whether a failure is the person declining the elevation prompt.
 *
 * Two shapes reach here, both from `Start-Process -Verb RunAs`:
 *
 * - A cancellation code. -1 is what PowerShell reports, passed on as 4294967295
 *   because the wrapper's exit code is unsigned; 1223 is the Win32 form.
 * - Exit code 1 on a localised Windows. The text is in the system code page, so
 *   it arrives as replacement characters and cannot be matched by wording. The
 *   stable part is the error id on the last line: an `InvalidOperationException`
 *   from `StartProcessCommand` is what a declined prompt raises, while a genuine
 *   failure of that command reports a different exception type.
 */
const ELEVATION_DECLINED = new Set([-1, 1223, 4294967295])

/**
 * How PowerShell words a cancelled elevation, in the locales this project ships.
 *
 * `Start-Process` reports a declined prompt with exit code 1, not one of the
 * cancellation codes, so the text is the only thing that separates a decision
 * from a failure. Only whole phrases are matched; a fragment would classify an
 * unrelated error.
 */
const ELEVATION_CANCELLED_TEXT = new RegExp([
  String.raw`\bthe operation was cancell?ed by the user\b`,
  String.raw`\boperation cancelled by user\b`,
  String.raw`操作已被用户取消`,
  String.raw`操作已被取消`,
  String.raw`操作はユーザーによって取り消されました`,
  String.raw`작업이 사용자에 의해 취소되었습니다`,
].join('|'), 'iu')

export function isElevationDeclined(error: unknown, detail = ''): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false
  if (typeof error.code === 'number' && ELEVATION_DECLINED.has(error.code)) return true
  // Exit code 1 is what a declined prompt reports on a localised Windows; the
  // phrase is what proves the person cancelled rather than policy refusing.
  return error.code === 1 && ELEVATION_CANCELLED_TEXT.test(detail)
}

/**
 * Whether the failure is consistent with the elevation prompt being refused.
 *
 * `Start-Process` gives a declined prompt and an elevation refused by policy the
 * same error identity, and on a localised Windows both arrive in the system code
 * page. They mean different things: one is a decision, the other leaves the
 * firewall unconfigured. This therefore reports the ambiguity rather than
 * deciding it.
 */
export function mayBeRefusedElevation(error: unknown, detail: string): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 1
    && /InvalidOperationException,Microsoft\.PowerShell\.Commands\.StartProcessCommand/u.test(detail)
}

/** Default sink for a scratch directory that could not be removed. */
function warnFirewallCleanupFailure(detail: string): void {
  process.emitWarning(`Windows firewall temporary cleanup failed (${detail})`, {
    code: 'DSH_MOBILE_FIREWALL_CLEANUP_FAILED',
  })
}

/**
 * Remove the elevated helper's scratch directory without touching the run's outcome.
 *
 * The directory is created before elevation and removed in a `finally`, so a
 * cleanup failure must not replace the firewall error that explains the
 * failure, and must not fail a run that already succeeded. It stays observable
 * instead: the removal error's code is reported to the warning sink, whose own
 * failure is ignored for the same reason.
 * @param directory - scratch path created for this run.
 * @param options - injectable removal and warning sink for tests.
 */
export async function discardFirewallScratch(
  directory: string,
  options: { readonly remove?: (path: string) => Promise<void>; readonly warn?: (detail: string) => void } = {},
): Promise<void> {
  const remove = options.remove ?? ((path: string) => rm(path, { recursive: true, force: true }))
  try {
    await remove(directory)
  } catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'unknown'
    const warn = options.warn ?? warnFirewallCleanupFailure
    try { warn(code) } catch { /* a warning observer must not replace the primary outcome */ }
  }
}

/**
 * The PowerShell to run the firewall script with.
 *
 * Resolving `powershell.exe` through PATH fails on a host that was started with a
 * stripped environment — the report was a spawn `ENOENT`, not a PowerShell error.
 * The absolute path under `SystemRoot` does not depend on PATH; the bare name
 * stays as the fallback for a host that does not set it.
 */
export async function windowsPowerShell(): Promise<string> {
  // A worker thread's `process.env` is a case-sensitive snapshot on Windows
  // preserving whatever key casing the parent process passed (not always
  // uppercase), rather than the main thread's case-insensitive proxy.
  const root = [process.env.SystemRoot, process.env.SYSTEMROOT, process.env.windir, process.env.WINDIR]
    .find(value => typeof value === 'string' && value.length > 0)
  if (root !== undefined) {
    const absolute = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    try {
      await access(absolute)
      return absolute
    } catch {
      // Fall through to the name and let the spawn failure speak for itself.
    }
  }
  return 'powershell.exe'
}

async function runElevatedPowerShell(script: string): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-mobile-firewall-'))
  const errorFile = join(temporary, 'error.log')
  const escapedErrorFile = errorFile.replaceAll("'", "''")
  const wrapped = [
    `$__dshMobileErrorFile = '${escapedErrorFile}'`,
    'try {',
    script,
    '} catch {',
    '  try { [IO.File]::WriteAllText($__dshMobileErrorFile, ($_ | Out-String)) } catch {}',
    '  throw',
    '}',
  ].join('\n')
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64')
  try {
    // Resolve once: the launcher and the elevated child it starts must both use
    // the same absolute path, because the child's PATH is not the launcher's.
    const powershell = await windowsPowerShell()
    const launch = elevatedLauncherCommand(encoded, powershell)
    await execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', launch], { windowsHide: true })
  } catch (error) {
    let innerError = ''
    try {
      innerError = (await readFile(errorFile, 'utf8')).replace(/^\uFEFF/u, '')
    } catch {
      // The elevated process may not have started or reached its catch block.
    }
    const detail = powerShellFailureDetail(error, innerError)
    // A cancellation code with no text is the person deciding; that is not a
    // fault and does not reach a report.
    if (isElevationDeclined(error, detail))
      throw new Error('Windows firewall elevation was declined', { cause: error })
    // Same identity, two meanings. Say both instead of guessing: a firewall left
    // unconfigured is a failure someone has to act on.
    if (mayBeRefusedElevation(error, detail)) {
      throw new Error(
        `Windows firewall setup did not start${detail} `
        + 'The elevation prompt may have been declined, or policy may have refused it.',
        { cause: error },
      )
    }
    throw new Error(`Windows firewall operation failed${detail}`, { cause: error })
  } finally {
    await discardFirewallScratch(temporary)
  }
}

/**
 * The command that starts the elevated helper.
 *
 * The encoding preamble is the point: PowerShell writes console output in the
 * system code page, while Node decodes it as UTF-8. On a Simplified Chinese
 * Windows that difference turns every message into replacement characters —
 * unreadable in a report and impossible to match on. Setting the console output
 * encoding to UTF-8 makes the bytes agree; on a host already running UTF-8 it
 * changes nothing, and it is guarded so a host without a console cannot fail the
 * command over it.
 *
 * `executable` is the PowerShell path for the elevated child; its single quotes
 * are doubled for the PowerShell string. The default keeps the bare-name form
 * for callers that have no resolved path.
 */
export function elevatedLauncherCommand(encoded: string, executable = 'powershell.exe'): string {
  // PowerShell single-quoted strings escape a quote by doubling it.
  const quotedExecutable = executable.replaceAll("'", "''")
  return [
    "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {};",
    `$ErrorActionPreference = 'Stop'; $process = Start-Process -FilePath '${quotedExecutable}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
    `  -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${encoded}')`,
    '; exit $process.ExitCode',
  ].join(' ')
}

function firewallRuleScript(name: string, protocol: 'TCP' | 'UDP', port: number): readonly string[] {
  return [
    `$rules = @(Get-NetFirewallRule -DisplayName '${name}' -ErrorAction SilentlyContinue)`,
    'if ($rules.Count -eq 0) {',
    `  New-NetFirewallRule -DisplayName '${name}' -Direction Inbound -Action Allow -Protocol ${protocol} -LocalPort ${String(port)} -RemoteAddress LocalSubnet -Profile Any | Out-Null`,
    '} else {',
    '  foreach ($rule in $rules) {',
    '    $rule | Set-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -Profile Any',
    `    $rule | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -Protocol ${protocol} -LocalPort ${String(port)}`,
    '    $rule | Get-NetFirewallAddressFilter | Set-NetFirewallAddressFilter -RemoteAddress LocalSubnet',
    '  }',
    '}',
    `$verified = @(Get-NetFirewallRule -DisplayName '${name}' -ErrorAction Stop | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Profile -eq 'Any' })`,
    `$matchingPort = @($verified | Get-NetFirewallPortFilter | Where-Object { $_.Protocol -eq '${protocol}' -and $_.LocalPort -contains '${String(port)}' })`,
    `$matchingAddress = @($verified | Get-NetFirewallAddressFilter | Where-Object { $_.RemoteAddress -contains 'LocalSubnet' })`,
    `if ($verified.Count -eq 0 -or $matchingPort.Count -eq 0 -or $matchingAddress.Count -eq 0) { throw "DSH Mobile firewall rule '${name}' is not active with the expected scope" }`,
  ]
}

/** Build the elevated Windows firewall script without removing a working rule first. */
export function windowsFirewallSetupScript(port: number): string {
  assertManagedPort(port, 'Windows firewall port')
  return [
    "$ErrorActionPreference = 'Stop'",
    ...firewallRuleScript(FIREWALL_TCP_RULE, 'TCP', port),
    ...firewallRuleScript(FIREWALL_UDP_RULE, 'UDP', port),
  ].join('\n')
}

/** Install or update the two Windows inbound rules used by the managed LAN listener. */
export async function configureWindowsFirewall(port: number): Promise<void> {
  if (process.platform !== 'win32') return
  await runElevatedPowerShell(windowsFirewallSetupScript(port))
}

/** Remove only the two Windows firewall rules owned by DSH Mobile. */
export async function removeWindowsFirewall(): Promise<void> {
  if (process.platform !== 'win32') return
  await runElevatedPowerShell([
    "$ErrorActionPreference = 'Stop'",
    `Get-NetFirewallRule -DisplayName '${FIREWALL_TCP_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
    `Get-NetFirewallRule -DisplayName '${FIREWALL_UDP_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
  ].join('; '))
}

async function readPreservedManagedSetup(
  setupFile: string,
): Promise<Partial<Pick<ManagedSetup, 'extraAllowedCidrs' | 'extraAccessAddresses' | 'loopbackTunnel' | 'loopbackTunnelPort'>> | undefined> {
  try {
    const parsed = parseManagedSetup(parseJsonText(await readFile(setupFile, 'utf8')))
    return {
      ...(parsed.extraAllowedCidrs === undefined ? {} : { extraAllowedCidrs: parsed.extraAllowedCidrs }),
      ...(parsed.extraAccessAddresses === undefined ? {} : { extraAccessAddresses: parsed.extraAccessAddresses }),
      ...(parsed.loopbackTunnel === undefined ? {} : { loopbackTunnel: parsed.loopbackTunnel }),
      ...(parsed.loopbackTunnelPort === undefined ? {} : { loopbackTunnelPort: parsed.loopbackTunnelPort }),
    }
  } catch {
    // Missing, legacy v1, or corrupt setup files must not block explicit setup recovery.
    return undefined
  }
}

/** Generate private TLS material and persist a managed setup selected by the user. */
export async function prepareManagedLanSetup(options: ManagedLanSetupOptions): Promise<ManagedLanSetupResult> {
  if (!isAbsolute(options.setupFile) || !isAbsolute(options.controlFile)) {
    throw new Error('managed LAN setup paths must be absolute')
  }
  assertManagedPort(options.listenPort, 'managed LAN listenPort')
  assertManagedPort(options.dshPort, 'managed LAN dshPort')
  const preserved = await readPreservedManagedSetup(options.setupFile)
  const directory = dirname(options.setupFile)
  const tlsDirectory = join(directory, 'tls')
  await mkdir(tlsDirectory, { recursive: true, mode: 0o700 })
  const managedTls: ManagedSetup['tls'] = {
    mode: 'managed',
    caCertFile: join(tlsDirectory, 'ca.pem'),
    caKeyFile: join(tlsDirectory, 'ca-key.pem'),
    certFile: join(tlsDirectory, 'server-cert.pem'),
    keyFile: join(tlsDirectory, 'server-key.pem'),
  }
  const ca = await ensureManagedCa(managedTls, {
    certFile: join(tlsDirectory, 'cert.pem'),
    keyFile: join(tlsDirectory, 'key.pem'),
  })
  const setup: ManagedSetup = {
    version: 2,
    networkInterface: options.network.name,
    listenPort: options.listenPort,
    upstreamOrigin: `http://127.0.0.1:${String(options.dshPort)}`,
    ...preserved,
    tls: managedTls,
  }
  await refreshManagedServerCertificate(setup, options.network.address)
  const androidCertificate = join(tlsDirectory, 'dsh-mobile-ca.cer')
  await writeFile(androidCertificate, ca.raw, { mode: 0o600 })
  await Promise.all([
    ...Object.values(managedTls).filter(value => value !== 'managed').map(file => restrictPrivateFile(file)),
    restrictPrivateFile(androidCertificate),
  ])
  if (options.configureFirewall) await configureWindowsFirewall(options.listenPort)
  await Promise.all([
    writeFile(options.setupFile, `${JSON.stringify({
      ...setup,
      tls: Object.fromEntries(Object.entries(setup.tls)
        .map(([key, value]) => [key, typeof value === 'string' ? value.replaceAll('\\', '/') : value])),
    }, null, 2)}\n`, { mode: 0o600 }),
    writeFile(options.controlFile, '{"version":1,"enabled":true}\n', { mode: 0o600 }),
  ])
  await Promise.all([restrictPrivateFile(options.setupFile), restrictPrivateFile(options.controlFile)])
  return Object.freeze({
    setup: Object.freeze(setup),
    network: Object.freeze({ ...options.network }),
    origin: `https://${options.network.address}:${String(options.listenPort)}`,
    androidCertificate,
  })
}
