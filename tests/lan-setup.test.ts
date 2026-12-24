import { X509Certificate } from 'node:crypto'
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  discardFirewallScratch,
  isElevationDeclined,
  mayBeRefusedElevation,
  elevatedLauncherCommand,
  powerShellFailureDetail,
  prepareManagedLanSetup,
  windowsFirewallSetupScript,
  windowsPowerShell,
} from '../src/lan-setup.js'
import { parseManagedSetup } from '../src/managed-setup.js'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('elevated launcher', () => {
  it('resolves PowerShell without depending on PATH', async () => {
    // The report was a spawn ENOENT: the host was started with an environment whose
    // PATH does not carry the system directory, so `powershell.exe` by name was not
    // found. The absolute path under SystemRoot does not depend on PATH.
    const resolved = await windowsPowerShell()
    if (process.platform === 'win32') {
      expect(resolved).toMatch(/[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/iu)
      await expect(access(resolved)).resolves.toBeUndefined()
    } else {
      // No SystemRoot on this platform, so the bare name is the honest answer.
      expect(resolved).toBe('powershell.exe')
    }
  })

  it('normalises the console output encoding before running the helper', () => {
    // PowerShell writes stderr in the system code page; Node decodes UTF-8. On a
    // Chinese Windows the difference turns every message into replacement
    // characters, which is unreadable in a report and unmatchable.
    const command = elevatedLauncherCommand('QUJD')
    expect(command).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')
    // It runs first: a later assignment could not fix bytes already written.
    expect(command.indexOf('OutputEncoding')).toBeLessThan(command.indexOf('Start-Process'))
  })

  it('still carries the encoded script and its exit code', () => {
    const command = elevatedLauncherCommand('QUJD')
    expect(command).toContain("-EncodedCommand','QUJD'")
    expect(command).toContain('exit $process.ExitCode')
  })

  it('quotes a resolved PowerShell path for the elevated Start-Process', () => {
    const executable = "C:\\Program Files\\PowerShell's Tools\\powershell.exe"
    const command = elevatedLauncherCommand('QUJD', executable)
    expect(command).toContain(
      "Start-Process -FilePath 'C:\\Program Files\\PowerShell''s Tools\\powershell.exe' -Verb RunAs",
    )
    // Callers that do not resolve a path keep the previous bare-name default.
    expect(elevatedLauncherCommand('QUJD')).toContain("Start-Process -FilePath 'powershell.exe' -Verb RunAs")
  })
})

describe('declined elevation', () => {
  const withCode = (code: number) => Object.assign(new Error('failed'), { code })

  it('recognises the cancellation codes', () => {
    // -1 as PowerShell reports it, its unsigned form, and the Win32 code.
    for (const code of [-1, 4294967295, 1223]) {
      expect(isElevationDeclined(withCode(code)), String(code)).toBe(true)
    }
  })

  it('recognises a cancellation from the launcher text', () => {
    // A declined prompt reports exit code 1 with the message in the system code
    // page. Once decoded, the phrase proves the person cancelled, so a decision is
    // not reported as a fault.
    expect(isElevationDeclined(withCode(1), ' (1): Start-Process : 操作已被用户取消')).toBe(true)
    expect(isElevationDeclined(withCode(1), ' (1): The operation was canceled by the user.')).toBe(true)
    // Code 1 with unrelated text stays ambiguous rather than being decided.
    expect(isElevationDeclined(withCode(1), ' (1): Start-Process : Something else failed')).toBe(false)
  })

  it('treats an ambiguous Start-Process failure as ambiguous, not as a decision', () => {
    // A Chinese Windows reports a cancelled prompt as exit code 1, with its text in
    // the system code page. But Start-Process raises that same error identity for an
    // elevation refused by policy, a missing executable and a wait timeout, so code 1
    // must not be read as the person deciding: a firewall left unconfigured would
    // then vanish from both the log and the report.
    const detail = ' (1): Start-Process : ????... + CategoryInfo : InvalidOperation: '
      + '(:) [Start-Process]?InvalidOperationException + FullyQualifiedErrorId : '
      + 'InvalidOperationException,Microsoft.PowerShell.Commands.StartProcessCommand'
    expect(isElevationDeclined(withCode(1))).toBe(false)
    expect(mayBeRefusedElevation(withCode(1), detail)).toBe(true)
    // The same code without that identity is an ordinary failure.
    expect(mayBeRefusedElevation(withCode(1), ' (1): Something else went wrong')).toBe(false)
    // A different code carrying the identity is not this case either.
    expect(mayBeRefusedElevation(withCode(5), detail)).toBe(false)
  })

  it('does not treat an unrelated failure as a declined prompt', () => {
    // Code 1 alone is not a decision.
    expect(isElevationDeclined(withCode(1))).toBe(false)
    // No numeric code at all.
    expect(isElevationDeclined(new Error('spawn failed'))).toBe(false)
  })
})

describe('managed LAN setup', () => {
  it('updates an existing firewall rule without deleting it first and verifies the resulting scope', () => {
    const script = windowsFirewallSetupScript(3443)
    expect(script).not.toContain('Remove-NetFirewallRule')
    expect(script).toContain("$rules = @(Get-NetFirewallRule -DisplayName 'DSH Mobile HTTPS'")
    expect(script).toContain('$rule | Set-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -Profile Any')
    expect(script).toContain("$rule | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -Protocol TCP -LocalPort 3443")
    expect(script).toContain("$rule | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -Protocol UDP -LocalPort 3443")
    expect(script).toContain("Get-NetFirewallRule -DisplayName 'DSH Mobile HTTPS' -ErrorAction Stop | Where-Object { $_.Enabled -eq 'True'")
    expect(script).not.toContain("Get-NetFirewallRule -DisplayName 'DSH Mobile HTTPS' -Enabled True")
    expect(script).toContain('$matchingAddress.Count -eq 0')
    expect(() => windowsFirewallSetupScript(443)).toThrow(/Windows firewall port/)
  })

  it('creates private TLS material and an enabled restart state after explicit confirmation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-lan-setup-'))
    directories.push(directory)
    const setupFile = join(directory, 'setup.json')
    const controlFile = join(directory, 'control.json')
    const result = await prepareManagedLanSetup({
      setupFile,
      controlFile,
      network: { name: 'Wi-Fi', address: '192.168.50.8', cidr: '192.168.50.0/24' },
      listenPort: 3443,
      dshPort: 43120,
      configureFirewall: false,
    })

    expect(result.origin).toBe('https://192.168.50.8:3443')
    expect(parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))).toMatchObject({
      version: 2,
      networkInterface: 'Wi-Fi',
      listenPort: 3443,
      upstreamOrigin: 'http://127.0.0.1:43120',
    })
    expect(JSON.parse(await readFile(controlFile, 'utf8'))).toEqual({ version: 1, enabled: true })
    const ca = new X509Certificate(await readFile(result.setup.tls.caCertFile, 'utf8'))
    const server = new X509Certificate(await readFile(result.setup.tls.certFile, 'utf8'))
    expect(ca.ca).toBe(true)
    expect(server.ca).toBe(false)
    expect(server.verify(ca.publicKey)).toBe(true)
    expect(await readFile(result.androidCertificate)).toEqual(ca.raw)
    if (process.platform !== 'win32') {
      for (const file of [...Object.values(result.setup.tls).filter(value => value !== 'managed'), result.androidCertificate, setupFile, controlFile]) {
        expect((await stat(file)).mode & 0o777).toBe(0o600)
      }
    }
  })

  it('preserves validated optional v2 fields and SANs when re-running setup, and recovers from corrupt or v1 files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-lan-setup-preserve-'))
    directories.push(directory)
    const setupFile = join(directory, 'setup.json')
    const controlFile = join(directory, 'control.json')
    await prepareManagedLanSetup({
      setupFile,
      controlFile,
      network: { name: 'Wi-Fi', address: '192.168.50.8', cidr: '192.168.50.0/24' },
      listenPort: 3443,
      dshPort: 43120,
      configureFirewall: false,
    })
    const existing = JSON.parse(await readFile(setupFile, 'utf8')) as Record<string, unknown>
    await writeFile(setupFile, `${JSON.stringify({
      ...existing,
      extraAllowedCidrs: ['192.168.3.0/24'],
      extraAccessAddresses: ['10.233.233.33', 'fd00::1'],
      loopbackTunnel: true,
      loopbackTunnelPort: 14443,
    }, null, 2)}\n`)

    const rerun = await prepareManagedLanSetup({
      setupFile,
      controlFile,
      network: { name: 'Ethernet', address: '192.168.50.9', cidr: '192.168.50.0/24' },
      listenPort: 3443,
      dshPort: 43121,
      configureFirewall: false,
    })
    expect(parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))).toMatchObject({
      version: 2,
      networkInterface: 'Ethernet',
      listenPort: 3443,
      upstreamOrigin: 'http://127.0.0.1:43121',
      extraAllowedCidrs: ['192.168.3.0/24'],
      extraAccessAddresses: ['10.233.233.33', 'fd00::1'],
      loopbackTunnel: true,
      loopbackTunnelPort: 14443,
    })
    const preservedLeaf = new X509Certificate(await readFile(rerun.setup.tls.certFile, 'utf8'))
    expect(preservedLeaf.checkIP('192.168.50.9')).toBe('192.168.50.9')
    expect(preservedLeaf.checkIP('10.233.233.33')).toBe('10.233.233.33')
    expect(preservedLeaf.checkIP('fd00::1')).toBe('fd00::1')
    expect(preservedLeaf.checkIP('127.0.0.1')).toBe('127.0.0.1')
    expect(preservedLeaf.checkIP('::1')).toBe('::1')

    await writeFile(setupFile, '{not valid json')
    const recoveredCorrupt = await prepareManagedLanSetup({
      setupFile,
      controlFile,
      network: { name: 'Wi-Fi', address: '192.168.50.10', cidr: '192.168.50.0/24' },
      listenPort: 3443,
      dshPort: 43122,
      configureFirewall: false,
    })
    const afterCorrupt = parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))
    expect(afterCorrupt.extraAllowedCidrs).toBeUndefined()
    expect(afterCorrupt.extraAccessAddresses).toBeUndefined()
    expect(afterCorrupt.loopbackTunnel).toBeUndefined()
    expect(afterCorrupt.loopbackTunnelPort).toBeUndefined()
    expect(new X509Certificate(await readFile(recoveredCorrupt.setup.tls.certFile, 'utf8')).checkIP('10.233.233.33')).toBeUndefined()

    await writeFile(setupFile, JSON.stringify({ version: 1, listenPort: 3443, extraAccessAddresses: ['10.233.233.33'] }))
    await prepareManagedLanSetup({
      setupFile,
      controlFile,
      network: { name: 'Wi-Fi', address: '192.168.50.11', cidr: '192.168.50.0/24' },
      listenPort: 3443,
      dshPort: 43123,
      configureFirewall: false,
    })
    const afterV1 = parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))
    expect(afterV1.version).toBe(2)
    expect(afterV1.extraAccessAddresses).toBeUndefined()
  })

  it('rejects relative state paths and invalid listener ports before writing setup', async () => {
    await expect(prepareManagedLanSetup({
      setupFile: 'setup.json',
      controlFile: 'control.json',
      network: { name: 'Wi-Fi', address: '192.168.50.8', cidr: '192.168.50.0/24' },
      listenPort: 443,
      dshPort: 3080,
      configureFirewall: false,
    })).rejects.toThrow(/paths must be absolute/)

    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-lan-setup-invalid-'))
    directories.push(directory)
    await expect(prepareManagedLanSetup({
      setupFile: join(directory, 'setup.json'),
      controlFile: join(directory, 'control.json'),
      network: { name: 'Wi-Fi', address: '192.168.50.8', cidr: '192.168.50.0/24' },
      listenPort: 443,
      dshPort: 3080,
      configureFirewall: false,
    })).rejects.toThrow(/listenPort must be from 1024 through 65535/)
  })

  it('carries the launcher exit code and stderr without leaking the elevated command line', () => {
    const encoded = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3ODk='
    const failure = Object.assign(new Error('Command failed'), {
      code: 1,
      stderr: String.raw`Start-Process : This command cannot be run because the user canceled the operation.
At line:1 char:1
+ $process = Start-Process -FilePath 'powershell.exe' -Verb RunAs -EncodedCommand ${encoded}
+ CategoryInfo : InvalidOperation: (:) [Start-Process], InvalidOperationException
+ FullyQualifiedErrorId : StartProcessFailed
C:\Users\alice\AppData\Local\Temp\dsh-mobile-firewall-abc123\error.log`,
    })

    const detail = powerShellFailureDetail(failure)
    expect(detail.startsWith(' (1): ')).toBe(true)
    // The operator needs the cause line; the invocation and scratch path are noise.
    expect(detail).toContain('canceled the operation')
    expect(detail).toContain('EncodedCommand <redacted>')
    expect(detail).not.toContain(encoded)
    expect(detail).not.toContain('C:\\Users')
    expect(detail).not.toContain('AppData')
  })

  it('prefers the elevated error log over the launcher text and bounds the detail', () => {
    const failure = Object.assign(new Error('Command failed'), { code: 9009, stderr: 'launcher text' })
    const innerLog = `${"DSH Mobile firewall rule 'DSH Mobile HTTPS' is not active with the expected scope ".repeat(20)}`

    const detail = powerShellFailureDetail(failure, innerLog)
    expect(detail.startsWith(' (9009): ')).toBe(true)
    expect(detail).toContain('is not active with the expected scope')
    expect(detail).not.toContain('launcher text')
    expect(detail.length).toBeLessThanOrEqual(512 + ' (9009): '.length)
  })

  it('reports a primitive failure without inventing a code', () => {
    expect(powerShellFailureDetail('nope')).toBe('unknown failure')
    expect(powerShellFailureDetail(new Error('plain'))).toBe('')
  })

  it('does not let scratch cleanup replace the run outcome', async () => {
    const warn = vi.fn()
    await expect(discardFirewallScratch('C:\\temp\\dsh-mobile-firewall-x', {
      remove: async () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }) },
      warn,
    })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith('EPERM')
  })

  it('removes the scratch directory quietly when cleanup succeeds', async () => {
    const remove = vi.fn(async () => undefined)
    const warn = vi.fn()
    await discardFirewallScratch('C:\\temp\\dsh-mobile-firewall-y', { remove, warn })
    expect(remove).toHaveBeenCalledWith('C:\\temp\\dsh-mobile-firewall-y')
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps a throwing warning sink from restoring the masking failure', async () => {
    await expect(discardFirewallScratch('C:\\temp\\dsh-mobile-firewall-z', {
      remove: async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }) },
      warn: () => { throw new Error('observer failed') },
    })).resolves.toBeUndefined()
  })
})
