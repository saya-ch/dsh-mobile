import { once } from 'node:events'
import { createSocket, Socket as UdpSocket } from 'node:dgram'
import { createServer, type AddressInfo, Server as NetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGatewayConfig } from '../../src/config.js'
import { MobileAccessGateway } from '../../src/gateway.js'
import { MemoryDeviceStore } from '../../src/storage.js'

/** Real gateway on a controller-selected loopback port; no external tunnel or upstream traffic. */
export async function startLoopbackGateway(origin: string, port: number, host = '127.0.0.1'): Promise<MobileAccessGateway> {
  const config = parseGatewayConfig({
    listenHost: host, listenPort: port,
    upstreamOrigin: 'http://127.0.0.1:1',
    publicAuthorities: [new URL(origin).host], allowedCidrs: ['127.0.0.0/8'],
    stateFile: join(tmpdir(), `dsh-loopback-${crypto.randomUUID()}.json`),
    tls: { mode: 'disabled' },
  })
  const gateway = new MobileAccessGateway(Object.freeze({ ...config, publicTls: true }), new MemoryDeviceStore())
  await gateway.start()
  return gateway
}

/**
 * Prove availability of a fixed endpoint at the OS boundary.
 *
 * This is a rebind check, not a release proof: a released number can be taken by an
 * unrelated loopback socket before the probe arrives, and that is not a leaked listener.
 * Prefer `captureGatewayListener` before the teardown and `assertListenerStopped` after it.
 */
export async function assertPortReleased(port: number, host = '127.0.0.1'): Promise<void> {
  if (port <= 0) throw new Error('Expected a previously assigned port')
  const probe = createServer(socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, host, resolve)
  })
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
}

export interface CapturedListener {
  /** The real TCP listener, captured before the teardown that releases it. */
  readonly original: NetServer
  readonly host: string
  readonly port: number
  /** Settles on the original listener's own `close` event: its handle is released and every connection has drained. */
  readonly closed: Promise<void>
}

/** Capture a listening server and its close event before anything closes it. */
export function captureListener(server: NetServer): CapturedListener {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a listening TCP server')
  return { original: server, host: address.address, port: address.port, closed: new Promise<void>(resolve => { server.once('close', resolve) }) }
}

/**
 * Capture a running gateway's HTTP listener before exit, disable, disposal or purge.
 *
 * `close()` drops the server field before it awaits the socket, so the listener cannot be
 * recovered afterwards; the owner's own report therefore says nothing about the socket.
 */
export function captureGatewayListener(gateway: MobileAccessGateway): CapturedListener {
  const original: unknown = Reflect.get(gateway, 'server')
  if (!(original instanceof NetServer)) throw new Error('Gateway HTTP listener owner changed')
  return captureListener(original)
}

/** Prove the captured listener itself stopped: its close event fired and it is no longer listening. */
export async function assertListenerStopped(listener: CapturedListener, timeoutMs = 5000): Promise<void> {
  const evidence = (): string => `original ${listener.host}:${String(listener.port)} listening=${String(listener.original.listening)}`
  if (listener.original.listening) throw new Error(`Gateway listener is still serving; ${evidence()}`)
  let timer: NodeJS.Timeout | undefined
  let settled = false
  try {
    settled = await Promise.race([
      listener.closed.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }),
    ])
  } finally { clearTimeout(timer) }
  if (!settled) throw new Error(`Gateway listener close event did not arrive; ${evidence()}`)
  if (listener.original.listening) throw new Error(`Gateway listener is listening again; ${evidence()}`)
}

/** An owned UDP socket that held the discovery port before the production discovery bind ran. */
export interface OccupiedDiscovery {
  /** The TCP port the gateway handed to discovery, once per observed discovery start. */
  readonly ports: readonly number[]
  /** The occupant's bound endpoint while the production discovery bind ran against it. */
  readonly occupant: Readonly<AddressInfo>
  /** Close the occupant and await its UDP close event; safe to call more than once. */
  close(): Promise<void>
}

type DiscoveryGateway = Pick<MobileAccessGateway, 'start' | 'discoveryStatus' | 'close'>

async function closeUdp(socket: UdpSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('UDP discovery occupant did not close')), 5000)
    socket.once('close', () => { clearTimeout(timer); resolve() })
    try { socket.close() } catch (error) {
      clearTimeout(timer)
      // A socket whose bind failed never ran, so there is no close event to await.
      if (error instanceof Error && 'code' in error && error.code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') resolve()
      else reject(error)
    }
  })
}

/**
 * Hold the discovery port with an owned UDP socket before the gateway's discovery bind runs.
 *
 * `start()` awaits `startDiscovery(address.port)` once the TCP listener is bound, so the port
 * that method receives is the number the listening TCP server actually reports. TCP does not
 * reserve the same UDP number, so an owned occupant (reuseAddr off) binds that port first and
 * the real discovery start then runs against it. The override is instance-local and removed in
 * `finally`; an unexpected port, a second start or an occupant that cannot bind fails the
 * fixture rather than passing on an unowned collision.
 */
export async function startWithOccupiedDiscoveryPort(gateway: DiscoveryGateway): Promise<OccupiedDiscovery> {
  const original: unknown = Reflect.get(Object.getPrototypeOf(gateway) as object, 'startDiscovery')
  if (typeof original !== 'function' || Object.hasOwn(gateway, 'startDiscovery')) throw new Error('Gateway discovery start owner changed')
  const ports: number[] = []
  let occupant: UdpSocket | undefined
  const wrapped = async (port: number): Promise<void> => {
    const listening: unknown = Reflect.get(gateway, 'server')
    const assigned = listening instanceof NetServer ? listening.address() : null
    if (ports.length !== 0 || assigned === null || typeof assigned === 'string' || assigned.port !== port) {
      throw new Error('Discovery start must receive the listening TCP port exactly once')
    }
    ports.push(port)
    const held = createSocket({ type: 'udp4', reuseAddr: false })
    occupant = held
    held.bind(port, '127.0.0.1')
    await once(held, 'listening').catch((cause: Error) => {
      throw new Error(`UDP occupant could not hold 127.0.0.1:${String(port)}`, { cause })
    })
    await Reflect.apply(original, gateway, [port])
  }
  Object.defineProperty(gateway, 'startDiscovery', { configurable: true, writable: true, value: wrapped })
  try {
    await gateway.start()
    if (occupant === undefined || ports.length !== 1) {
      throw new Error(`Discovery occupant observed no discovery start; gateway reported ${JSON.stringify(gateway.discoveryStatus())}`)
    }
    const held = occupant
    let closed: Promise<void> | undefined
    return {
      ports: Object.freeze([...ports]),
      occupant: Object.freeze({ ...(held.address() as AddressInfo) }),
      close: () => {
        if (closed === undefined) closed = closeUdp(held)
        return closed
      },
    }
  } catch (error) {
    const errors: unknown[] = [error]
    try { await gateway.close() } catch (closeError) { errors.push(closeError) }
    if (occupant !== undefined) {
      try { await closeUdp(occupant) } catch (closeError) { errors.push(closeError) }
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'Discovery occupant startup or cleanup failed')
  } finally {
    // Remove the instance-local override; a foreign override would be a fixture fault.
    const own = Object.getOwnPropertyDescriptor(gateway, 'startDiscovery')
    if (own !== undefined && own.value !== wrapped) throw new Error('Gateway discovery start owner changed during start')
    Reflect.deleteProperty(gateway, 'startDiscovery')
  }
}
