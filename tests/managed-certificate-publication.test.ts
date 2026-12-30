import { createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureManagedCa, issueServerCertificate } from '../src/managed-setup.js'
import { restrictPrivateFile } from '../src/private-file.js'

const fault = vi.hoisted(() => ({
  destination: '',
  openFlag: '',
  remaining: 0,
  codes: [] as string[],
  cleanupFailure: false,
  attempts: 0,
  wait: vi.fn(async (_delay: number) => undefined),
}))
vi.mock('node:timers/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:timers/promises')>()
  return { ...actual, setTimeout: fault.wait }
})
// This fixture runs the retry branches with a Windows platform stub on every OS;
// ACL behavior is covered by private-file-desktop.test.ts.
vi.mock('../src/private-file.js', () => ({ restrictPrivateFile: vi.fn(async () => undefined) }))
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const [path, flag] = args
      if (fault.remaining !== 0 && flag === fault.openFlag && String(path).includes('.server-key.pem.')) {
        const code = fault.codes.shift() ?? 'EPERM'
        if (fault.remaining > 0) fault.remaining -= 1
        fault.attempts += 1
        if (code === 'EEXIST') await actual.writeFile(path, 'another owner', { flag: 'wx' })
        throw Object.assign(new Error('injected key open failure'), { code })
      }
      return actual.open(...args)
    },
    rename: async (source: string, destination: string): Promise<void> => {
      if (fault.remaining !== 0 && destination === fault.destination) {
        const code = fault.codes.shift() ?? 'EPERM'
        if (fault.remaining > 0) fault.remaining -= 1
        fault.attempts += 1
        throw Object.assign(new Error('injected key promotion failure'), { code })
      }
      await actual.rename(source, destination)
    },
    rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
      if (fault.cleanupFailure && String(args[0]).includes('.server-key.pem.') && String(args[0]).endsWith('.tmp')) {
        fault.cleanupFailure = false
        throw new Error('injected temporary cleanup failure')
      }
      await actual.rm(...args)
    },
  }
})

const roots: string[] = []
afterEach(async () => {
  fault.destination = ''
  fault.openFlag = ''
  fault.remaining = 0
  fault.codes = []
  fault.attempts = 0
  fault.cleanupFailure = false
  fault.wait.mockClear()
  vi.mocked(restrictPrivateFile).mockReset()
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-cert-pair-'))
  roots.push(root)
  const files = { mode: 'managed' as const, caCertFile: join(root, 'ca.pem'), caKeyFile: join(root, 'ca-key.pem'), certFile: join(root, 'server.pem'), keyFile: join(root, 'server-key.pem') }
  const ca = await ensureManagedCa(files)
  return { root, files, ca }
}

describe('managed server certificate publication', () => {
  it('retains the original promotion error when temporary cleanup also fails', async () => {
    const { files } = await fixture()
    await issueServerCertificate(files, { commonName: 'original', ipAddresses: ['1.2.3.4'] }, files)
    const oldCert = await readFile(files.certFile)
    const oldKey = await readFile(files.keyFile)
    fault.destination = files.keyFile
    fault.remaining = -1
    fault.cleanupFailure = true
    const failure = await issueServerCertificate(files, { commonName: 'replacement', ipAddresses: ['8.8.8.8'] }, files).catch(error => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect(failure.errors.map((error: Error) => error.message)).toEqual([
      'injected key promotion failure', 'injected temporary cleanup failure',
    ])
    expect(await readFile(files.certFile)).toEqual(oldCert)
    expect(await readFile(files.keyFile)).toEqual(oldKey)
  })

  it('restores the old pair if the second file cannot be promoted', async () => {
    const { root, files, ca } = await fixture()
    await issueServerCertificate(files, { commonName: 'original', ipAddresses: ['1.2.3.4'] }, files)
    const oldCert = await readFile(files.certFile)
    const oldKey = await readFile(files.keyFile)
    fault.destination = files.keyFile
    fault.remaining = -1
    await expect(issueServerCertificate(files, { commonName: 'replacement', ipAddresses: ['8.8.8.8'] }, files))
      .rejects.toThrow('injected key promotion failure')
    expect(await readFile(files.certFile)).toEqual(oldCert)
    expect(await readFile(files.keyFile)).toEqual(oldKey)
    const certificate = new X509Certificate(await readFile(files.certFile))
    expect(certificate.checkPrivateKey(createPrivateKey(await readFile(files.keyFile)))).toBe(true)
    expect(certificate.verify(ca.publicKey)).toBe(true)
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
    fault.remaining = 0
    await issueServerCertificate(files, { commonName: 'retry', ipAddresses: ['8.8.8.8'] }, files)
    expect(new X509Certificate(await readFile(files.certFile)).subjectAltName).toContain('IP Address:8.8.8.8')
  })

  it('withdraws the first file after an interrupted initial installation and allows retry', async () => {
    const { root, files, ca } = await fixture()
    fault.destination = files.keyFile
    fault.remaining = -1
    await expect(issueServerCertificate(files, { commonName: 'initial', ipAddresses: ['1.2.3.4'] }, files))
      .rejects.toThrow('injected key promotion failure')
    await expect(readFile(files.certFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(new X509Certificate(await readFile(files.caCertFile)).fingerprint256).toBe(ca.fingerprint256)
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
    fault.remaining = 0
    await issueServerCertificate(files, { commonName: 'retry', ipAddresses: ['1.2.3.4'] }, files)
    const certificate = new X509Certificate(await readFile(files.certFile))
    expect(certificate.checkPrivateKey(createPrivateKey(await readFile(files.keyFile)))).toBe(true)
  })

  it.each(['wx', 'r+'])('retries transient Windows key staging failures opening with %s', async flag => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const { root, files } = await fixture()
    fault.openFlag = flag
    fault.remaining = 2
    fault.codes = ['EPERM', 'EBUSY']

    await issueServerCertificate(files, { commonName: 'initial', ipAddresses: ['1.2.3.4'] }, files)

    expect(fault.attempts).toBe(2)
    expect(fault.wait.mock.calls.map(call => call[0])).toEqual([50, 100])
    const certificate = new X509Certificate(await readFile(files.certFile))
    expect(certificate.checkPrivateKey(createPrivateKey(await readFile(files.keyFile)))).toBe(true)
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it.each(['wx', 'r+'])('preserves the old pair after eight failed Windows key opens with %s', async flag => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const { root, files } = await fixture()
    await issueServerCertificate(files, { commonName: 'original', ipAddresses: ['1.2.3.4'] }, files)
    const oldCert = await readFile(files.certFile)
    const oldKey = await readFile(files.keyFile)
    fault.openFlag = flag
    fault.remaining = -1

    await expect(issueServerCertificate(files, { commonName: 'replacement', ipAddresses: ['8.8.8.8'] }, files))
      .rejects.toMatchObject({ code: 'EPERM' })

    expect(fault.attempts).toBe(8)
    expect(fault.wait.mock.calls.map(call => call[0])).toEqual([50, 100, 200, 400, 400, 400, 400])
    expect(await readFile(files.certFile)).toEqual(oldCert)
    expect(await readFile(files.keyFile)).toEqual(oldKey)
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('refuses to publish a staged key that gained content before reopening', async () => {
    const { root, files } = await fixture()
    vi.mocked(restrictPrivateFile).mockImplementation(async path => {
      if (path.includes('.server-key.pem.')) {
        const { writeFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
        await writeFile(path, 'unexpected bytes')
      }
    })
    await expect(issueServerCertificate(files, { commonName: 'initial', ipAddresses: ['1.2.3.4'] }, files))
      .rejects.toThrow('managed private temporary file is not empty')
    expect(await readdir(root)).not.toContain('server-key.pem')
    expect(await readdir(root)).not.toContain('server.pem')
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('keeps key material out of the file when restriction fails and reports cleanup failure too', async () => {
    const { root, files } = await fixture()
    const restrictionError = new Error('injected restriction failure')
    let stagedKey = ''
    vi.mocked(restrictPrivateFile).mockImplementation(async path => {
      if (!path.includes('.server-key.pem.')) return
      stagedKey = path
      expect(await readFile(path, 'utf8')).toBe('')
      throw restrictionError
    })
    fault.cleanupFailure = true

    const failure = await issueServerCertificate(files, { commonName: 'initial', ipAddresses: ['1.2.3.4'] }, files)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toEqual([restrictionError, new Error('injected temporary cleanup failure')])
    expect(await readFile(stagedKey, 'utf8')).toBe('')
    expect(await readdir(root)).not.toContain('server.pem')
    expect(await readdir(root)).not.toContain('server-key.pem')
  })

  it('leaves a colliding temporary key untouched when exclusive creation fails', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const { root, files } = await fixture()
    fault.openFlag = 'wx'
    fault.remaining = 1
    fault.codes = ['EEXIST']

    await expect(issueServerCertificate(files, { commonName: 'initial', ipAddresses: ['1.2.3.4'] }, files))
      .rejects.toMatchObject({ code: 'EEXIST' })

    expect(fault.wait).not.toHaveBeenCalled()
    const temporary = (await readdir(root)).filter(name => name.endsWith('.tmp'))
    expect(temporary).toHaveLength(1)
    expect(await readFile(join(root, temporary[0]!), 'utf8')).toBe('another owner')
  })

  it('retries transient Windows certificate promotion contention and then installs the new pair', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const { root, files } = await fixture()
    await issueServerCertificate(files, { commonName: 'original', ipAddresses: ['1.2.3.4'] }, files)
    fault.destination = files.keyFile
    fault.remaining = 2
    fault.codes = ['EPERM', 'EBUSY']

    await issueServerCertificate(files, { commonName: 'replacement', ipAddresses: ['8.8.8.8'] }, files)

    expect(fault.attempts).toBe(2)
    expect(fault.wait.mock.calls.map(call => call[0])).toEqual([50, 100])
    const certificate = new X509Certificate(await readFile(files.certFile))
    expect(certificate.subjectAltName).toContain('IP Address:8.8.8.8')
    expect(certificate.checkPrivateKey(createPrivateKey(await readFile(files.keyFile)))).toBe(true)
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('gives up after eight Windows promotion attempts and restores the old pair', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const { root, files } = await fixture()
    await issueServerCertificate(files, { commonName: 'original', ipAddresses: ['1.2.3.4'] }, files)
    const oldCert = await readFile(files.certFile)
    const oldKey = await readFile(files.keyFile)
    fault.destination = files.keyFile
    fault.remaining = -1
    fault.codes = ['EBUSY']

    const failure: unknown = await issueServerCertificate(
      files, { commonName: 'replacement', ipAddresses: ['8.8.8.8'] }, files,
    ).then(() => undefined, (error: unknown) => error)

    expect(failure).toMatchObject({ code: 'EBUSY', message: 'injected key promotion failure' })
    expect(fault.attempts).toBe(8)
    expect(fault.wait.mock.calls.map(call => call[0])).toEqual([50, 100, 200, 400, 400, 400, 400])
    expect(await readFile(files.certFile)).toEqual(oldCert)
    expect(await readFile(files.keyFile)).toEqual(oldKey)
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('does not retry a Windows-only EPERM on other platforms', async () => {
    vi.stubGlobal('process', { ...process, platform: 'linux' })
    const { files } = await fixture()
    await issueServerCertificate(files, { commonName: 'original', ipAddresses: ['1.2.3.4'] }, files)
    const oldCert = await readFile(files.certFile)
    fault.destination = files.keyFile
    fault.remaining = 1

    await expect(issueServerCertificate(files, { commonName: 'replacement', ipAddresses: ['8.8.8.8'] }, files))
      .rejects.toThrow('injected key promotion failure')

    expect(fault.attempts).toBe(1)
    expect(fault.wait).not.toHaveBeenCalled()
    expect(await readFile(files.certFile)).toEqual(oldCert)
  })
})
