import { webview } from '@kit.ArkWeb'
import { expiredSessionCookies, GatewayOrigin, NativeSession, sessionCookies } from '../security/GatewayPolicy'

/** Cookie host scope ignores ports: complete each host's alias batch serially. */
export class SessionCookies {
  private static hosts: Map<string, Promise<void>> = new Map<string, Promise<void>>()

  static install(origin: GatewayOrigin, session: NativeSession): Promise<void> {
    return SessionCookies.enqueue(origin, () => {
      for (const cookie of expiredSessionCookies()) {
        webview.WebCookieManager.configCookieSync(origin.serialized + '/', cookie, false, true)
      }
      for (const cookie of sessionCookies(session)) {
        webview.WebCookieManager.configCookieSync(origin.serialized + '/', cookie, false, true)
      }
      return webview.WebCookieManager.saveCookieAsync()
    })
  }

  static expire(origin: GatewayOrigin): Promise<void> {
    return SessionCookies.enqueue(origin, () => {
      for (const cookie of expiredSessionCookies()) {
        webview.WebCookieManager.configCookieSync(origin.serialized + '/', cookie, false, true)
      }
      return webview.WebCookieManager.saveCookieAsync()
    })
  }

  private static enqueue(origin: GatewayOrigin, operation: () => Promise<void>): Promise<void> {
    const previous: Promise<void> = SessionCookies.hosts.get(origin.host) ?? Promise.resolve()
    const next: Promise<void> = previous.then(operation, operation)
    SessionCookies.hosts.set(origin.host, next.catch(() => {}))
    return next
  }
}
