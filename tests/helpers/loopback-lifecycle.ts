import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGatewayConfig } from '../../src/config.js'
import { MobileAccessGateway } from '../../src/gateway.js'
import { MemoryDeviceStore } from '../../src/storage.js'

/** Real gateway on a controller-selected loopback port; no external tunnel or upstream traffic. */
export async function startLoopbackGateway(origin: string, port: number): Promise<MobileAccessGateway> {
  const config = parseGatewayConfig({
    listenHost: '127.0.0.1', listenPort: port,
    upstreamOrigin: 'http://127.0.0.1:1',
    publicAuthorities: [new URL(origin).host], allowedCidrs: ['127.0.0.0/8'],
    stateFile: join(tmpdir(), `dsh-loopback-${crypto.randomUUID()}.json`),
    tls: { mode: 'disabled' },
  })
  const gateway = new MobileAccessGateway(Object.freeze({ ...config, publicTls: true }), new MemoryDeviceStore())
  await gateway.start()
  return gateway
}

/** Prove release at the OS boundary, rather than checking a controller's cached status. */
export async function assertPortReleased(port: number, host = '127.0.0.1'): Promise<void> {
  if (port <= 0) throw new Error('Expected a previously assigned port')
  const probe = createServer(socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, host, resolve)
  })
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
}
