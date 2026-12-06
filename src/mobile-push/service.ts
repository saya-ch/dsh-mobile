import { Service, type Context } from '@deepseek-ai/cordis'
import type { PushCustomNotification, PushCustomNotificationResult } from './contracts.js'

export type SendCustomPush = (input: PushCustomNotification) => Promise<PushCustomNotificationResult>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Trusted Host-plugin API for explicit, consent-checked web-push notifications. */
    mobilePush: MobilePushService
  }
}

/**
 * Small Cordis service exposed to trusted Host plugins. The provider owns the
 * runtime lifetime and all recipient, category, session, and expiry checks.
 *
 * The sink is replaceable because a Cordis `_reload` re-runs the plugin body on the *same* fiber without
 * disposing the services that body provided. A body that registered a new service on every run would throw
 * `service "mobilePush" has been registered`, which is why an in-place plugin update used to need a DSH
 * restart. Instead the first run registers, and each later run points the existing service at the sink it
 * just built — so the service calls the gateway the current run owns, not one a previous run dropped.
 */
export class MobilePushService extends Service {
  private sink: SendCustomPush | undefined

  constructor(ctx: Context) {
    super(ctx, 'mobilePush')
  }

  /**
   * Point the service at the sink owned by the current plugin run.
   *
   * Called on every activation, including the re-run after a reload. The last caller wins, which is the run
   * that owns the gateway currently in use.
   */
  useSink(send: SendCustomPush): void {
    this.sink = send
  }

  /**
   * Queue a notification for enabled web-push recipients.
   * @param input - Session, text, optional category and optional expiry.
   * @returns The number of newly queued recipient deliveries and the applied expiry.
   */
  async notify(input: PushCustomNotification): Promise<PushCustomNotificationResult> {
    // Resolved per call rather than captured at construction, so a reload's replacement takes effect.
    const send = this.sink
    if (send === undefined) throw new Error('push_unavailable')
    return await send(input)
  }
}
