// LaundryHub service worker: deixa o app instalável, abre rápido e funciona offline
// (mostrando o último estado conhecido). Os dados ao vivo continuam vindo do Firestore.
const CACHE = "laundryhub-v11";
const SHELL = [
    "./",
    "./index.html",
    "./style.css",
    "./script.js",
    "./theme.js",
    "./manifest.webmanifest",
    "./icon-192.png",
    "./icon-512.png",
    "./apple-touch-icon.png"
];

self.addEventListener("install", (event) => {
    event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET") return;
    const url = new URL(req.url);

    // Arquivos do próprio app: rede primeiro (pega atualizações), cache se estiver offline
    if (url.origin === self.location.origin) {
        event.respondWith(
            fetch(req)
                .then((res) => {
                    if (res.ok) {
                        const copy = res.clone();
                        caches.open(CACHE).then((cache) => cache.put(req, copy));
                    }
                    return res;
                })
                .catch(() => caches.match(req, { ignoreSearch: true })
                    .then((hit) => hit || caches.match("./index.html")))
        );
        return;
    }

    // SDKs do Firebase e fontes (arquivos versionados): cache primeiro
    if (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/")
        || url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
        event.respondWith(
            caches.match(req).then((hit) => hit || fetch(req).then((res) => {
                if (res.ok || res.type === "opaque") {
                    const copy = res.clone();
                    caches.open(CACHE).then((cache) => cache.put(req, copy));
                }
                return res;
            }))
        );
    }
    // Todo o resto (Firestore, Auth, App Check) passa direto pela rede
});

// Notificação enviada pelo servidor (funciona com o app fechado)
self.addEventListener("push", (event) => {
    let d = {};
    try { d = event.data ? event.data.json() : {}; } catch { d = { body: event.data && event.data.text() }; }
    const title = d.title || "LaundryHub";
    event.waitUntil(self.registration.showNotification(title, {
        body: d.body || "",
        icon: "icon-192.png",
        badge: "icon-192.png",
        tag: d.tag || title, // mesmo tag do aviso do app aberto: não aparece repetido
        renotify: true,
        vibrate: [220, 100, 220],
        data: { url: d.url || "./" }
    }));
});

// Tocar numa notificação abre (ou foca) o app, já na máquina certa
self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const url = new URL((event.notification.data && event.notification.data.url) || "./", self.location.origin).href;
    event.waitUntil(
        self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
            for (const client of clients) {
                if ("focus" in client) {
                    if ("navigate" in client && client.url !== url) client.navigate(url).catch(() => {});
                    return client.focus();
                }
            }
            return self.clients.openWindow(url);
        })
    );
});
