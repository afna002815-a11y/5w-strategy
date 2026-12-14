// 5주선 전략 — 웹 푸시 서비스 워커
// 서버(GitHub Actions → pywebpush)가 보낸 알림을 화면 밖(백그라운드)에서도 띄웁니다.
// 실패한 알림은 조용히 무시하지 않고 콘솔에 남깁니다.

const DEFAULT_ICON = "/icon-192.png";
const FALLBACK_URL = "/";

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function readPayload(event) {
  if (!event.data) return {};
  try {
    const obj = event.data.json();
    return obj && typeof obj === "object" ? obj : { body: String(obj) };
  } catch (e) {
    return { body: event.data.text() };
  }
}

self.addEventListener("push", (event) => {
  const data = readPayload(event);
  const title = data.title || "5주선 전략 알림";
  const lines = Array.isArray(data.items) && data.items.length
    ? data.items.map((it) => (typeof it === "string" ? it : `${it.label ? it.label + " " : ""}${it.text || ""}`))
    : [];
  const body = data.body || lines.join(" · ") || "새 알림이 도착했어요.";

  const options = {
    body,
    icon: data.icon || DEFAULT_ICON,
    badge: data.badge || DEFAULT_ICON,
    tag: data.tag || "ma5-alert",
    renotify: !!data.tag,
    data: { url: data.url || FALLBACK_URL },
    requireInteraction: false,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || FALLBACK_URL;

  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of all) {
        try {
          const u = new URL(client.url);
          const t = new URL(target, self.location.origin);
          if (u.origin === t.origin) {
            await client.focus();
            if (typeof client.navigate === "function") await client.navigate(t.href);
            return;
          }
        } catch (e) {
          // 다음 창을 확인합니다.
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(target);
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "PING") {
    if (event.source && event.source.postMessage) event.source.postMessage({ type: "PONG" });
  }
});
