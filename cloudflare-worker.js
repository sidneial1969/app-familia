// App Família — assinatura de calendário (Cloudflare Worker)
// Entrega a agenda de um calendário no formato .ics para o iPhone e o Google Agenda.
// O próprio app gera o conteúdo e guarda em Firestore: feeds/{codigo}.
// Endereço: https://app-familia-agenda.sidnei-denise.workers.dev/c/{codigo}.ics
const PROJECT = "app-familia-sda";
const API_KEY = "AIzaSyAktZiMLsATzBcbVZSBcVNZtVi-R_aVFxw"; // chave pública do app web (não é segredo)

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{24,64})(?:\.ics)?$/);
    if (!m) {
      return new Response("App Família · assinatura de agenda", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const api = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/feeds/${m[1]}?key=${API_KEY}`;
    const r = await fetch(api, { cf: { cacheTtl: 60 } });
    if (!r.ok) {
      return new Response("Agenda não encontrada ou sincronização desativada.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const j = await r.json();
    const ics = j.fields && j.fields.ics && j.fields.ics.stringValue;
    if (!ics) return new Response("Agenda vazia.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response(ics, {
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": 'inline; filename="agenda.ics"',
        "cache-control": "public, max-age=300",
        "access-control-allow-origin": "*",
      },
    });
  },
};
