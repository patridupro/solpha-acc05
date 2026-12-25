const CACHE = "solpha-v45";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./signals.js",
  "./app.js",
  "./journal.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/maskable-192.png",
  "./icons/maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon-32.png",
  "./privacy.html",
  "./terms.html",
  "./fonts/roboto-latin-400.woff2",
  "./fonts/roboto-latin-500.woff2",
  "./fonts/roboto-latin-700.woff2",
  "./fonts/roboto-latin-ext-400.woff2",
  "./fonts/roboto-latin-ext-500.woff2",
  "./fonts/roboto-latin-ext-700.woff2",
  "./fonts/roboto-vietnamese-400.woff2",
  "./fonts/roboto-vietnamese-500.woff2",
  "./fonts/roboto-vietnamese-700.woff2"
];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});
// Network-first cho code/HTML để mỗi lần deploy Netlify app tự cập nhật; offline thì dùng cache.
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match("./index.html")))
  );
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const win = list.find((c) => "focus" in c);
      return win ? win.focus() : self.clients.openWindow("./");
    })
  );
});
