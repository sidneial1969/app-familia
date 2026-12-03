// Service worker: deixa o App Família instalável e abrindo mesmo sem internet.
// Estratégia: rede primeiro (sempre a versão mais nova); sem conexão, usa a cópia guardada.
// Os dados (Firebase) não passam por aqui: o próprio Firebase guarda uma cópia no aparelho.
const CACHE = "familia-202612031455";
const BASE = ["./", "index.html", "manifest.webmanifest", "icones/icone-192.png", "icones/icone-512.png", "icones/apple-touch-icon.png", "icones/icone.svg", "icones/favicon-32.png", "tutorial.html"];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(BASE).catch(() => {});
    self.skipWaiting();
  })());
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const guardar = url.origin === location.origin
    || (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/"))
    || url.hostname === "cdn.jsdelivr.net";
  if (!guardar) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    try {
      // Arquivos do próprio app: sempre confere no servidor (ignora o cache de 10 min do GitHub)
      const resp = await fetch(url.origin === location.origin ? new Request(req, { cache: "no-cache" }) : req);
      if (resp && resp.ok && (resp.type === "basic" || resp.type === "cors")) c.put(req, resp.clone());
      return resp;
    } catch (err) {
      const salvo = (await c.match(req)) || (await c.match(req, { ignoreSearch: true }));
      if (salvo) return salvo;
      if (req.mode === "navigate") return (await c.match("index.html")) || (await c.match("./"));
      throw err;
    }
  })());
});
