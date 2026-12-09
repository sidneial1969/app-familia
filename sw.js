// Service worker: deixa o App Família instalável e abrindo mesmo sem internet.
// Estratégia: rede primeiro (sempre a versão mais nova); sem conexão, usa a cópia guardada.
// Os dados (Firebase) não passam por aqui: o próprio Firebase guarda uma cópia no aparelho.
const CACHE = "familia-1.21.1";
const BASE = ["./", "index.html", "manifest.webmanifest", "icones/icone-192.png", "icones/icone-512.png", "icones/apple-touch-icon.png", "icones/icone.svg", "icones/favicon-32.png", "tutorial.html", "tutorial-en.html", "i18n.js"];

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

// ---------- Avisos com o app fechado (Firebase Cloud Messaging) ----------
// O servidor de avisos manda só dados; aqui a notificação é montada e mostrada.
self.addEventListener("push", (e) => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch { p = { data: { title: "App Família", body: e.data ? e.data.text() : "" } }; }
  const d = p.data || p.notification || p;
  const actions = d.act ? [{ action: "d", title: d.a1 || "✅" }, { action: d.a2k || "t", title: d.a2 || "⏰" }] : [];
  e.waitUntil(self.registration.showNotification(d.title || "App Família", {
    body: d.body || "", tag: d.tag || undefined, renotify: true, icon: "icones/icone-192.png", badge: "icones/favicon-32.png",
    data: { url: d.url || "./", act: d.act || "" }, actions, requireInteraction: !!d.act,
  }));
});
self.addEventListener("notificationclick", (e) => {
  const n = e.notification, data = n.data || {};
  n.close();
  if (e.action && data.act) {
    // Botões ✅ Cumprido / ⏰ Adiar direto na notificação (Android e computador)
    e.waitUntil(fetch(data.act + "&a=" + encodeURIComponent(e.action)).then((r) => r.json()).then((j) =>
      self.registration.showNotification(j.ok ? j.msg : "App Família", { body: j.ok ? "" : (j.msg || "Não deu certo. Abra o app."), tag: "acao", icon: "icones/icone-192.png" })
    ).catch(() => {}));
    return;
  }
  e.waitUntil((async () => {
    const url = new URL(data.url || "./", self.location.href).href;
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) if (c.url.startsWith(new URL("./", self.location.href).href)) { await c.focus(); try { await c.navigate(url); } catch {} return; }
    await self.clients.openWindow(url);
  })());
});
