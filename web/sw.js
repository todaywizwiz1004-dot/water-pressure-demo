self.addEventListener("push", (event) => {
  if (!event.data) return;
  const data = event.data.json();
  event.waitUntil(self.registration.showNotification(data.title, {
    body: data.body, icon: "/icon-192.png", tag: data.tag, data: {sensor: data.sensor}
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL("/", self.location.origin);
  url.searchParams.set("sensor", event.notification.data?.sensor || "");
  event.waitUntil(self.clients.openWindow(url.href));
});
