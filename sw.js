// Service worker: deixa o app instalável, não guarda nada em cache (o painel sempre abre com a versão mais recente)
// e mostra os avisos push (ex.: "IA parou").
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) {}
  e.waitUntil(self.registration.showNotification(d.titulo || "Orbe Tracking", {
    body: d.texto || "",
    icon: "/icon-192.png",
    badge: "/favicon-48.png",
    tag: d.tag || "orbe",
    renotify: true,
    data: { url: d.url || "/" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((abas) => {
    for (const a of abas) if ("focus" in a) return a.focus().then((w) => (w && "navigate" in w ? w.navigate(url) : w)).catch(() => a);
    return self.clients.openWindow(url);
  }));
});
