// Porteiro da nossa cópia do VDO.Ninja (nave-video). Ela só funciona DENTRO do estúdio
// (podcast.estudiosnave.com.br): quem digita o endereço no navegador, ou abre um arquivo dela
// direto, vai para o site da Estúdios Nave. Nenhuma página dela pode ser aberta dentro de site alheio.

export { SalaSinal } from "./sinal.js";

var SITE = "https://www.estudiosnave.com.br/";
var PODE_EMBUTIR = "'self' https://podcast.estudiosnave.com.br http://localhost:8787 http://127.0.0.1:8787";

export default {
	async fetch(req, env) {
		var url = new URL(req.url);
		// sinalização própria: /sinal/<sala>, só WebSocket e só vindo da própria página do NaveCast
		if (url.pathname.indexOf("/sinal/") === 0) {
			var nome = url.pathname.slice(7);
			if (!/^[A-Za-z0-9_-]{3,100}$/.test(nome)) {
				return new Response("Sala inválida", { status: 400 });
			}
			if (req.headers.get("Origin") !== url.origin) {
				return new Response("Proibido", { status: 403 });
			}
			if (req.headers.get("Upgrade") !== "websocket") {
				return new Response("NaveCast", { status: 426 });
			}
			return env.SINAL.get(env.SINAL.idFromName(nome)).fetch(req);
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
		h.set("Content-Security-Policy", "frame-ancestors " + PODE_EMBUTIR);
		h.set("X-Content-Type-Options", "nosniff");
		h.set("Referrer-Policy", "no-referrer");
		h.set("X-Robots-Tag", "noindex, nofollow");
		return new Response(resp.body, { status: resp.status, headers: h });
	}
};
