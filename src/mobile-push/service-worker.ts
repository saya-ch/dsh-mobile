import type { BrowserPushManager, MobilePushWorkerAdapter } from './client.js'
import { MOBILE_PUSH_WORKER_SCOPE, MOBILE_PUSH_WORKER_SCRIPT } from './contracts.js'

const PREPARE_MS = 10_000

function workerError(code: 'push_worker_conflict' | 'push_worker_timeout'): Error {
  return Object.assign(new Error(code), { code })
}

function workersOf(registration: ServiceWorkerRegistration): ServiceWorker[] {
  return [registration.active, registration.waiting, registration.installing].filter(worker => worker !== null)
}

function waitForActive(
  registration: ServiceWorkerRegistration, getActive: () => BrowserPushManager | undefined, signal: AbortSignal,
): Promise<BrowserPushManager> {
  return new Promise((resolve, reject) => {
    const observed = new Set<ServiceWorker>()
    function cleanup() {
      registration.removeEventListener('updatefound', check)
      signal.removeEventListener('abort', abort)
      for (const worker of observed) worker.removeEventListener('statechange', check)
    }
    function abort() { cleanup(); reject(signal.reason) }
    function check() {
      try {
        const manager = getActive()
        if (manager) { cleanup(); resolve(manager); return }
        for (const worker of workersOf(registration)) {
          if (observed.has(worker)) continue
          observed.add(worker)
          worker.addEventListener('statechange', check)
        }
      } catch (error) { cleanup(); reject(error) }
    }
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    registration.addEventListener('updatefound', check)
    check()
  })
}

/** Use the registration at the private scope, not the one controlling the app document. */
export function createMobilePushWorkerAdapter(container: ServiceWorkerContainer, origin: string): MobilePushWorkerAdapter {
  const scope = new URL(MOBILE_PUSH_WORKER_SCOPE, origin).href
  const script = new URL(MOBILE_PUSH_WORKER_SCRIPT, origin).href
  let registering: Promise<ServiceWorkerRegistration> | undefined
  const requireOwned = (registration: ServiceWorkerRegistration): void => {
    const present = workersOf(registration)
    if (registration.scope !== scope || present.length === 0 || present.some(worker => worker.scriptURL !== script)) {
      throw workerError('push_worker_conflict')
    }
  }
  const getActive = (registration: ServiceWorkerRegistration): BrowserPushManager | undefined => {
    requireOwned(registration)
    return registration.active?.state === 'activated' ? registration.pushManager : undefined
  }
  const findExact = async (): Promise<ServiceWorkerRegistration | undefined> => {
    const registration = await container.getRegistration(scope)
    // A broader, unrelated registration can be returned for this URL; leave it alone.
    return registration?.scope === scope ? registration : undefined
  }
  return {
    async lookup() {
      const registration = await findExact()
      return registration && getActive(registration)
    },
    async prepare(signal) {
      signal.throwIfAborted()
      const lifetime = new AbortController()
      const abort = () => lifetime.abort(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      const timeout = setTimeout(() => lifetime.abort(workerError('push_worker_timeout')), PREPARE_MS)
      let onInterrupt: () => void
      const interrupted = new Promise<never>((_resolve, reject) => {
        onInterrupt = () => reject(lifetime.signal.reason)
        lifetime.signal.addEventListener('abort', onInterrupt, { once: true })
      })
      const work = async () => {
        let registration = await findExact()
        lifetime.signal.throwIfAborted()
        if (!registration) {
          // An admitted register() cannot be cancelled; do not replace it with a
          // concurrent retry when a settings owner is disposed or times out.
          registering ??= container.register(script, { scope }).finally(() => { registering = undefined })
          registration = await registering
          lifetime.signal.throwIfAborted()
        }
        const owned = registration
        return waitForActive(owned, () => getActive(owned), lifetime.signal)
      }
      try { return await Promise.race([work(), interrupted]) }
      finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        lifetime.signal.removeEventListener('abort', onInterrupt!)
      }
    },
  }
}
