import { createServer } from 'node:http'
import type { AddressInfo, Server } from 'node:net'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseGatewayConfig } from '../src/config.js'
import { MobileAccessGateway } from '../src/gateway.js'
import { MemoryDeviceStore } from '../src/storage.js'

const state = vi.hoisted(() => ({ readFiles: [] as string[] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readFile = actual.readFile.bind(actual) as (...args: unknown[]) => Promise<unknown>
  return {
    ...actual,
    readFile: (...args: unknown[]) => {
      state.readFiles.push(String(args[0]))
      return readFile(...args)
    },
  }
})

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  state.readFiles.length = 0
})

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

describe('legacy custom asset polling', () => {
  it('skips reading and hashing unchanged custom files, then notices a content change', async () => {
    const upstream = createServer((_, response) => { response.end('ok') })
    const upstreamPort = await listen(upstream)
    cleanups.push(async () => {
      upstream.closeAllConnections()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    })
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-legacy-poll-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const customScriptFile = join(directory, 'mobile.js')
    const customCssFile = join(directory, 'mobile.css')
    await writeFile(customScriptFile, 'globalThis.__legacyScript = 1\n')
    await writeFile(customCssFile, 'body { color: black; }\n')

    const config = parseGatewayConfig({
      listenHost: '127.0.0.1',
      listenPort: 0,
      upstreamOrigin: `http://127.0.0.1:${String(upstreamPort)}`,
      publicAuthorities: ['127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: join(directory, 'devices.json'),
      tls: { mode: 'disabled' },
      customScriptFile,
      customCssFile,
    })
    const gateway = new MobileAccessGateway(config, new MemoryDeviceStore())
    await gateway.start()
    cleanups.push(() => gateway.close())
    const internals = gateway as unknown as {
      pollLegacyCustomChanges(): Promise<void>
      readonly legacyCustomDigest: string
    }
    const reads = (path: string): number => state.readFiles.filter(value => value === path).length

    // start() performs the first poll, reading both files once.
    expect(reads(customScriptFile)).toBe(1)
    expect(reads(customCssFile)).toBe(1)
    const initialDigest = internals.legacyCustomDigest

    await internals.pollLegacyCustomChanges()
    await internals.pollLegacyCustomChanges()
    expect(reads(customScriptFile)).toBe(1)
    expect(reads(customCssFile)).toBe(1)
    expect(internals.legacyCustomDigest).toBe(initialDigest)

    await appendFile(customScriptFile, '// changed\n')
    await internals.pollLegacyCustomChanges()
    expect(reads(customScriptFile)).toBe(2)
    expect(reads(customCssFile)).toBe(1)
    expect(internals.legacyCustomDigest).not.toBe(initialDigest)
  })
})
