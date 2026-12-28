// Minimal service worker — gör sidan installerbar som app på Android.
// Cachar medvetet INGENTING: varje anrop går direkt till nätet, så appen visar aldrig
// en gammal version av sidan eller gammal Nightscout-data.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => event.respondWith(fetch(event.request)));
