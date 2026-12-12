self.addEventListener('push', event => {
  let info
  try { info = event.data.json() } catch { return }
  const url = new URL(info.url, self.location.origin)
  if (url.origin !== self.location.origin || url.pathname !== '/') return
  event.waitUntil(self.registration.showNotification(info.title, {
    body: '작업실에서 확인하기', icon: '/icon-192.png', tag: info.tag, data: { url: url.href },
  }))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(event.notification.data.url, self.location.origin)
  if (url.origin !== self.location.origin) return
  event.waitUntil((async () => {
    for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      if (new URL(client.url).origin === url.origin) {
        await client.navigate(url.href)
        return client.focus()
      }
    }
    return self.clients.openWindow(url.href)
  })())
})
