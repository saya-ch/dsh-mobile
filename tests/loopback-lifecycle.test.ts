import { createServer } from 'node:http'
import { connect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertListenerStopped,
  assertPortReleased,
  captureGatewayListener,
  captureListener,
  startLoopbackGateway,
} from './helpers/loopback-lifecycle.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const ORIGIN = 'https://loopback-lifecycle.test'
/** macOS only configures 127.0.0.1 on loopback by default; other hosts isolate reuse from ephemeral binds. */
const ISOLATED_HOST = process.platform === 'linux' || process.platform === 'win32' ? '127.0.0.2' : '127.0.0.1'

async function listen(server: NetServer, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.off('error', reject); resolve() })
  })
  cleanups.push(async () => {
    for (const socket of connections.get(server) ?? []) socket.destroy()
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()) })
  })
}

const connections = new WeakMap<NetServer, Set<Socket>>()

function track(server: NetServer): Set<Socket> {
  const sockets = new Set<Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  connections.set(server, sockets)
  return sockets
}

describe('loopback listener ownership', () => {
  it('fails the release check for a live original listener', async () => {
    const gateway = await startLoopbackGateway(ORIGIN, 0)
    cleanups.push(() => gateway.close())
    const listener = captureGatewayListener(gateway)
    expect(listener.original.listening).toBe(true)
    expect(listener.port).toBe(gateway.address().port)
    await expect(assertListenerStopped(listener)).rejects.toThrow(/still serving; original 127\.0\.0\.1:\d+ listening=true/u)
  })

  it('waits for completed shutdown, not only the listening flag', async () => {
    const server = createServer((_request, response) => { response.writeHead(200); response.write('held\n') })
    const sockets = track(server)
    await listen(server, 0, '127.0.0.1')
    const listener = captureListener(server)
    // One unfinished response keeps a connection active, so `close()` can only drain.
    const client = connect(listener.port, '127.0.0.1')
    cleanups.push(async () => { client.destroy() })
    await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject) })
    const firstChunk = new Promise<void>((resolve, reject) => { client.once('data', () => resolve()); client.once('error', reject) })
    client.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
    await firstChunk
    server.close()
    expect(server.listening).toBe(false)
    let stopped = false
    const pending = assertListenerStopped(listener).then(() => { stopped = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(stopped).toBe(false)
    for (const socket of sockets) socket.destroy()
    await pending
    expect(server.listening).toBe(false)
  })

  it('proves a real close through the original close event, which the previous rebind assertion cannot show under controlled reuse', async () => {
    const gateway = await startLoopbackGateway(ORIGIN, 0, ISOLATED_HOST)
    const listener = captureGatewayListener(gateway)
    await gateway.close()
    await assertListenerStopped(listener)
    expect(listener.original.listening).toBe(false)
    // The owner no longer exposes the listener after close, which is why it is captured first.
    expect(() => captureGatewayListener(gateway)).toThrow('Gateway HTTP listener owner changed')
    // Controlled reuse: a replacement owns the released number, so the previous rebind assertion
    // fails although the original listener provably stopped.
    const replacement = createNetServer(socket => socket.destroy())
    await listen(replacement, listener.port, ISOLATED_HOST)
    expect(replacement.listening).toBe(true)
    expect((replacement.address() as AddressInfo).port).toBe(listener.port)
    await expect(assertPortReleased(listener.port, ISOLATED_HOST)).rejects.toMatchObject({
      code: 'EADDRINUSE', syscall: 'listen', address: ISOLATED_HOST, port: listener.port,
    })
    await assertListenerStopped(listener)
  })
})
