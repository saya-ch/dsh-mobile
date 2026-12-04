import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { buildDeclarativePayload } from '../src/mobile-push/payload.js'

const origin = 'https://mobile.example.test'

it('push displays one notification and rejects an unsafe tap target', async () => {
  const file = new URL('../assets/mobile-push/sw.js', import.meta.url)
  const source = await readFile(file, 'utf8').catch(() => '')
  expect(source).not.toBe('')
  const listeners = new Map<string, (event: object) => void>()
  const notifications: Array<{ title: string; options: NotificationOptions }> = []
  const opened: string[] = []
  let complete: () => void
  let closed = 0
  runInNewContext(source, {
    URL, TextEncoder,
    self: {
      location: { origin },
      registration: { showNotification: (title: string, options: NotificationOptions) => {
        notifications.push({ title, options })
        return new Promise<void>(resolve => { complete = resolve })
      } },
      clients: { openWindow: (url: string) => {
        opened.push(url)
        return new Promise<void>(resolve => { complete = resolve })
      } },
      addEventListener: (name: string, listener: (event: object) => void) => {
        expect(listeners.has(name), name).toBe(false)
        listeners.set(name, listener)
      },
    },
  })
  expect([...listeners.keys()].sort()).toEqual(['notificationclick', 'push'])

  async function dispatch(name: string, event: object) {
    const chores: Promise<unknown>[] = []
    listeners.get(name)!({ ...event, waitUntil: (promise: Promise<unknown>) => chores.push(promise) })
    expect(chores).toHaveLength(1)
    let settled = false
    const lifetime = chores[0]!.then(() => { settled = true })
    await Promise.resolve()
    expect(settled, `${name} settled before its browser action`).toBe(false)
    complete()
    await lifetime
  }

  const target = `${origin}/?mobile-push=opaque_123-a`
  const payload = (navigate: string) => buildDeclarativePayload('response', 'ja', '/?mobile-push=opaque_123-a', 'turn-a').replace('/?mobile-push=opaque_123-a', navigate)
  const testPayload = buildDeclarativePayload('test', 'en', '/', 'test-1').replace('"navigate":"/"', `"navigate":"${origin}/"`)
  const cases = [
    { document: payload(target), title: '返答が準備できました', url: target },
    { document: testPayload, title: 'Test notification', url: `${origin}/` },
    { document: '{ not valid JSON', title: 'DSH Mobile', url: `${origin}/` },
    { document: payload(target).replace('8030', '9999'), title: 'DSH Mobile', url: `${origin}/` },
    { document: ' '.repeat(3072) + payload(target), title: 'DSH Mobile', url: `${origin}/` },
    { document: payload('https://other.example.test/'), title: '返答が準備できました', url: `${origin}/` },
    { document: payload(`${origin}/settings`), title: '返答が準備できました', url: `${origin}/` },
    { document: payload(`${origin}/?mobile-push=opaque&other=1`), title: '返答が準備できました', url: `${origin}/` },
    { document: payload(`${origin}/?mobile-push=opaque#details`), title: '返答が準備できました', url: `${origin}/` },
  ]
  for (const [index, fixture] of cases.entries()) {
    await dispatch('push', { data: { text: () => fixture.document } })
    expect(notifications).toHaveLength(index + 1)
    expect(notifications[index]?.title).toBe(fixture.title)
    await dispatch('notificationclick', { notification: { close: () => { closed += 1 }, data: notifications[index]?.options.data } })
    expect(closed).toBe(index + 1)
    expect(opened.at(-1)).toBe(fixture.url)
  }
  expect(notifications[0]?.options).toMatchObject({ body: '表示できる返答があります。', lang: 'ja', tag: 'turn-a' })
  // Tap validates independently, not only at notification construction.
  await dispatch('notificationclick', { notification: { close: () => { closed += 1 }, data: { navigate: `${origin}/not-a-tap` } } })
  expect(opened.at(-1)).toBe(`${origin}/`)
  expect(closed).toBe(cases.length + 1)
})
