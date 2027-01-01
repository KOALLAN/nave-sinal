// Porteiro da nossa cópia do VDO.Ninja (nave-video). Ela só funciona DENTRO do estúdio
// (podcast.estudiosnave.com.br ou studio.navecast.com.br): quem digita o endereço no navegador, ou abre um arquivo dela
// direto, vai para o site da Estúdios Nave. Nenhuma página dela pode ser aberta dentro de site alheio.

export { SalaSinal } from "./sinal.js";

var SITE = "https://www.estudiosnave.com.br/";
// só o estúdio pode abrir o vídeo dentro dele; o estúdio local (localhost) só no endereço de teste
var PODE_EMBUTIR = "'self' https://podcast.estudiosnave.com.br https://studio.navecast.com.br https://app.navecast.com.br";
var PODE_EMBUTIR_TESTE = PODE_EMBUTIR + " http://localhost:8787 http://127.0.0.1:8787";

// ---------- bilhete da sinalização ----------
// "<sala>.<papel>.<expira em ms>.<assinatura>" (papel: d = painel que dirige, o = OBS,
// c-<streamID> = convidado, h-<streamID> = quem faz a live só pelo celular, r-<streamID> = o repasse da câmera dele), selado pelo estúdio (worker/util.js selar, finalidade
// "sinal:") com a chave HMAC que o estúdio guarda no KV (config:chave). Este worker só lê a
// chave para conferir. No endereço de teste, o bilhete vem dos estúdios locais (cada um com a sua chave):
// o segredo CHAVE_SINAL_TESTE guarda essas chaves, separadas por vírgula (ferramentas/chave-video-teste.mjs).
// Desde 11/12/2026 a assinatura é sempre conferida (antes, o teste conferia só o formato e qualquer um usava a
// sinalização de graça). Sem chave, ninguém entra.
var chavesCache = null;
var chaveEm = 0;

// as chaves que valem: no teste, as do segredo CHAVE_SINAL_TESTE; em produção, a do KV do estúdio
async function chavesSelos(env) {
	if (!chavesCache || Date.now() - chaveEm > 300000) {
		var lista = env.CHAVE_SINAL_TESTE
			? String(env.CHAVE_SINAL_TESTE)
					.split(",")
					.map(function (x) {
						return x.trim();
					})
					.filter(Boolean)
			: [env.DADOS ? await env.DADOS.get("config:chave") : null].filter(Boolean);
		if (!lista.length) {
			return [];
		}
		chavesCache = await Promise.all(
			lista.map(function (k) {
				return crypto.subtle.importKey("raw", new TextEncoder().encode(k), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
			})
		);
		chaveEm = Date.now();
	}
	return chavesCache;
}

function bytesB64url(t) {
	t = t.replace(/-/g, "+").replace(/_/g, "/");
	while (t.length % 4) {
		t += "=";
	}
	var bin = atob(t);
	var b = new Uint8Array(bin.length);
	for (var i = 0; i < bin.length; i++) {
		b[i] = bin.charCodeAt(i);
	}
	return b;
}

async function salaDoBilhete(env, bilhete) {
	if (!/^[A-Za-z0-9_.-]{20,300}$/.test(bilhete)) {
		return null;
	}
	var ultimo = bilhete.lastIndexOf(".");
	var base = bilhete.slice(0, ultimo);
	var penultimo = base.lastIndexOf(".");
	if (ultimo < 0 || penultimo < 0 || !(Number(base.slice(penultimo + 1)) > Date.now())) {
		return null;
	}
	var corpo = base.slice(0, penultimo);
	var m = corpo.match(/^(nv_[a-z0-9-]{3,32}_[a-z0-9]{6,32}).(d|o|[chr]-nave[a-z0-9]{2,30})(?:\.([1-9][0-9]?))?$/);
	if (!m) {
		return null;
	}
	var quem = { sala: m[1], papel: m[2], pessoas: m[3] ? Number(m[3]) : 0 };
	var chaves = await chavesSelos(env);
	var assinatura;
	try {
		assinatura = bytesB64url(bilhete.slice(ultimo + 1));
	} catch (e) {
		return null;
	}
	for (var i = 0; i < chaves.length; i++) {
		try {
			if (await crypto.subtle.verify("HMAC", chaves[i], assinatura, new TextEncoder().encode("sinal:" + base))) {
				return quem;
			}
		} catch (e) {}
	}
	return null;
}

export default {
	async fetch(req, env) {
		var url = new URL(req.url);
		// sinalização própria: /sinal/<bilhete>, só WebSocket, só vindo da própria página do NaveCast
		// e só com o bilhete da sala dado pelo estúdio (/api/sinal). A sala vem de dentro do bilhete.
		if (url.pathname.indexOf("/sinal/") === 0) {
			if (req.headers.get("Origin") !== url.origin) {
				return new Response("Proibido", { status: 403 });
			}
			if (req.headers.get("Upgrade") !== "websocket") {
				return new Response("NaveCast", { status: 426 });
			}
			var quem = await salaDoBilhete(env, url.pathname.slice(7));
			if (!quem) {
				return new Response("Bilhete inválido ou vencido", { status: 403 });
			}
			// o papel vem do bilhete conferido; o que o navegador mandar nesse cabeçalho é trocado
			var h = new Headers(req.headers);
			h.set("X-Nave-Papel", quem.papel);
			h.set("X-Nave-Pessoas", String(quem.pessoas || 0));
			return env.SINAL.get(env.SINAL.idFromName(quem.sala)).fetch(new Request(req.url, { method: req.method, headers: h }));
		}
		// navegação direta (barra de endereço, link, nova aba): não mostra nada daqui
		if (req.headers.get("Sec-Fetch-Dest") === "document") {
			return Response.redirect(SITE, 302);
		}
		var resp = await env.ASSETS.fetch(req);
		var tipo = resp.headers.get("Content-Type") || "";
		if (tipo.indexOf("text/html") !== 0) {
			return resp;
		}
		var h = new Headers(resp.headers);
		h.set("Content-Security-Policy", "frame-ancestors " + (env.AMBIENTE === "teste" ? PODE_EMBUTIR_TESTE : PODE_EMBUTIR));
		h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
		h.set("X-Content-Type-Options", "nosniff");
		h.set("Referrer-Policy", "no-referrer");
		h.set("X-Robots-Tag", "noindex, nofollow");
		return new Response(resp.body, { status: resp.status, headers: h });
	}
};
