// Reference Service Worker for @svitlosk/client (docs/05-api-contract.md §5.3).
const KNOWN_KINDS = new Set([
  'off_warning',
  'on_warning',
  'tomorrow_ready',
  'tomorrow_changed',
  'inactivity_warning',
  'test',
]);

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    console.warn('[sw] Invalid push payload JSON');
    return;
  }

  if (!payload || payload.v !== 1 || !KNOWN_KINDS.has(payload.kind)) {
    console.warn('[sw] Unsupported push payload version or kind');
    return;
  }

  const title = typeof payload.title === 'string' ? payload.title : 'SvitloSk';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag = typeof payload.tag === 'string' ? payload.tag : undefined;
  const rawUrl = typeof payload.url === 'string' ? payload.url : '/';

  let safeUrl = '/';
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin === self.location.origin) {
      safeUrl = parsed.pathname + parsed.search + parsed.hash;
    }
  } catch {
    safeUrl = '/';
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      data: {
        url: safeUrl,
        id: payload.id ?? null,
        kind: payload.kind,
      },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  let targetUrl = self.location.origin + '/';
  if (typeof data.url === 'string') {
    try {
      const parsed = new URL(data.url, self.location.origin);
      if (parsed.origin === self.location.origin) {
        targetUrl = parsed.toString();
      }
    } catch {
      targetUrl = self.location.origin + '/';
    }
  }

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          await client.focus();
          if ('navigate' in client) {
            await client.navigate(targetUrl).catch(() => undefined);
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
