// App Família — Avisos (Cloudflare Worker "app-familia-avisos")
// Envia os lembretes da agenda pelo Telegram e como notificação no celular (Firebase Cloud Messaging),
// mesmo com o app fechado. Roda sozinho a cada minuto (Cron Trigger "* * * * *").
//
// Configuração no Cloudflare (Settings → Variables and Secrets / Bindings):
//   SA_JSON   (secret)  conteúdo do arquivo JSON da conta de serviço do Firebase (colado pelo dono do projeto)
//   TG_TOKEN  (secret)  token do robô do Telegram (dado pelo @BotFather)
//   AVISOS    (KV)      namespace KV para guardar o plano de avisos
//
// Endereços:
//   GET  /             estado
//   GET  /dirty        o app avisa que algo mudou na agenda (recalcula os avisos)
//   GET  /test?u=UID   envia um aviso de teste (o app marca users/UID.testAt antes)
//   GET  /act?...      botões da notificação do celular (Cumprido / Adiar)
//   POST /tg           webhook do Telegram (mensagens e botões)
//   GET  /tg/setup     registra o webhook no Telegram
const PROJECT = "app-familia-sda";
const APP_URL = "https://sidneial1969.github.io/app-familia/";
const DEF_TZ = "America/Cuiaba";
const REPEATS = ["daily", "weekly", "monthly", "yearly"];
const PLAN_TTL = 15 * 60000;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS } });

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      if (url.pathname === "/") return json({ ok: true, app: "App Família · avisos", telegram: !!env.TG_TOKEN, firebase: !!env.SA_JSON, kv: !!env.AVISOS });
      if (url.pathname === "/dirty") { ctx.waitUntil(markDirty(env)); return json({ ok: true }); }
      if (url.pathname === "/test") return json(await sendTest(env, url.searchParams.get("u") || ""));
      if (url.pathname === "/act") return await pushAction(env, url);
      if (url.pathname === "/tg" && req.method === "POST") {
        if (req.headers.get("x-telegram-bot-api-secret-token") !== await tgSecret(env)) return new Response("no", { status: 403 });
        const upd = await req.json();
        ctx.waitUntil(tgUpdate(env, upd).catch((e) => console.log("tg", e.stack || e)));
        return new Response("ok");
      }
      if (url.pathname === "/tg/setup") {
        const r = await tg(env, "setWebhook", { url: url.origin + "/tg", secret_token: await tgSecret(env), allowed_updates: ["message", "callback_query"] });
        const me = await tg(env, "getMe", {});
        await tg(env, "setMyCommands", { commands: [
          { command: "hoje", description: "Compromissos de hoje / Today's appointments" },
          { command: "amanha", description: "Compromissos de amanhã / Tomorrow" },
          { command: "proximos", description: "Próximos dias, meses / Upcoming" },
          { command: "buscar", description: "Procurar compromisso / Search" },
          { command: "lista", description: "Lista de compras / Shopping list" },
          { command: "estoque", description: "O que está acabando / Running low" },
        ] });
        return json({ webhook: r, bot: me.result?.username });
      }
      return new Response("App Família · avisos", { status: 404 });
    } catch (e) {
      console.log(e.stack || e);
      return json({ ok: false, erro: String(e.message || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch((e) => console.log("tick", e.stack || e)));
  },
};

// ====================================================================== Google (conta de serviço)
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = (s) => b64u(new TextEncoder().encode(s));
let memTok = null;
async function gToken(env) {
  if (memTok && memTok.exp > Date.now() + 60000) return memTok.t;
  const kv = await env.AVISOS.get("gtoken", "json");
  if (kv && kv.exp > Date.now() + 60000) { memTok = kv; return kv.t; }
  const sa = JSON.parse(env.SA_JSON);
  const now = Math.floor(Date.now() / 1000);
  const head = b64uStr(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64uStr(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + body));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + head + "." + body + "." + b64u(sig) });
  const j = await r.json();
  if (!j.access_token) throw new Error("token Google: " + JSON.stringify(j));
  memTok = { t: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 };
  await env.AVISOS.put("gtoken", JSON.stringify(memTok), { expirationTtl: 3300 });
  return memTok.t;
}
async function hmacKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("avisos|" + JSON.parse(env.SA_JSON).private_key_id + "|" + (env.TG_TOKEN || "")));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function sign(env, s) { return b64u(await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(s))).slice(0, 22); }
async function tgSecret(env) { return (await sign(env, "tg-webhook")).replace(/[^A-Za-z0-9]/g, "x"); }

// ====================================================================== Firestore REST
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
function fromV(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromV);
  if ("mapValue" in v) return fromF(v.mapValue.fields || {});
  return null;
}
const fromF = (f) => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, fromV(v)]));
function toV(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === "boolean") return { booleanValue: x };
  if (typeof x === "number") return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(toV) } };
  if (typeof x === "object") return { mapValue: { fields: Object.fromEntries(Object.entries(x).map(([k, v]) => [k, toV(v)])) } };
  return { stringValue: String(x) };
}
const docOf = (d) => ({ id: d.name.split("/").pop(), path: d.name.split("/documents/")[1], ...fromF(d.fields) });
async function fsReq(env, path, opt = {}) {
  const r = await fetch(path.startsWith("http") ? path : FS + path, { ...opt, headers: { authorization: "Bearer " + await gToken(env), "content-type": "application/json" } });
  if (r.status === 404) return null;
  const j = await r.json();
  if (!r.ok) throw new Error("Firestore " + r.status + ": " + JSON.stringify(j).slice(0, 300));
  return j;
}
async function getDoc(env, path) { const j = await fsReq(env, "/" + path); return j ? docOf(j) : null; }
async function runQuery(env, parent, sq) {
  const j = await fsReq(env, (parent ? "/" + parent : "") + ":runQuery", { method: "POST", body: JSON.stringify({ structuredQuery: sq }) });
  return (j || []).filter((x) => x.document).map((x) => docOf(x.document));
}
const fEq = (f, v) => ({ fieldFilter: { field: { fieldPath: f }, op: "EQUAL", value: toV(v) } });
const fOp = (f, op, v) => ({ fieldFilter: { field: { fieldPath: f }, op, value: toV(v) } });
const and = (...fs) => ({ compositeFilter: { op: "AND", filters: fs } });
// Grava campos (merge) e transformações (arrayUnion / hora do servidor) num documento
async function commit(env, writes) {
  return fsReq(env, ":commit", { method: "POST", body: JSON.stringify({ writes }) });
}
function wUpdate(path, fields, { union = {}, remove = [], now = [] } = {}) {
  const name = `projects/${PROJECT}/databases/(default)/documents/${path}`;
  const w = { update: { name, fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, toV(v)])) }, updateMask: { fieldPaths: [...Object.keys(fields), ...remove] }, currentDocument: { exists: true } };
  const tr = [...Object.entries(union).map(([k, v]) => ({ fieldPath: k, appendMissingElements: { values: v.map(toV) } })), ...now.map((k) => ({ fieldPath: k, setToServerValue: "REQUEST_TIME" }))];
  if (tr.length) w.updateTransforms = tr;
  return w;
}
function wCreate(collPath, id, fields, now = []) {
  const name = `projects/${PROJECT}/databases/(default)/documents/${collPath}/${id}`;
  const w = { update: { name, fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, toV(v)])) }, currentDocument: { exists: false } };
  if (now.length) w.updateTransforms = now.map((k) => ({ fieldPath: k, setToServerValue: "REQUEST_TIME" }));
  return w;
}
const newId = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62]).join("");

// ====================================================================== Datas e fuso horário
const pad = (n) => String(n).padStart(2, "0");
const ymdU = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parseU = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDaysU = (d, n) => new Date(d.getTime() + n * 86400000);
const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
function tzOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
function localToUtc(ymd, hm, tz) {
  const [y, m, d] = ymd.split("-").map(Number), [h, mi] = (hm || "00:00").split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - tzOffset(guess, tz);
  t = guess - tzOffset(t, tz);
  return t;
}
const localYmd = (ms, tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const localHm = (ms, tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
function nthOcc(e, n) {
  const s = parseU(e.date), iv = Math.max(1, Number(e.interval) || 1);
  if (e.repeat === "daily") return addDaysU(s, n * iv);
  if (e.repeat === "weekly") return addDaysU(s, 7 * n * iv);
  if (e.repeat === "monthly") { const t = s.getUTCMonth() + n * iv, y = s.getUTCFullYear() + Math.floor(t / 12), mo = ((t % 12) + 12) % 12; return new Date(Date.UTC(y, mo, Math.min(s.getUTCDate(), daysIn(y, mo)))); }
  const y = s.getUTCFullYear() + n * iv; return new Date(Date.UTC(y, s.getUTCMonth(), Math.min(s.getUTCDate(), daysIn(y, s.getUTCMonth()))));
}
function occurrences(e, from, to) {
  const out = [], ex = new Set(e.exDates || []);
  const maxN = e.endType === "count" ? Math.max(1, Number(e.count) || 1) : Infinity;
  const until = e.endType === "until" && e.until ? e.until : null;
  let n = 0;
  if (from > e.date) {
    const diff = (parseU(from) - parseU(e.date)) / 86400000, iv = Math.max(1, Number(e.interval) || 1);
    n = Math.max(0, Math.floor(diff / ({ daily: 1, weekly: 7, monthly: 31, yearly: 366 }[e.repeat] * iv)) - 1);
  }
  for (; n < maxN && n < 20000; n++) {
    const k = ymdU(nthOcc(e, n));
    if (k > to || (until && k > until)) break;
    if (k >= from && !ex.has(k)) out.push(k);
  }
  return out;
}
const isRec = (e) => REPEATS.includes(e?.repeat);
// De quem é o compromisso (só aparece em agenda compartilhada)
const whoOf = (e, g) => ((g?.memberIds || []).length > 1 ? String(e.forName || e.createdByName || "").trim().split(/\s+/)[0] : "");

// ====================================================================== Plano de avisos
// O plano guarda os lembretes das próximas ~26 horas, quem recebe cada um e os compromissos de hoje/amanhã
// (para o resumo da manhã). É refeito a cada 15 minutos ou quando o app avisa que algo mudou.
async function markDirty(env) {
  const plan = await env.AVISOS.get("plan", "json");
  if (plan && Date.now() - plan.builtAt < 45000) { if (!plan.dirty) { plan.dirty = true; await env.AVISOS.put("plan", JSON.stringify(plan)); } return; }
  await buildPlan(env, plan);
}
async function buildPlan(env, old) {
  const now = Date.now();
  const from = ymdU(addDaysU(new Date(now), -1)), to = ymdU(addDaysU(new Date(now), 2));
  const groups = await runQuery(env, "", { from: [{ collectionId: "groups" }], where: fEq("type", "calendar") });
  const users = {};
  const tgUsers = await runQuery(env, "", { from: [{ collectionId: "users" }], where: fOp("notify", "EQUAL", true) });
  for (const u of tgUsers) users[u.id] = { name: u.name || "", tg: u.tgChat || null, fcm: u.fcmTokens || [], lang: u.lang || "pt", tz: u.tz || DEF_TZ, daily: u.tgDaily !== false, dailyAt: /^\d{2}:\d{2}$/.test(u.tgDailyAt || "") ? u.tgDailyAt : "07:00", push: u.pushOn !== false };
  const rem = [], days = [];
  for (const g of groups) {
    const members = (g.memberIds || []).filter((u) => users[u]);
    const evs = [
      ...await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "events" }], where: and(fOp("date", "GREATER_THAN_OR_EQUAL", from), fOp("date", "LESS_THAN_OR_EQUAL", to)) }),
      ...await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "events" }], where: fOp("repeat", "IN", REPEATS) }),
    ];
    const seen = new Set();
    for (const e of evs) {
      if (seen.has(e.id)) continue; seen.add(e.id);
      const rec = isRec(e);
      if (!rec && (e.repeat && e.repeat !== "none")) continue;
      const dates = rec ? occurrences(e, from, to) : [e.date];
      const tz = e.tz || g.tz || DEF_TZ;
      for (const day of dates) {
        const done = rec ? (e.doneDates || []).includes(day) : !!e.done;
        const hm = e.allDay ? "08:00" : e.start || "09:00";
        const startAt = localToUtc(day, hm, tz);
        const base = { c: g.id, e: e.id, d: day, w: whoOf(e, g), t: e.title || "", s: e.allDay ? "" : e.start || "", en: e.allDay ? "" : e.end || "", l: e.location || "", cal: g.name || "", rec, tz, done, at0: startAt };
        if (startAt > now - 86400000 && startAt < now + 2 * 86400000) days.push({ ...base, m: g.memberIds || [] });
        if (done || !(Number(e.reminder) >= 0) || !members.length) continue;
        const at = startAt - Number(e.reminder) * 60000;
        if (at < now - 20 * 60000 || at > now + 26 * 3600000) continue;
        rem.push({ ...base, at, r: Number(e.reminder), m: members });
      }
    }
  }
  const sent = {};
  for (const [k, v] of Object.entries(old?.sent || {})) if (now - v < 3 * 86400000) sent[k] = v;
  const plan = { builtAt: now, rem: rem.sort((a, b) => a.at - b.at), days, users, sent };
  await env.AVISOS.put("plan", JSON.stringify(plan));
  return plan;
}

// ====================================================================== A cada minuto
async function tick(env) {
  let plan = await env.AVISOS.get("plan", "json");
  if (!plan || plan.dirty || Date.now() - plan.builtAt > PLAN_TTL) plan = await buildPlan(env, plan);
  const now = Date.now();
  let changed = false;
  for (const r of plan.rem) {
    const key = `${r.c}/${r.e}/${r.d}/${r.at}`;
    if (r.at > now || now - r.at > 20 * 60000 || plan.sent[key]) continue;
    plan.sent[key] = now; changed = true;
    for (const uid of r.m) {
      const u = plan.users[uid]; if (!u) continue;
      if (u.tg) await tgReminder(env, u, r).catch((e) => console.log("tg send", e));
      if (u.push && u.fcm?.length) await pushReminder(env, uid, u, r).catch((e) => console.log("push send", e));
    }
  }
  // Resumo do dia (Telegram), no horário escolhido por cada pessoa (padrão 7h), no fuso dela
  for (const [uid, u] of Object.entries(plan.users)) {
    if (!u.tg || !u.daily) continue;
    if (localHm(now, u.tz) !== (u.dailyAt || "07:00")) continue;
    const key = "daily/" + uid + "/" + localYmd(now, u.tz);
    if (plan.sent[key]) continue;
    plan.sent[key] = now; changed = true;
    await tgDaily(env, uid, u, plan).catch((e) => console.log("daily", e));
  }
  if (changed) await env.AVISOS.put("plan", JSON.stringify(plan));
}

// ====================================================================== Textos (pt / en)
const T = {
  pt: { today: "hoje", tomorrow: "amanhã", allday: "dia inteiro", at: "às", done: "✅ Cumprido", h1: "⏰ +1 hora", d1: "📅 Amanhã", open: "Abrir o app",
    doneBy: (n) => `✅ Cumprido por ${n}`, postponed: (w) => `⏰ Adiado para ${w}`, already: "Esse compromisso já tinha sido alterado.",
    linked: (n) => `✅ Pronto, ${n}! Este Telegram está ligado ao App Família.\n\nVocê vai receber aqui os lembretes da agenda, com botões para marcar como cumprido ou adiar, e um resumo do dia de manhã (o horário você escolhe no app: Família → 🔔 Avisos).\n\nComandos: /hoje /amanha /proximos /buscar /lista /estoque`,
    notLinked: "Olá! Para receber os lembretes, abra o App Família → aba Família → 🔔 Avisos → Conectar Telegram.",
    badLink: "Este link de conexão não vale mais. Gere um novo no App Família (Família → 🔔 Avisos → Conectar Telegram).",
    dailyHead: (d) => `☀️ <b>Bom dia! Resumo de ${d}</b>`, noEvents: "Nenhum compromisso hoje.", events: "📅 <b>Compromissos</b>",
    low: (n) => `📦 ${n} ${n === 1 ? "item acabando" : "itens acabando"} no estoque`, shop: (n) => `🛒 ${n} ${n === 1 ? "item" : "itens"} na lista de compras`,
    test: "🔔 <b>Aviso de teste</b>\nSe você está vendo isto, os lembretes do App Família vão chegar aqui. 👍", testPush: "Os lembretes do App Família vão chegar neste aparelho.",
    listHead: "🛒 <b>Lista de compras</b>", listEmpty: "Nada pendente na lista de compras.", lowHead: "📦 <b>Acabando no estoque</b>", lowEmpty: "Nada acabando no estoque. 👍",
    dayHead: (d) => `📅 <b>${d}</b>`, unknown: "Comandos: /hoje /amanha /proximos /buscar /lista /estoque" },
  en: { today: "today", tomorrow: "tomorrow", allday: "all day", at: "at", done: "✅ Done", h1: "⏰ +1 hour", d1: "📅 Tomorrow", open: "Open the app",
    doneBy: (n) => `✅ Done by ${n}`, postponed: (w) => `⏰ Postponed to ${w}`, already: "This appointment had already been changed.",
    linked: (n) => `✅ All set, ${n}! This Telegram is linked to the Family App.\n\nYou'll get calendar reminders here, with buttons to mark them done or postpone, and a morning daily summary (choose the time in the app: Family → 🔔 Alerts).\n\nCommands: /hoje (today) /amanha (tomorrow) /proximos (upcoming) /buscar (search) /lista (list) /estoque (pantry)`,
    notLinked: "Hi! To get reminders, open the Family App → Family tab → 🔔 Alerts → Connect Telegram.",
    badLink: "This connection link is no longer valid. Create a new one in the Family App (Family → 🔔 Alerts → Connect Telegram).",
    dailyHead: (d) => `☀️ <b>Good morning! Summary for ${d}</b>`, noEvents: "No appointments today.", events: "📅 <b>Appointments</b>",
    low: (n) => `📦 ${n} ${n === 1 ? "item" : "items"} running low in the pantry`, shop: (n) => `🛒 ${n} ${n === 1 ? "item" : "items"} on the shopping list`,
    test: "🔔 <b>Test alert</b>\nIf you can see this, Family App reminders will arrive here. 👍", testPush: "Family App reminders will arrive on this device.",
    listHead: "🛒 <b>Shopping list</b>", listEmpty: "Nothing pending on the shopping list.", lowHead: "📦 <b>Running low</b>", lowEmpty: "Nothing running low. 👍",
    dayHead: (d) => `📅 <b>${d}</b>`, unknown: "Commands: /hoje (today) /amanha (tomorrow) /proximos (upcoming) /buscar (search) /lista (list) /estoque (pantry)" },
};
const L = (u) => T[u?.lang === "en" ? "en" : "pt"];
const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function whenText(u, r) {
  const t = L(u), tz = u.tz || r.tz;
  const today = localYmd(Date.now(), tz), tom = localYmd(Date.now() + 86400000, tz);
  const loc = u.lang === "en" ? "en-US" : "pt-BR";
  const dayTxt = r.d === today ? t.today : r.d === tom ? t.tomorrow : parseU(r.d).toLocaleDateString(loc, { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
  return r.s ? `${dayTxt}, ${r.s}${r.en ? "–" + r.en : ""}` : `${dayTxt} · ${t.allday}`;
}
function reminderText(u, r) {
  return `⏰ ${r.w ? "<i>" + esc(r.w) + "</i> · " : ""}<b>${esc(r.t)}</b>\n🗓️ ${esc(whenText(u, r))} · ${esc(r.cal)}${r.l ? "\n📍 " + esc(r.l) : ""}`;
}
function buttons(u, r) {
  const t = L(u), id = `${r.c}|${r.e}|${r.d.replace(/-/g, "")}`;
  const row = [{ text: t.done, callback_data: "d|" + id }];
  if (r.s) row.push({ text: t.h1, callback_data: "h|" + id });
  row.push({ text: t.d1, callback_data: "t|" + id });
  return { inline_keyboard: [row, [{ text: u.lang === "en" ? "✏️ Edit" : "✏️ Editar", callback_data: "x|" + id }, { text: "📱 " + t.open, url: APP_URL }]] };
}

// ====================================================================== Telegram
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}
async function tgReminder(env, u, r) {
  await tg(env, "sendMessage", { chat_id: u.tg, text: reminderText(u, r), parse_mode: "HTML", reply_markup: buttons(u, r) });
}
async function userByChat(env, chatId) {
  const plan = await env.AVISOS.get("plan", "json");
  const hit = plan && Object.entries(plan.users).find(([, u]) => String(u.tg) === String(chatId));
  if (hit) return { uid: hit[0], ...hit[1] };
  const q = await runQuery(env, "", { from: [{ collectionId: "users" }], where: fEq("tgChat", Number(chatId)), limit: 1 });
  if (!q[0]) return null;
  const x = q[0];
  return { uid: x.id, name: x.name || "", tg: x.tgChat, lang: x.lang || "pt", tz: x.tz || DEF_TZ };
}
async function tgUpdate(env, upd) {
  if (upd.callback_query) return tgCallback(env, upd.callback_query);
  const msg = upd.message; if (!msg?.text) return;
  const chat = msg.chat.id, text = msg.text.trim();
  const st = text.match(/^\/start(?:\s+([A-Za-z0-9]{10,40})-([A-Za-z0-9]{6,20}))?/);
  if (st && st[1]) {
    const user = await getDoc(env, "users/" + st[1]);
    if (!user || !user.tgCode || user.tgCode !== st[2]) return tg(env, "sendMessage", { chat_id: chat, text: T[(msg.from?.language_code || "pt").startsWith("pt") ? "pt" : "en"].badLink });
    const tgName = msg.from?.username ? "@" + msg.from.username : [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ");
    await commit(env, [wUpdate("users/" + st[1], { tgChat: chat, tgName, tgCode: "", notify: true }, { now: ["tgLinkedAt"] })]);
    await buildPlan(env, await env.AVISOS.get("plan", "json"));
    return tg(env, "sendMessage", { chat_id: chat, text: L(user).linked((user.name || "").split(" ")[0] || ""), parse_mode: "HTML" });
  }
  const u = await userByChat(env, chat);
  if (!u) return tg(env, "sendMessage", { chat_id: chat, text: T[(msg.from?.language_code || "pt").startsWith("pt") ? "pt" : "en"].notLinked });
  const cmd = text.toLowerCase().split(/[\s@]/)[0];
  if (!cmd.startsWith("/")) {
    const pend = await env.AVISOS.get("edit:" + chat, "json");
    if (pend?.f === "search") { await env.AVISOS.delete("edit:" + chat); await env.AVISOS.put("q:" + chat, text.slice(0, 80), { expirationTtl: 86400 }); return tgRange(env, u, { query: text.slice(0, 80) }); }
    if (pend) return applyEdit(env, u, pend, text);
  } else await env.AVISOS.delete("edit:" + chat).catch(() => {});
  if (cmd === "/hoje" || cmd === "/today") return tgDay(env, u, 0);
  if (cmd === "/amanha" || cmd === "/amanhã" || cmd === "/tomorrow") return tgDay(env, u, 1);
  if (cmd === "/proximos" || cmd === "/próximos" || cmd === "/next") return tgRange(env, u, { days: 7 });
  if (cmd === "/buscar" || cmd === "/search" || cmd === "/procurar") {
    const q = text.replace(/^\/\S+\s*/, "").trim();
    if (!q) {
      await env.AVISOS.put("edit:" + chat, JSON.stringify({ f: "search" }), { expirationTtl: 900 });
      return tg(env, "sendMessage", { chat_id: chat, text: u.lang === "en" ? "🔎 What are you looking for? (e.g. appointment, dentist, bill)" : "🔎 O que você procura? (ex.: consulta, dentista, boleto)", reply_markup: { force_reply: true } });
    }
    await env.AVISOS.put("q:" + chat, q.slice(0, 80), { expirationTtl: 86400 });
    return tgRange(env, u, { query: q });
  }
  if (cmd === "/lista" || cmd === "/list") return tgList(env, u);
  if (cmd === "/estoque" || cmd === "/pantry") return tgLow(env, u);
  return tg(env, "sendMessage", { chat_id: chat, text: L(u).unknown });
}
// Compromissos das agendas da pessoa entre duas datas (consulta direta, sempre atualizada)
async function eventsFor(env, uid, from, to) {
  const cals = (await runQuery(env, "", { from: [{ collectionId: "groups" }], where: fOp("memberIds", "ARRAY_CONTAINS", uid) })).filter((g) => g.type === "calendar");
  const out = [];
  for (const g of cals) {
    const evs = [
      ...await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "events" }], where: and(fOp("date", "GREATER_THAN_OR_EQUAL", from), fOp("date", "LESS_THAN_OR_EQUAL", to)) }),
      ...await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "events" }], where: fOp("repeat", "IN", REPEATS) }),
    ];
    const seen = new Set();
    for (const e of evs) {
      if (seen.has(e.id)) continue; seen.add(e.id);
      const rec = isRec(e);
      if (!rec && e.repeat && e.repeat !== "none") continue;
      for (const day of rec ? occurrences(e, from, to) : [e.date]) {
        out.push({ c: g.id, e: e.id, d: day, w: whoOf(e, g), t: e.title || "", s: e.allDay ? "" : e.start || "", en: e.allDay ? "" : e.end || "", l: e.location || "", n: e.notes || "", rp: e.repeat, iv: Math.max(1, Number(e.interval) || 1),
          cal: g.name || "", rec, tz: e.tz || DEF_TZ, done: rec ? (e.doneDates || []).includes(day) : !!e.done, ro: g.roles?.[uid] === "viewer" });
      }
    }
  }
  return out.sort((a, b) => (a.d + (a.s || "00")).localeCompare(b.d + (b.s || "00")));
}
const dLong = (u, day) => parseU(day).toLocaleDateString(u.lang === "en" ? "en-US" : "pt-BR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
const dShort = (u, day) => parseU(day).toLocaleDateString(u.lang === "en" ? "en-US" : "pt-BR", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "2-digit" });
const numRows = (btns, per = 5) => { const r = []; for (let i = 0; i < btns.length; i += per) r.push(btns.slice(i, i + per)); return r; };
const evId = (x) => `${x.c}|${x.e}|${x.d.replace(/-/g, "")}`;
// Lista de compromissos de um período (ou de uma busca), com páginas e botões de período
const PERIODS = [[7, "7 dias", "7 days"], [30, "30 dias", "30 days"], [90, "3 meses", "3 months"], [180, "6 meses", "6 months"], [365, "12 meses", "12 months"]];
const PAGE = 40;
const normTxt = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
function repShort(u, x) {
  const en = u.lang === "en", d = parseU(x.d), iv = x.iv || 1;
  if (x.rp === "daily") return iv > 1 ? (en ? `every ${iv} days` : `a cada ${iv} dias`) : (en ? "every day" : "todo dia");
  if (x.rp === "weekly") { const w = d.toLocaleDateString(en ? "en-US" : "pt-BR", { timeZone: "UTC", weekday: "long" }); return iv > 1 ? (en ? `every ${iv} weeks (${w})` : `a cada ${iv} semanas (${w})`) : (en ? `every ${w}` : `toda ${w}`); }
  if (x.rp === "monthly") return iv > 1 ? (en ? `every ${iv} months, day ${d.getUTCDate()}` : `a cada ${iv} meses, dia ${d.getUTCDate()}`) : (en ? `every month, day ${d.getUTCDate()}` : `todo mês, dia ${d.getUTCDate()}`);
  const dm = d.toLocaleDateString(en ? "en-US" : "pt-BR", { timeZone: "UTC", day: "numeric", month: "long" });
  return iv > 1 ? (en ? `every ${iv} years, ${dm}` : `a cada ${iv} anos, ${dm}`) : (en ? `every year, ${dm}` : `todo ano, ${dm}`);
}
// mode: "p" = período de N dias a partir de hoje; "q" = busca (texto guardado no KV)
async function tgRange(env, u, { days = 7, page = 0, query = "", edit = null } = {}) {
  const t = L(u), en = u.lang === "en", tz = u.tz || DEF_TZ, today = localYmd(Date.now(), tz);
  const search = !!query;
  const from = search ? ymdU(addDaysU(parseU(today), -90)) : today;
  const to = ymdU(addDaysU(parseU(today), (search ? 365 : days) - 1));
  let list = await eventsFor(env, u.uid, from, to);
  if (search) { const q = normTxt(query).split(/\s+/).filter(Boolean); list = list.filter((x) => { const h = normTxt(x.t + " " + x.l + " " + x.n + " " + x.cal); return q.every((w) => h.includes(w)); }); }
  // Em períodos longos (e na busca), o compromisso que se repete aparece uma vez só, com a próxima data
  const collapse = search || days > 31;
  if (collapse) {
    const seen = new Map(), out = [];
    for (const x of list) {
      if (!x.rec) { out.push(x); continue; }
      const k = x.c + "/" + x.e, cur = seen.get(k);
      if (!cur) { const y = { ...x, n_occ: 1 }; seen.set(k, y); out.push(y); continue; }
      cur.n_occ++;
      if (cur.d < today && x.d >= today) Object.assign(cur, { d: x.d, done: x.done });
    }
    list = out.sort((a, b) => (a.d + (a.s || "00")).localeCompare(b.d + (b.s || "00")));
  }
  const total = list.length, pages = Math.max(1, Math.ceil(total / PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const shown = list.slice(page * PAGE, page * PAGE + PAGE);
  const label = PERIODS.find((p) => p[0] === days) || PERIODS[0];
  const head = search ? (en ? `🔎 <b>Search: “${esc(query)}”</b>\n<i>last 3 months and next 12 months · ${total} found</i>` : `🔎 <b>Busca: “${esc(query)}”</b>\n<i>últimos 3 meses e próximos 12 meses · ${total} encontrado(s)</i>`)
    : days === 1 ? t.dayHead(dLong(u, from)) : (en ? `📅 <b>Next ${label[2]}</b>` : `📅 <b>Próximos ${label[1]}</b>`) + (total ? ` <i>· ${total}</i>` : "");
  const lines = []; let lastKey = "";
  shown.forEach((x, i) => {
    const n = page * PAGE + i + 1;
    const key = collapse ? x.d.slice(0, 7) : x.d;
    if (days > 1 || search) if (key !== lastKey) {
      lastKey = key;
      const lbl = collapse ? parseU(x.d).toLocaleDateString(en ? "en-US" : "pt-BR", { timeZone: "UTC", month: "long", year: "numeric" }) : dLong(u, x.d);
      lines.push("\n<b>" + esc(lbl.charAt(0).toUpperCase() + lbl.slice(1)) + "</b>");
    }
    const when = collapse ? dShort(u, x.d) + (x.s ? " " + x.s : "") : x.s;
    const body = `${when ? "<b>" + when + "</b> " : ""}${x.w ? "<i>" + esc(x.w) + "</i> · " : ""}${esc(x.t)} <i>· ${esc(x.cal)}</i>${collapse && x.rec ? ` <i>· 🔁 ${esc(repShort(u, x))}</i>` : ""}`;
    lines.push(`${n}. ${x.done ? "✅ <s>" + body + "</s>" : (x.d < today ? "⏳ " : "▫️ ") + body}`);
  });
  const hint = total ? (en ? "\n\n👇 Tap the number to mark done, postpone or edit." : "\n\n👇 Toque no número para marcar cumprido, adiar ou editar.") : "\n" + (search ? (en ? "Nothing found." : "Nada encontrado.") : t.noEvents);
  const rows = numRows(shown.map((x, i) => ({ text: (x.done ? "✅" : "") + (page * PAGE + i + 1), callback_data: "o|" + evId(x) })));
  const nav = (pg) => (search ? `q|${pg}` : `p|${days}|${pg}`);
  if (pages > 1) rows.push([...(page > 0 ? [{ text: en ? "◀️ Previous" : "◀️ Anteriores", callback_data: nav(page - 1) }] : []), { text: `${page + 1}/${pages}`, callback_data: nav(page) }, ...(page < pages - 1 ? [{ text: en ? "Next ▶️" : "Próximos ▶️", callback_data: nav(page + 1) }] : [])]);
  if (!search && days !== 1) rows.push(PERIODS.map(([d, pt, e2]) => ({ text: (d === days ? "• " : "") + (en ? e2 : pt), callback_data: `p|${d}|0` })));
  rows.push([{ text: "📱 " + t.open, url: APP_URL }]);
  let text = head + "\n" + lines.join("\n") + hint;
  if (text.length > 4000) text = text.slice(0, 3990) + "…";
  const body = { chat_id: u.tg, parse_mode: "HTML", text, reply_markup: { inline_keyboard: rows } };
  return edit ? tg(env, "editMessageText", { ...body, chat_id: edit.chat, message_id: edit.id }) : tg(env, "sendMessage", body);
}
const tgDay = (env, u, offset, span = 1) => offset === 0 && span > 1 ? tgRange(env, u, { days: span }) : tgDayOne(env, u, offset);
async function tgDayOne(env, u, offset) {
  const t = L(u), tz = u.tz || DEF_TZ;
  const from = localYmd(Date.now() + offset * 86400000, tz);
  const list = (await eventsFor(env, u.uid, from, from)).slice(0, 40);
  const lines = list.map((x, i) => { const body = `${x.s ? "<b>" + x.s + "</b> " : ""}${x.w ? "<i>" + esc(x.w) + "</i> · " : ""}${esc(x.t)} <i>· ${esc(x.cal)}</i>`; return `${i + 1}. ${x.done ? "✅ <s>" + body + "</s>" : "▫️ " + body}`; });
  const hint = list.length ? (u.lang === "en" ? "\n\n👇 Tap the number to mark done, postpone or edit." : "\n\n👇 Toque no número para marcar cumprido, adiar ou editar.") : "\n" + t.noEvents;
  const rows = numRows(list.map((x, i) => ({ text: (x.done ? "✅" : "") + (i + 1), callback_data: "o|" + evId(x) })));
  rows.push([{ text: "📅 " + (u.lang === "en" ? "Next days" : "Próximos dias"), callback_data: "p|7|0" }, { text: "📱 " + t.open, url: APP_URL }]);
  return tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: t.dayHead(dLong(u, from)) + "\n" + lines.join("\n") + hint, reply_markup: { inline_keyboard: rows } });
}
// Cartão de um compromisso com as ações
async function evCardMsg(env, u, c, e, day) {
  const ev = await getDoc(env, `groups/${c}/events/${e}`), g = await getDoc(env, "groups/" + c);
  if (!ev || !g) return null;
  const rec = isRec(ev), done = rec ? (ev.doneDates || []).includes(day) : !!ev.done, en = u.lang === "en", t = L(u);
  const r = { c, e, d: day, t: ev.title || "", s: ev.allDay ? "" : ev.start || "", en: ev.allDay ? "" : ev.end || "", l: ev.location || "", cal: g.name || "", tz: ev.tz || DEF_TZ };
  const w = whoOf(ev, g);
  let text = (done ? "✅ " : "📌 ") + `${w ? "<i>" + esc(w) + "</i> · " : ""}<b>${esc(r.t)}</b>\n🗓️ ${esc(whenText(u, r))} · ${esc(r.cal)}${r.l ? "\n📍 " + esc(r.l) : ""}${ev.notes ? "\n📝 " + esc(ev.notes) : ""}${rec ? (en ? "\n🔁 repeats" : "\n🔁 se repete") : ""}`;
  if (done) text += "\n<b>" + (en ? "Done" : "Cumprido") + (rec ? "" : ev.doneByName ? (en ? " by " : " por ") + esc(ev.doneByName) : "") + "</b>";
  const id = evId(r), rows = [];
  if (g.roles?.[u.uid] !== "viewer") {
    rows.push(done ? [{ text: en ? "↩️ Undo done" : "↩️ Desfazer cumprido", callback_data: "u|" + id }] : [{ text: t.done, callback_data: "d|" + id }]);
    if (!done) rows.push([...(r.s ? [{ text: t.h1, callback_data: "h|" + id }] : []), { text: t.d1, callback_data: "t|" + id }]);
    rows.push([{ text: en ? "✏️ Edit" : "✏️ Editar", callback_data: "x|" + id }]);
  }
  rows.push([{ text: "📱 " + t.open, url: APP_URL }]);
  return { text, kb: { inline_keyboard: rows } };
}
// Edição pelo Telegram: escolhe o campo e manda o novo valor como mensagem
const FIELDS = { t: ["Título", "Title"], d: ["Data", "Date"], h: ["Horário", "Time"], l: ["Local", "Location"], n: ["Observação", "Notes"] };
function editMenu(u, c, e, d8) {
  const en = u.lang === "en", id = `${c}|${e}|${d8}`;
  const rows = [["t", "d"], ["h", "l"], ["n"]].map((r) => r.map((f) => ({ text: (en ? FIELDS[f][1] : FIELDS[f][0]), callback_data: `f|${f}|${id}` })));
  rows.push([{ text: en ? "⬅️ Back" : "⬅️ Voltar", callback_data: "o|" + id }]);
  return { inline_keyboard: rows };
}
function askText(u, f, ev, rec) {
  const en = u.lang === "en";
  const cur = { t: ev.title, d: ev.date, h: ev.allDay ? (en ? "all day" : "dia inteiro") : `${ev.start || ""}${ev.end ? "–" + ev.end : ""}`, l: ev.location, n: ev.notes }[f] || "—";
  const ex = { t: en ? "Send the new title." : "Mande o novo título.",
    d: en ? "Send the new date, e.g. 12/15 or 12/15/2027." : "Mande a nova data, ex.: 15/12 ou 15/12/2027.",
    h: en ? "Send the new time, e.g. 9:30 or 9:30-11:00. Send \"all day\" for an all-day appointment." : "Mande o novo horário, ex.: 9:30 ou 9:30-11:00. Mande \"dia inteiro\" para dia inteiro.",
    l: en ? "Send the new location (or \"-\" to clear)." : "Mande o novo local (ou \"-\" para apagar).",
    n: en ? "Send the new notes (or \"-\" to clear)." : "Mande a nova observação (ou \"-\" para apagar)." }[f];
  const note = rec && (f === "t" || f === "l" || f === "n") ? (en ? "\n🔁 Applies to all repetitions." : "\n🔁 Vale para todas as repetições.")
    : rec ? (en ? "\n🔁 Only this day changes; the other repetitions stay the same." : "\n🔁 Muda só este dia; as outras repetições continuam iguais.") : "";
  return `✏️ <b>${esc(en ? FIELDS[f][1] : FIELDS[f][0])}</b> (${en ? "now" : "agora"}: ${esc(cur)})\n${ex}${note}`;
}
function parseDate(u, txt, base) {
  const m = txt.trim().match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?$/); if (!m) return null;
  let [a, b] = [Number(m[1]), Number(m[2])]; const [dd, mm] = u.lang === "en" ? [b, a] : [a, b];
  let yy = m[3] ? Number(m[3]) : Number(base.slice(0, 4)); if (yy < 100) yy += 2000;
  if (!m[3] && `${yy}-${pad(mm)}-${pad(dd)}` < base.slice(0, 10)) yy++;
  if (mm < 1 || mm > 12 || dd < 1 || dd > daysIn(yy, mm - 1)) return null;
  return `${yy}-${pad(mm)}-${pad(dd)}`;
}
function parseHm(s) {
  const m = String(s).trim().toLowerCase().match(/^(\d{1,2})(?:[:h.](\d{2}))?\s*h?$/); if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2] || 0); if (h > 23 || mi > 59) return null; return pad(h) + ":" + pad(mi);
}
async function applyEdit(env, u, pend, text) {
  const en = u.lang === "en", { c, e, d: day, f } = pend, path = `groups/${c}/events/${e}`;
  const g = await getDoc(env, "groups/" + c), ev = await getDoc(env, path);
  if (!g || !ev || !(g.memberIds || []).includes(u.uid) || g.roles?.[u.uid] === "viewer") { await env.AVISOS.delete("edit:" + u.tg); return tg(env, "sendMessage", { chat_id: u.tg, text: L(u).already }); }
  const rec = isRec(ev), val = text.trim();
  const bad = (m) => tg(env, "sendMessage", { chat_id: u.tg, text: m });
  let upd = null, newDay = day;
  if (f === "t") { if (!val) return bad(en ? "Send a title." : "Mande um título."); upd = { title: val.slice(0, 120) }; }
  if (f === "l") upd = { location: val === "-" ? "" : val.slice(0, 200) };
  if (f === "n") upd = { notes: val === "-" ? "" : val.slice(0, 1000) };
  if (f === "d") { const nd = parseDate(u, val, localYmd(Date.now(), u.tz || DEF_TZ)); if (!nd) return bad(en ? "I didn't get the date. Example: 12/15 or 12/15/2027." : "Não entendi a data. Exemplo: 15/12 ou 15/12/2027."); upd = { date: nd }; newDay = nd; }
  if (f === "h") {
    if (/^(dia inteiro|all day|o dia todo)$/i.test(val)) upd = { allDay: true };
    else {
      const [a, b] = val.split(/\s*(?:-|–|a|até|to)\s*/); const st = parseHm(a), fi = b ? parseHm(b) : null;
      if (!st || (b && !fi)) return bad(en ? "I didn't get the time. Example: 9:30 or 9:30-11:00." : "Não entendi o horário. Exemplo: 9:30 ou 9:30-11:00.");
      let end = fi;
      if (!end) { const [h1, m1] = (ev.start || "09:00").split(":").map(Number), [h2, m2] = (ev.end || ev.start || "10:00").split(":").map(Number); const dur = ev.allDay ? 60 : Math.max(0, h2 * 60 + m2 - (h1 * 60 + m1)); end = shiftTime(st, dur) || "23:59"; }
      upd = { allDay: false, start: st, end };
    }
  }
  if (!upd) return;
  if (rec && (f === "d" || f === "h")) {
    const copy = { title: ev.title, notes: ev.notes || "", location: ev.location || "", allDay: !!ev.allDay, start: ev.start || "", end: ev.end || "",
      reminder: ev.reminder ?? -1, repeat: "none", interval: 1, endType: "never", until: "", count: 0, tz: ev.tz || DEF_TZ, countries: ev.countries || ["BR"], forUid: ev.forUid || ev.createdBy || "", forName: ev.forName || ev.createdByName || "", date: day, ...upd,
      createdBy: u.uid, createdByName: u.name || "" };
    const nid = newId();
    await commit(env, [wCreate(`groups/${c}/events`, nid, copy, ["createdAt"]), wUpdate(path, {}, { union: { exDates: [day] }, now: ["updatedAt"] })]);
    pend = { ...pend, e: nid };
  } else await commit(env, [wUpdate(path, upd, { now: ["updatedAt"] })]);
  await env.AVISOS.delete("edit:" + u.tg);
  await logAction(env, u, "evento_editado", `${ev.title} (Telegram)`);
  await markDirty(env);
  const card = await evCardMsg(env, u, c, pend.e, newDay);
  return tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: (en ? "✅ Saved. It's updated in the app too.\n\n" : "✅ Alterado. Já está atualizado no app também.\n\n") + (card?.text || ""), reply_markup: card?.kb });
}
async function listsOf(env, uid) {
  return (await runQuery(env, "", { from: [{ collectionId: "groups" }], where: fOp("memberIds", "ARRAY_CONTAINS", uid) })).filter((g) => g.type === "list");
}
// Lista de compras no Telegram: um botão por item; tocar marca como comprado (tocar de novo desfaz)
const itemLabel = (i, st) => `${i.done ? "✅" : "🛒"} ${st && i.store ? "[" + i.store + "] " : ""}${i.name}${i.qty && i.qty !== 1 ? ` (${i.qty} ${i.unit || ""})`.replace(" )", ")") : ""}`.slice(0, 60);
const ctyOf = (x) => (Array.isArray(x.countries) && x.countries.length ? x.countries : ["BR"]);
// Ordenação (a = A→Z, z = Z→A, s = loja, r = adicionados por último) e país (x = todos, B = Brasil, U = EUA), guardados no próprio botão
const SORTS = { a: ["🔤 A→Z", "🔤 A→Z"], z: ["🔤 Z→A", "🔤 Z→A"], s: ["🏬 Loja", "🏬 Store"], r: ["🕘 Recentes", "🕘 Recent"] };
const ts = (x) => Date.parse(x || 0) || 0;
async function listKeyboard(env, gid, u, st = "ax") {
  const [mo, cy] = [st[0] in SORTS ? st[0] : "a", "xBU".includes(st[1]) ? st[1] : "x"];
  const en = u.lang === "en", cmp = (a, b) => String(a.name).localeCompare(String(b.name), en ? "en" : "pt", { sensitivity: "base", numeric: true });
  const all = await runQuery(env, "groups/" + gid, { from: [{ collectionId: "items" }] });
  const hasUS = all.some((i) => ctyOf(i).includes("US"));
  const okC = (i) => cy === "x" || ctyOf(i).includes(cy === "B" ? "BR" : "US");
  const sorter = { a: cmp, z: (a, b) => cmp(b, a), s: (a, b) => String(a.store || "~").localeCompare(String(b.store || "~"), "pt") || cmp(a, b), r: (a, b) => ts(b.createdAt) - ts(a.createdAt) || cmp(a, b) }[mo];
  const pend = all.filter((i) => !i.done && okC(i)).sort(sorter);
  const viaTg = all.filter((i) => i.done && i.doneVia === "telegram" && !i.stocked && okC(i) && Date.now() - ts(i.doneAt) < 2 * 86400000).sort(sorter);
  const tag = mo + cy;
  const shown = [...pend, ...viaTg].slice(0, 70);
  let lastStore = null;
  const lines = [];
  shown.forEach((i, n) => {
    if (mo === "s" && (i.store || "") !== lastStore) { lastStore = i.store || ""; lines.push("\n<b>🏬 " + esc(lastStore || (en ? "No store" : "Sem loja")) + "</b>"); }
    const body = `${esc(i.name)}${i.qty && i.qty !== 1 ? ` <i>(${i.qty} ${esc(i.unit || "")})</i>`.replace(" )", ")") : ""}${hasUS ? " " + ctyOf(i).map((c) => (c === "US" ? "🇺🇸" : "🇧🇷")).join("") : ""}`;
    lines.push(`${n + 1}. ${i.done ? "✅ <s>" + body + "</s>" : "🛒 " + body}`);
  });
  const rows = numRows(shown.map((i, n) => ({ text: (i.done ? "✅" : "") + (n + 1), callback_data: `b|${gid}|${i.id}|${tag}` })));
  rows.push(Object.keys(SORTS).map((k) => ({ text: (k === mo ? "• " : "") + SORTS[k][en ? 1 : 0], callback_data: `r|${gid}|${k}${cy}` })));
  if (hasUS) rows.push([["x", "🌎"], ["B", "🇧🇷"], ["U", "🇺🇸"]].map(([k, l]) => ({ text: (k === cy ? "• " : "") + l, callback_data: `r|${gid}|${mo}${k}` })));
  rows.push([{ text: "🔄 " + (en ? "Refresh" : "Atualizar"), callback_data: `r|${gid}|${tag}` }, { text: "📱 " + L(u).open, url: APP_URL }]);
  return { pend: pend.length, lines, kb: { inline_keyboard: rows } };
}
function listText(u, g, pend, lines = []) {
  const en = u.lang === "en";
  return `🛒 <b>${esc(g.name)}</b>\n` + (lines.length ? lines.join("\n") + "\n\n" : "") + (pend ? (en ? `👇 Tap the item's number when it goes in the cart (tap again to undo). The buttons below sort and filter.` : `👇 Toque no número do item quando colocar no carrinho (tocar de novo desfaz). Os botões de baixo ordenam e filtram.`)
    : (en ? "Nothing left to buy here. 🎉" : "Nada para comprar aqui. 🎉"));
}
async function tgList(env, u) {
  const lists = await listsOf(env, u.uid);
  if (!lists.length) return tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: L(u).listEmpty });
  for (const g of lists) {
    const { pend, lines, kb } = await listKeyboard(env, g.id, u);
    await tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: listText(u, g, pend, lines), reply_markup: kb });
  }
}
async function tgItem(env, cq, u, a, gid, iid, st) {
  const g = await getDoc(env, "groups/" + gid);
  if (!g || !(g.memberIds || []).includes(u.uid)) return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "🔒" });
  if (a === "b") {
    if (g.roles?.[u.uid] === "viewer") return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: u.lang === "en" ? "You're a viewer on this list." : "Você é leitor nesta lista." });
    const path = `groups/${gid}/items/${iid}`, it = await getDoc(env, path);
    if (!it) return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: u.lang === "en" ? "Item no longer on the list." : "Esse item não está mais na lista." });
    if (!it.done) {
      await commit(env, [wUpdate(path, { done: true, doneBy: u.uid, doneByName: u.name || "", doneVia: "telegram", stocked: false }, { now: ["doneAt", "updatedAt"] })]);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "✅ " + it.name });
    } else if (it.doneVia === "telegram" && !it.stocked) {
      await commit(env, [wUpdate(path, { done: false, doneVia: "", doneByName: "" }, { now: ["updatedAt"] })]);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "↩️ " + it.name });
    } else await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "✅" });
  } else await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "🔄" });
  const { pend, lines, kb } = await listKeyboard(env, gid, u, a === "r" ? iid : st);
  await tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: "HTML", text: listText(u, g, pend, lines), reply_markup: kb });
}
const isLow = (s) => Number(s.minQty) > 0 ? Number(s.qty) <= Number(s.minQty) : Number(s.qty) <= 0;
async function tgLow(env, u) {
  const t = L(u), out = [];
  for (const g of await listsOf(env, u.uid)) {
    const st = (await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "stock" }] })).filter(isLow);
    if (st.length) out.push(`<b>${esc(g.name)}</b>\n` + st.map((s) => `• ${esc(s.name)} — ${Number(s.qty) || 0} ${esc(s.unit || "")}`).join("\n"));
  }
  return tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: t.lowHead + "\n\n" + (out.join("\n\n") || t.lowEmpty) });
}
async function tgDaily(env, uid, u, plan) {
  const t = L(u), tz = u.tz || DEF_TZ, day = localYmd(Date.now(), tz);
  const list = plan.days.filter((x) => x.m.includes(uid) && x.d === day).sort((a, b) => (a.s || "00").localeCompare(b.s || "00"));
  let low = 0, shop = 0;
  for (const g of await listsOf(env, uid)) {
    low += (await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "stock" }] })).filter(isLow).length;
    shop += (await runQuery(env, "groups/" + g.id, { from: [{ collectionId: "items" }], where: fEq("done", false) })).length;
  }
  if (!list.length && !low && !shop) return;
  const dTxt = parseU(day).toLocaleDateString(u.lang === "en" ? "en-US" : "pt-BR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
  const parts = [t.dailyHead(dTxt), list.length ? t.events + "\n" + list.map((x) => `${x.done ? "✅" : "•"} ${x.s ? "<b>" + x.s + "</b> " : ""}${x.w ? "<i>" + esc(x.w) + "</i> · " : ""}${esc(x.t)}`).join("\n") : t.noEvents];
  if (low) parts.push(t.low(low));
  if (shop) parts.push(t.shop(shop));
  await tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: parts.join("\n\n"), reply_markup: { inline_keyboard: [[{ text: "📱 " + t.open, url: APP_URL }]] } });
}
async function tgCallback(env, cq) {
  const [a, c, e, d8] = String(cq.data || "").split("|");
  const u = await userByChat(env, cq.message.chat.id);
  if (!u) return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "?" });
  if (a === "b" || a === "r") return tgItem(env, cq, u, a, c, e, d8);
  if (a === "p" || a === "q") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    const edit = { chat: cq.message.chat.id, id: cq.message.message_id };
    if (a === "p") return tgRange(env, u, { days: Number(c) || 7, page: Number(e) || 0, edit });
    const q = await env.AVISOS.get("q:" + cq.message.chat.id);
    return q ? tgRange(env, u, { query: q, page: Number(c) || 0, edit }) : null;
  }
  const en = u.lang === "en";
  if (a === "o" || a === "x") {
    const day = `${d8.slice(0, 4)}-${d8.slice(4, 6)}-${d8.slice(6, 8)}`;
    const card = await evCardMsg(env, u, c, e, day);
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    if (!card) return tg(env, "sendMessage", { chat_id: u.tg, text: L(u).already });
    if (a === "o") return tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: card.text, reply_markup: card.kb });
    return tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: "HTML", text: card.text + "\n\n" + (en ? "✏️ What do you want to change?" : "✏️ O que você quer mudar?"), reply_markup: editMenu(u, c, e, d8) });
  }
  if (a === "f") {
    const [, f, c2, e2, d82] = String(cq.data).split("|");
    const day = `${d82.slice(0, 4)}-${d82.slice(4, 6)}-${d82.slice(6, 8)}`;
    const ev = await getDoc(env, `groups/${c2}/events/${e2}`);
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    if (!ev || !FIELDS[f]) return tg(env, "sendMessage", { chat_id: u.tg, text: L(u).already });
    await env.AVISOS.put("edit:" + cq.message.chat.id, JSON.stringify({ c: c2, e: e2, d: day, f }), { expirationTtl: 900 });
    return tg(env, "sendMessage", { chat_id: u.tg, parse_mode: "HTML", text: askText(u, f, ev, isRec(ev)), reply_markup: { force_reply: true, input_field_placeholder: en ? "New value" : "Novo valor" } });
  }
  const day = `${d8.slice(0, 4)}-${d8.slice(4, 6)}-${d8.slice(6, 8)}`;
  const res = await applyAction(env, u, a, c, e, day);
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: res.msg.replace(/<[^>]+>/g, "") });
  if (res.ok && (a === "d" || a === "u")) {
    const card = await evCardMsg(env, u, c, e, day);
    if (card) return tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: "HTML", text: card.text, reply_markup: card.kb });
  }
  if (res.ok) await tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: "HTML",
    text: (cq.message.text ? esc(cq.message.text) : "") + "\n\n<b>" + esc(res.msg) + "</b>", reply_markup: { inline_keyboard: [[{ text: "📱 " + L(u).open, url: APP_URL }]] } });
}

// ====================================================================== Cumprido / Adiar (Telegram e notificação)
function shiftTime(hm, mins) {
  if (!hm) return hm;
  const [h, m] = hm.split(":").map(Number); const t = h * 60 + m + mins;
  return t >= 24 * 60 ? null : pad(Math.floor(t / 60)) + ":" + pad(t % 60);
}
async function applyAction(env, u, a, c, e, day) {
  const t = L(u), path = `groups/${c}/events/${e}`;
  const g = await getDoc(env, "groups/" + c);
  if (!g || !(g.memberIds || []).includes(u.uid) || g.roles?.[u.uid] === "viewer") return { ok: false, msg: "🔒" };
  const ev = await getDoc(env, path);
  if (!ev) return { ok: false, msg: t.already };
  const rec = isRec(ev), name = u.name || "";
  if (a === "u") {
    if (rec) await commit(env, [{ ...wUpdate(path, {}, { now: ["updatedAt"] }), updateTransforms: [{ fieldPath: "doneDates", removeAllFromArray: { values: [toV(day)] } }, { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }] }]);
    else await commit(env, [wUpdate(path, { done: false }, { remove: ["doneBy", "doneByName", "doneAt"], now: ["updatedAt"] })]);
    await markDirty(env);
    return { ok: true, msg: u.lang === "en" ? "↩️ Marked as not done" : "↩️ Voltou para não cumprido" };
  }
  if (a === "d") {
    if (rec) await commit(env, [wUpdate(path, {}, { union: { doneDates: [day] }, now: ["updatedAt"] })]);
    else await commit(env, [wUpdate(path, { done: true, doneBy: u.uid, doneByName: name }, { now: ["doneAt", "updatedAt"] })]);
    await logAction(env, u, "evento_cumprido", ev.title + " (Telegram/aviso)");
    await markDirty(env);
    return { ok: true, msg: t.doneBy(name.split(" ")[0] || "") };
  }
  // Adiar: h = +1 hora no mesmo dia; t = amanhã, mesma hora
  let date = day, start = ev.start || "", end = ev.end || "";
  if (a === "h") {
    const ns = shiftTime(ev.start, 60); if (!ns) return { ok: false, msg: t.already };
    const [h1, m1] = (ev.start || "0:0").split(":").map(Number), [h2, m2] = (ev.end || ev.start || "0:0").split(":").map(Number);
    start = ns; end = shiftTime(ns, Math.max(0, h2 * 60 + m2 - (h1 * 60 + m1))) || "23:59";
  } else {
    const today = localYmd(Date.now(), u.tz || DEF_TZ);
    date = ymdU(addDaysU(parseU(day < today ? today : day), 1));
  }
  const upd = { date, ...(ev.allDay ? {} : { start, end }) };
  if (rec) {
    const copy = { title: ev.title, notes: ev.notes || "", location: ev.location || "", allDay: !!ev.allDay, start: ev.start || "", end: ev.end || "",
      reminder: ev.reminder ?? -1, repeat: "none", interval: 1, endType: "never", until: "", count: 0, tz: ev.tz || DEF_TZ, countries: ev.countries || ["BR"], forUid: ev.forUid || ev.createdBy || "", forName: ev.forName || ev.createdByName || "", ...upd,
      postponedFrom: day, createdBy: u.uid, createdByName: name };
    await commit(env, [wCreate(`groups/${c}/events`, newId(), copy, ["createdAt"]), wUpdate(path, {}, { union: { exDates: [day] }, now: ["updatedAt"] })]);
  } else {
    await commit(env, [wUpdate(path, { ...upd, postponedFrom: ev.postponedFrom || day }, { now: ["updatedAt"] })]);
  }
  await logAction(env, u, "evento_adiado", `${ev.title} → ${date} (Telegram/aviso)`);
  await markDirty(env);
  const w = parseU(date).toLocaleDateString(u.lang === "en" ? "en-US" : "pt-BR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }) + (!ev.allDay && upd.start ? (u.lang === "en" ? " at " : " às ") + upd.start : "");
  return { ok: true, msg: t.postponed(w) };
}
async function logAction(env, u, action, detail) {
  try { await commit(env, [wCreate("logs", newId(), { uid: u.uid, name: u.name || "", email: "", action, detail: String(detail).slice(0, 120), device: "Telegram/aviso", version: "avisos" }, ["at"])]); } catch (e) { console.log("log", e); }
}

// ====================================================================== Notificação no celular (FCM)
async function fcmSend(env, token, data) {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
    method: "POST", headers: { authorization: "Bearer " + await gToken(env), "content-type": "application/json" },
    body: JSON.stringify({ message: { token, data, webpush: { headers: { Urgency: "high", TTL: "3600" } } } }) });
  if (r.ok) return true;
  const j = await r.json().catch(() => ({}));
  const code = j?.error?.details?.find?.((x) => x.errorCode)?.errorCode || j?.error?.status;
  if (r.status === 404 || code === "UNREGISTERED" || code === "INVALID_ARGUMENT") return "invalid";
  console.log("fcm", r.status, JSON.stringify(j).slice(0, 300));
  return false;
}
async function pushTo(env, uid, tokens, dataFn) {
  const bad = [];
  for (const tok of tokens) { const r = await fcmSend(env, tok, await dataFn()); if (r === "invalid") bad.push(tok); }
  if (bad.length) {
    const user = await getDoc(env, "users/" + uid);
    const keep = (user?.fcmTokens || []).filter((x) => !bad.includes(x));
    await commit(env, [wUpdate("users/" + uid, { fcmTokens: keep })]).catch(() => {});
  }
}
async function pushReminder(env, uid, u, r) {
  const t = L(u), d8 = r.d.replace(/-/g, "");
  const sigBase = `${uid}|${r.c}|${r.e}|${d8}`;
  await pushTo(env, uid, u.fcm, async () => ({
    title: "⏰ " + (r.w ? r.w + " · " : "") + r.t, body: whenText(u, r) + " · " + r.cal + (r.l ? " · 📍 " + r.l : ""), tag: `${r.c}/${r.e}/${r.d}`,
    url: APP_URL + "?dia=" + r.d, act: `${self_url(env)}/act?u=${uid}&c=${r.c}&e=${r.e}&d=${d8}&s=${await sign(env, sigBase)}`,
    a1: t.done, a2: r.s ? t.h1 : t.d1, a2k: r.s ? "h" : "t",
  }));
}
const self_url = (env) => env.SELF_URL || "https://app-familia-avisos.sidnei-denise.workers.dev";
async function pushAction(env, url) {
  const p = url.searchParams, uid = p.get("u"), c = p.get("c"), e = p.get("e"), d8 = p.get("d"), a = p.get("a");
  if (!uid || !c || !e || !/^\d{8}$/.test(d8 || "") || !["d", "h", "t"].includes(a)) return json({ ok: false }, 400);
  if (p.get("s") !== await sign(env, `${uid}|${c}|${e}|${d8}`)) return json({ ok: false }, 403);
  const user = await getDoc(env, "users/" + uid);
  const u = { uid, name: user?.name || "", lang: user?.lang || "pt", tz: user?.tz || DEF_TZ };
  const res = await applyAction(env, u, a, c, e, `${d8.slice(0, 4)}-${d8.slice(4, 6)}-${d8.slice(6, 8)}`);
  return json(res);
}

// ====================================================================== Teste
async function sendTest(env, uid) {
  if (!/^[A-Za-z0-9]{10,40}$/.test(uid)) return { ok: false };
  const user = await getDoc(env, "users/" + uid);
  const ts = user?.testAt ? Date.parse(user.testAt) : 0;
  if (!ts || Date.now() - ts > 120000) return { ok: false, erro: "teste expirado" };
  const u = { name: user.name || "", lang: user.lang || "pt", tz: user.tz || DEF_TZ };
  const out = { ok: true, telegram: false, push: 0 };
  if (user.tgChat) { const r = await tg(env, "sendMessage", { chat_id: user.tgChat, text: L(u).test, parse_mode: "HTML" }); out.telegram = !!r.ok; }
  if (user.fcmTokens?.length) {
    await pushTo(env, uid, user.fcmTokens, async () => ({ title: "🔔 App Família", body: L(u).testPush, tag: "teste", url: APP_URL }));
    out.push = user.fcmTokens.length;
  }
  await buildPlan(env, await env.AVISOS.get("plan", "json"));
  return out;
}
