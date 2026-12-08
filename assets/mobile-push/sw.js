'use strict'

// This script lives outside the app's scope. It handles notifications only and
// leaves the authenticated page to resolve the existing one-time tap reference.
const root = new URL('/', self.location.origin)

function tapTarget(value) {
  if (typeof value !== 'string' || value.length > root.href.length + 269) return root.href
  try {
    const url = new URL(value)
    if (url.href === value && url.protocol === 'https:' && url.origin === root.origin
      && (value === root.href || /^\?mobile-push=[A-Za-z0-9_-]{1,256}$/u.test(url.search)
        && value === `${root.href}${url.search}`)) return url.href
  } catch { /* A malformed URL only ever falls back to the app root. */ }
  return root.href
}

function notification(data) {
  try {
    const text = data?.text()
    if (typeof text === 'string' && text.length <= 3072 && new TextEncoder().encode(text).byteLength <= 3072) {
      const document = JSON.parse(text)
      const item = document?.notification
      if (document?.web_push === 8030 && item
        && typeof item.title === 'string' && item.title.trim() && item.title.length <= 80
        && typeof item.body === 'string' && item.body.trim() && item.body.length <= 200
        && ['en', 'zh-CN', 'it', 'ja', 'ko', 'es', 'fr', 'de'].includes(item.lang)
        && typeof item.tag === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(item.tag) && item.tag === item.tag.trim()) {
        const { title, body, lang, tag } = item
        return { title, options: { body, lang, tag, data: { navigate: tapTarget(item.navigate) } } }
      }
    }
  } catch { /* The browser still requires a visible notification for an invalid message. */ }
  return { title: 'DSH Mobile', options: { body: 'You have a new notification.', lang: 'en', data: { navigate: root.href } } }
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const { title, options } = notification(event.data)
    await self.registration.showNotification(title, options)
  })())
})

self.addEventListener('notificationclick', event => {
  event.waitUntil((async () => {
    event.notification.close()
    if (root.protocol === 'https:') await self.clients.openWindow(tapTarget(event.notification.data?.navigate))
  })())
})
