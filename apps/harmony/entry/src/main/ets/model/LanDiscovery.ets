import { socket } from '@kit.NetworkKit'
import { util } from '@kit.ArkTS'
import {
  DISCOVERY_DEFAULT_PORT,
  DISCOVERY_QUERY,
  DiscoveredGateway,
  GatewayOrigin,
  parseDiscoveryAnnouncement,
} from '../security/GatewayPolicy'
import { ClientLog } from './ClientLog'
import { GatewayClient } from './GatewayClient'

const DISCOVERY_TIMEOUT_MS: number = 2500
const MAX_DISCOVERY_DATAGRAM_BYTES: number = 2048
const MAX_DISCOVERED_GATEWAYS: number = 32
const BROADCAST_ADDRESSES: string[] = [
  '255.255.255.255',
  '192.168.43.255',
  '192.168.223.255',
  '172.20.10.255',
]

/**
 * Best-effort local-network discovery using UDP broadcast under INTERNET permission.
 * Gracefully returns an empty list if broadcast is blocked by the network or OS.
 */
export class LanDiscovery {
  private activeSocket: socket.UDPSocket | null = null
  private activeTimer: number = -1
  private resolveActive: ((results: DiscoveredGateway[]) => void) | null = null
  private collected: Map<string, DiscoveredGateway> = new Map<string, DiscoveredGateway>()
  private scanId: number = 0

  scan(timeoutMs: number = DISCOVERY_TIMEOUT_MS): Promise<DiscoveredGateway[]> {
    this.cancel()
    const currentScan: number = ++this.scanId
    this.collected.clear()
    return new Promise<DiscoveredGateway[]>((resolve: (results: DiscoveredGateway[]) => void) => {
      this.resolveActive = resolve
      this.runScan(currentScan, timeoutMs)
    })
  }

  cancel(): void {
    this.scanId += 1
    if (this.activeTimer >= 0) {
      clearTimeout(this.activeTimer)
      this.activeTimer = -1
    }
    const udp: socket.UDPSocket | null = this.activeSocket
    this.activeSocket = null
    if (udp !== null) {
      try {
        udp.off('message')
      } catch (_) {
        // Ignore listener detach errors during teardown.
      }
      try {
        udp.close()
      } catch (_) {
        // Ignore socket close errors during teardown.
      }
    }
    const resolver: ((results: DiscoveredGateway[]) => void) | null = this.resolveActive
    this.resolveActive = null
    if (resolver !== null) {
      resolver(this.snapshot())
    }
  }

  async probeOrigin(origin: GatewayOrigin, client: GatewayClient, generation: number): Promise<DiscoveredGateway | null> {
    try {
      return await client.probeDiscovery(origin, generation)
    } catch (_) {
      return null
    }
  }

  private snapshot(): DiscoveredGateway[] {
    const out: DiscoveredGateway[] = []
    this.collected.forEach((gateway: DiscoveredGateway) => {
      out.push(gateway)
    })
    return out
  }

  private finish(scanId: number): void {
    if (scanId !== this.scanId) return
    if (this.activeTimer >= 0) {
      clearTimeout(this.activeTimer)
      this.activeTimer = -1
    }
    const udp: socket.UDPSocket | null = this.activeSocket
    this.activeSocket = null
    if (udp !== null) {
      try {
        udp.off('message')
      } catch (_) {
        // Ignore detach errors.
      }
      try {
        udp.close()
      } catch (_) {
        // Ignore close errors.
      }
    }
    const resolver: ((results: DiscoveredGateway[]) => void) | null = this.resolveActive
    this.resolveActive = null
    if (resolver !== null) {
      resolver(this.snapshot())
    }
  }

  private async runScan(scanId: number, timeoutMs: number): Promise<void> {
    let udp: socket.UDPSocket | null = null
    try {
      udp = socket.constructUDPSocketInstance()
      this.activeSocket = udp
      const decoder: util.TextDecoder = util.TextDecoder.create('utf-8')
      udp.on('message', (info: socket.SocketMessageInfo) => {
        if (scanId !== this.scanId) return
        try {
          if (info.message.byteLength === 0 || info.message.byteLength > MAX_DISCOVERY_DATAGRAM_BYTES) return
          const text: string = decoder.decodeToString(new Uint8Array(info.message))
          const remoteAddress: string = info.remoteInfo.address
          const parsed: DiscoveredGateway | null = parseDiscoveryAnnouncement(text, remoteAddress)
          if (parsed !== null && !this.collected.has(parsed.instanceId) && this.collected.size < MAX_DISCOVERED_GATEWAYS) {
            this.collected.set(parsed.instanceId, parsed)
          }
        } catch (_) {
          // Malformed LAN datagrams are ignored.
        }
      })

      const localAddr: socket.NetAddress = { address: '0.0.0.0', port: 0, family: 1 }
      await udp.bind(localAddr)
      if (scanId !== this.scanId) {
        this.cleanupSocket(udp)
        return
      }
      try {
        await udp.setExtraOptions({ broadcast: true })
      } catch (_) {
        ClientLog.warn('discovery', 'UDP broadcast option unavailable')
      }
      if (scanId !== this.scanId) {
        this.cleanupSocket(udp)
        return
      }

      const effectiveTimeout: number = timeoutMs > 200 ? timeoutMs : DISCOVERY_TIMEOUT_MS
      this.activeTimer = setTimeout(() => {
        this.finish(scanId)
      }, effectiveTimeout)

      let sentAny: boolean = false
      for (const broadcastAddress of BROADCAST_ADDRESSES) {
        if (scanId !== this.scanId) break
        try {
          const target: socket.NetAddress = {
            address: broadcastAddress,
            port: DISCOVERY_DEFAULT_PORT,
            family: 1,
          }
          await udp.send({ data: DISCOVERY_QUERY, address: target })
          sentAny = true
        } catch (_) {
          // Some subnet broadcast addresses are not routable on the current link.
        }
      }
      if (!sentAny) {
        ClientLog.warn('discovery', 'No UDP broadcast address accepted discovery query')
        this.finish(scanId)
      }
    } catch (_) {
      ClientLog.warn('discovery', 'UDP discovery unavailable on this network')
      if (udp !== null && this.activeSocket === null) {
        this.cleanupSocket(udp)
      }
      this.finish(scanId)
    }
  }

  private cleanupSocket(udp: socket.UDPSocket): void {
    try {
      udp.off('message')
    } catch (_) {
      // Ignore detach errors.
    }
    try {
      udp.close()
    } catch (_) {
      // Ignore close errors.
    }
  }
}
