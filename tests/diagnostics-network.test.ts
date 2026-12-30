import { EventEmitter } from 'node:events'
import { createServer, request, type ClientRequest } from 'node:http'
import { Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { relayProbeThroughProxy } from '../src/diagnostics.js'

vi.mock('node:http', async importOriginal => {
  const http = await importOriginal<typeof import('node:http')>()
  return { ...http, request: vi.fn(http.request) }
})

async function expectClosed(closed: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error('CONNECT socket remained open')) }, 1_000) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function withConnectProxy(
  respond: (socket: Duplex) => void,
  run: (proxy: URL, closed: Promise<void>) => Promise<void>,
): Promise<void> {
  const sockets = new Set<Duplex>()
  let socketError: Error | undefined
  let markClosed: (() => void) | undefined
  const closed = new Promise<void>(resolve => { markClosed = resolve })
  const server = createServer()
  server.on('connect', (_request, socket) => {
    sockets.add(socket)
    socket.once('error', (error: NodeJS.ErrnoException) => {
      // A client closing the tunnel can end the proxy's read with a reset instead of EOF.
      if (error.code !== 'ECONNRESET' || error.syscall !== 'read') socketError = error
    })
    socket.once('close', () => { sockets.delete(socket); markClosed?.() })
    socket.once('end', () => { socket.end() })
    respond(socket)
    socket.resume()
  })
  try {
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const port = (server.address() as AddressInfo).port
    await run(new URL(`http://127.0.0.1:${port}`), closed)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  if (socketError !== undefined) throw socketError
}

describe('relay diagnostic socket ownership', () => {
  const target = new URL('https://example.test/mobile-access/health')

  it('owns a late client socket error after the HTTP CONNECT handoff', async () => {
    const socket = new Socket()
    const hop = Object.assign(new EventEmitter(), { end() {}, destroy() {} })
    vi.mocked(request).mockReturnValueOnce(hop as unknown as ClientRequest)
    const probe = relayProbeThroughProxy(target, new URL('http://127.0.0.1:1'), 300)
    hop.emit('connect', { statusCode: 407 }, socket)
    await expect(probe).rejects.toThrow('proxy_tunnel_rejected_407')
    expect(socket.destroyed).toBe(true)
    expect(() => socket.emit('error', new Error('late reset'))).not.toThrow()
  })

  it('closes a keep-alive CONNECT socket after proxy rejection', async () => {
    await withConnectProxy(
      socket => { socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: keep-alive\r\nContent-Length: 0\r\n\r\n') },
      async (proxy, closed) => {
        await expect(relayProbeThroughProxy(target, proxy, 300)).rejects.toThrow('proxy_tunnel_rejected_407')
        await expectClosed(closed)
      },
    )
  })

  it('closes the pending CONNECT request when the relay never answers', async () => {
    await withConnectProxy(
      () => {},
      async (proxy, closed) => {
        await expect(relayProbeThroughProxy(target, proxy, 80)).rejects.toThrow('proxy_tunnel_timeout')
        await expectClosed(closed)
      },
    )
  })
})
