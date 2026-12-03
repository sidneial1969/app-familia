// App Família — Cloudflare Worker
// 1) /c/{codigo}.ics  → assinatura de calendário (iPhone e Google Agenda).
//    O próprio app gera o conteúdo e guarda em Firestore: feeds/{codigo}.
// 2) /nfce?u={link do QR Code}  → lê a nota fiscal (NFC-e) na Sefaz e devolve os itens em JSON.
//    Serve para o app importar o cupom fiscal. Nada é guardado aqui; o CPF do consumidor não é devolvido.
// Endereço: https://app-familia-agenda.sidnei-denise.workers.dev
const PROJECT = "app-familia-sda";
const API_KEY = "AIzaSyAktZiMLsATzBcbVZSBcVNZtVi-R_aVFxw"; // chave pública do app web (não é segredo)
const VERSAO = "2026-12-03";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "content-type",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS } });

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/nfce") return nfce(url);
    if (url.pathname === "/versao") return json({ versao: VERSAO, nfce: true });

    const m = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{24,64})(?:\.ics)?$/);
    if (!m) {
      return new Response("App Família", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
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

// ---------------------------------------------------------------- NFC-e
function limpar(s) {
  return String(s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ").trim();
}
const num = (s) => {
  const t = String(s || "").replace(/[^\d,.-]/g, "");
  if (!t) return 0;
  return Number(t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t) || 0;
};
function span(html, cls) {
  const m = html.match(new RegExp(`<span[^>]*class=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)</span>`, "i"));
  return m ? limpar(m[1]) : "";
}

async function nfce(url) {
  const alvo = url.searchParams.get("u") || "";
  let link;
  try { link = new URL(alvo.trim()); } catch { return json({ erro: "Link do QR Code inválido." }, 400); }
  // Só consulta páginas oficiais da Sefaz (evita uso como proxy aberto)
  if (!/^https?:$/.test(link.protocol) || !/\.gov\.br$/i.test(link.hostname) || !/nfc|nfe|consulta/i.test(link.hostname + link.pathname)) {
    return json({ erro: "Este QR Code não é de uma nota fiscal (NFC-e)." }, 400);
  }
  // O parâmetro p usa "|"; algumas Sefaz exigem que vá codificado
  const p = link.searchParams.get("p");
  if (p) link.search = "?p=" + encodeURIComponent(p).replace(/%2C/g, ",");
  let html = "";
  try {
    const r = await fetch(link.toString(), {
      redirect: "follow",
      headers: {
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        "accept": "text/html,application/xhtml+xml",
        "accept-language": "pt-BR,pt;q=0.9",
      },
    });
    if (!r.ok) return json({ erro: `A Sefaz respondeu com erro (${r.status}). Tente de novo em alguns minutos ou use a foto do cupom.` }, 502);
    const buf = await r.arrayBuffer();
    html = new TextDecoder("utf-8").decode(buf);
    if (html.includes("�")) html = new TextDecoder("iso-8859-1").decode(buf);
  } catch (e) {
    return json({ erro: "Não consegui falar com a Sefaz. Tente de novo ou use a foto do cupom." }, 502);
  }

  const itens = [];
  const reItem = /<tr[^>]*id=["']Item\s*\+\s*\d+["'][^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = reItem.exec(html))) {
    const b = m[1];
    const nome = span(b, "txtTit");
    if (!nome) continue;
    const codigo = (span(b, "RCod").match(/:\s*([^)\s]+)/) || [])[1] || "";
    const qtd = num(span(b, "Rqtd").split(":").pop());
    const un = span(b, "RUN").replace(/^UN:\s*/i, "").trim().toUpperCase();
    const unit = num(span(b, "RvlUnit").split(":").pop());
    const total = num(span(b, "valor").split(":").pop());
    itens.push({ descricao: nome, codigo, qtd, unidade: un, valor_unit: unit, valor_total: total });
  }
  if (!itens.length) {
    if (/captcha|recaptcha/i.test(html)) return json({ erro: "A Sefaz pediu verificação (\"não sou robô\"). Use a foto do cupom." }, 422);
    return json({ erro: "Não encontrei os itens da nota nessa página. Use a foto do cupom." }, 422);
  }
  const texto = limpar(html);
  const loja = (html.match(/<div[^>]*class=["'][^"']*txtTopo[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1];
  const cnpj = (texto.match(/CNPJ:?\s*([\d./-]{14,18})/i) || [])[1] || "";
  const emissao = texto.match(/Emiss[aã]o:?\s*(\d{2})\/(\d{2})\/(\d{4})\s*(\d{2}:\d{2})?/i);
  const pegar = (re) => { const x = texto.match(re); return x ? num(x[1]) : 0; };
  const chave = ((texto.match(/Chave de acesso:?\s*([\d\s]{44,60})/i) || [])[1] || p?.split("|")[0] || "").replace(/\D/g, "").slice(0, 44);
  return json({
    ok: true,
    fonte: "sefaz",
    loja: limpar(loja || ""),
    cnpj,
    data: emissao ? `${emissao[3]}-${emissao[2]}-${emissao[1]}` : "",
    hora: emissao?.[4] || "",
    chave,
    total_produtos: pegar(/Valor total R\$:?\s*([\d.,]+)/i),
    desconto: pegar(/Descontos R\$:?\s*([\d.,]+)/i),
    total: pegar(/Valor a pagar R\$:?\s*([\d.,]+)/i),
    itens,
  });
}
