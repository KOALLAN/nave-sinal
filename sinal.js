// Sinalização própria do NaveCast (o "aperto de mão" antes do vídeo): um Durable Object por
// sala do estúdio. Fala o mesmo protocolo do servidor oficial "advanced" do VDO.Ninja
// (github.com/steveseguin/websocket_server, vdoninja_advanced.js, AGPLv3), usado pelo
// NaveCast com &wss2=. Só passa as mensagens de combinação (SDP/ICE): o vídeo e o som vão
// direto entre os participantes ou pelo nosso TURN da Cloudflare.
//
// Licença AGPL-3.0-only (baseado em vdoninja_advanced.js, Copyright Steve Seguin; adaptação
// para Durable Objects: Estúdios Nave). Código público: github.com/KOALLAN/nave-sinal
// (ao mudar este arquivo ou o worker.js, publique lá também).
//
// Usa a hibernação de WebSockets da Cloudflare: com a sala parada, o objeto dorme e não custa.
// Por isso nada fica só na memória: tudo de cada conexão vive no "anexo" do próprio socket
// (u = id dado pelo servidor, s = streamID publicado, r = sala, d = diretor, w = streams esperados,
// p = papel do bilhete: "d" painel que dirige, "o" OBS, "c-<streamID>" convidado, "h-<streamID>" quem faz a live só pelo
// celular, "r-<streamID>" o repasse da câmera dele, na nuvem).
// Regras do papel: só "d" vira diretor (claim) e move pessoas (migrate); o OBS não publica; o
// convidado só publica o streamID do passe dele (com o sufixo de 6 do NaveCast, se vier).
// Live só pelo celular: a câmera sai do celular uma vez só. O "h-" é visto pelo painel e pelo programa; a máquina da live
// publica a mesma câmera de novo, com o mesmo streamID, e só os convidados recebem essa (ver enxerga).

var LIMITE_CONEXOES = 60; // por sala do estúdio (convidados, diretor, OBS, prévias, co-diretores)
var LIMITE_MENSAGEM = 64 * 1024; // um SDP grande tem ~15 KB
var LIMITE_ID = 200;
// Um convidado sozinho não ocupa a sala: ele usa a câmera, a tela e, por instantes, a conexão que caiu e ainda não fechou. Passou de
// 6, fecha a mais velha dele. E as últimas 15 vagas são só do diretor e do OBS: quem dirige sempre consegue voltar
var POR_CONVIDADO = 6;
var VAGAS_DA_DIRECAO = 15;
// combinar o vídeo com a sala cheia dá algumas centenas de mensagens. Acima disto em 10 segundos, a conexão do convidado é fechada
var RITMO_MS = 10000;
var RITMO_MENSAGENS = 2000;
var RITMO_LETRAS = 4 * 1024 * 1024;
// alguém ficou de fora: o painel é avisado no máximo a cada 20 s (quem ficou de fora tenta de novo sozinho)
var AVISO_CHEIA_MS = 20000;

// quem pode publicar qual streamID (o papel vem do bilhete)
function podePublicar(papel, streamID) {
	if (papel === "d") {
		return true;
	}
	if (!/^[chr]-/.test(papel || "")) {
		return false; // OBS ("o") só assiste
	}
	var sid = papel.slice(2);
	return streamID === sid || (streamID.indexOf(sid) === 0 && /^[A-Za-z0-9]{6}$/.test(streamID.slice(sid.length)));
}

// quem enxerga quem na sala (dono = papel de quem publica ou entrou; de = papel de quem olha)
function enxerga(de, dono) {
	var a = String(de || "").slice(0, 2);
	var b = String(dono || "").slice(0, 2);
	if (a === "r-") {
		return false; // o repasse só manda
	}
	if (b === "h-") {
		return a === "d" || a === "o"; // os convidados recebem o repasse
	}
	if (b === "r-") {
		return a === "c-";
	}
	return true;
}
function ehRepasse(papel) {
	return String(papel || "").indexOf("r-") === 0;
}

function lerId(v) {
	return typeof v === "string" ? v.trim().slice(0, LIMITE_ID) : "";
}

export class SalaSinal {
	constructor(ctx) {
		this.ctx = ctx;
		this.cheiaEm = 0; // último aviso de sala cheia ao painel
		this.ritmo = new Map(); // u -> { desde, n, letras }. Some se o objeto dormir, e aí não há enxurrada
	}

	async fetch(req) {
		if (req.headers.get("Upgrade") !== "websocket") {
			return new Response("NaveCast", { status: 426 });
		}
		if (this.abertos().length >= LIMITE_CONEXOES) {
			return new Response("Sala cheia", { status: 429 });
		}
		var papel = req.headers.get("X-Nave-Papel") || "o";
		if (/^[chr]-/.test(papel)) {
			this.fecharSobras(papel);
			// quem faz a live pelo celular e o repasse dele usam as vagas da direção
			if (papel.indexOf("c-") === 0 && this.abertos().length >= LIMITE_CONEXOES - VAGAS_DA_DIRECAO) {
				return new Response("Sala cheia", { status: 429 });
			}
		}
		// limite de pessoas do plano do dono (vem no bilhete; conta o diretor): convidado novo além do
		// limite não entra. O mesmo convidado reconectando (mesmo papel) não conta duas vezes.
		var pessoas = Number(req.headers.get("X-Nave-Pessoas")) || 0;
		if (pessoas > 0 && papel.indexOf("c-") === 0) {
			var self = this;
			var outros = {};
			this.abertos().forEach(function (ws) {
				var p = self.dados(ws).p || "";
				if (p.indexOf("c-") === 0 && p !== papel) {
					outros[p] = 1;
				}
			});
			if (Object.keys(outros).length >= pessoas - 1) {
				return this.salaCheia(pessoas);
			}
		}
		var par = new WebSocketPair();
		this.ctx.acceptWebSocket(par[1]);
		par[1].serializeAttachment({ u: crypto.randomUUID(), s: "", r: "", d: false, w: [], p: papel, t: Date.now() });
		return new Response(null, { status: 101, webSocket: par[0] });
	}

	// A sala está no limite do plano. Recusar a conexão com um erro não conta à página o motivo (o navegador esconde), e a pessoa lia
	// que a internet dela podia ser o problema. Então abre, diz e fecha: não conta como conexão nem ocupa lugar. O painel também fica
	// sabendo. O motor repassa "alert" para a página (js/adaptadores/vdoninja.js, evento "salaCheia")
	salaCheia(pessoas) {
		var texto = JSON.stringify({ request: "alert", message: "NaveCast: sala cheia " + pessoas });
		var par = new WebSocketPair();
		par[1].accept();
		par[1].send(texto);
		par[1].close(1000, "sala cheia");
		if (Date.now() - this.cheiaEm > AVISO_CHEIA_MS) {
			this.cheiaEm = Date.now();
			var self = this;
			this.abertos().forEach(function (ws) {
				if (self.dados(ws).p === "d") {
					self.enviar(ws, texto);
				}
			});
		}
		return new Response(null, { status: 101, webSocket: par[0] });
	}

	// deixa lugar para a conexão nova deste convidado: as mais velhas dele saem
	fecharSobras(papel) {
		var self = this;
		var dele = this.abertos()
			.filter(function (ws) {
				return self.dados(ws).p === papel;
			})
			.sort(function (a, b) {
				return (self.dados(a).t || 0) - (self.dados(b).t || 0);
			});
		dele.slice(0, Math.max(0, dele.length - POR_CONVIDADO + 1)).forEach(function (ws) {
			try {
				ws.close(1008, "outra conexao");
			} catch (e) {}
		});
	}
	// esta conexão de convidado está mandando mensagem demais?
	demais(eu, letras) {
		if (!/^[ch]-/.test(String(eu.p))) {
			return false;
		}
		var agora = Date.now();
		var r = this.ritmo.get(eu.u);
		if (!r || agora - r.desde > RITMO_MS) {
			r = { desde: agora, n: 0, letras: 0 };
			this.ritmo.set(eu.u, r);
		}
		r.n++;
		r.letras += letras;
		return r.n > RITMO_MENSAGENS || r.letras > RITMO_LETRAS;
	}

	// ---------- estado (sempre lido dos sockets) ----------
	abertos() {
		return this.ctx.getWebSockets().filter(function (ws) {
			return ws.readyState === 1;
		});
	}
	dados(ws) {
		return ws.deserializeAttachment() || {};
	}
	guardar(ws, a) {
		ws.serializeAttachment(a);
	}
	porUuid(uuid) {
		var self = this;
		return (
			this.abertos().find(function (ws) {
				return self.dados(ws).u === uuid;
			}) || null
		);
	}
	// serve(papel): só as conexões com um papel que sirva. A mesma câmera pode estar em duas: a do celular e a do repasse
	porStream(streamID, serve) {
		var self = this;
		return (
			this.abertos().find(function (ws) {
				var a = self.dados(ws);
				return a.s === streamID && serve(a.p);
			}) || null
		);
	}
	membros(sala) {
		var self = this;
		return this.abertos().filter(function (ws) {
			return self.dados(ws).r === sala;
		});
	}
	diretorDa(sala) {
		var self = this;
		return (
			this.membros(sala).find(function (ws) {
				return self.dados(ws).d;
			}) || null
		);
	}
	enviar(ws, obj) {
		if (ws && ws.readyState === 1) {
			try {
				ws.send(typeof obj === "string" ? obj : JSON.stringify(obj));
			} catch (e) {
				try {
					ws.close(1011, "erro");
				} catch (e2) {}
			}
		}
	}
	// de: papel de quem é o assunto do aviso (só recebe quem o enxerga)
	avisarSala(sala, obj, menos, de) {
		var texto = JSON.stringify(obj);
		var self = this;
		this.membros(sala).forEach(function (ws) {
			if (ws !== menos && enxerga(self.dados(ws).p, de)) {
				self.enviar(ws, texto);
			}
		});
	}
	esperar(ws, streamID) {
		var a = this.dados(ws);
		a.w = a.w || [];
		if (a.w.indexOf(streamID) === -1) {
			a.w.push(streamID);
			if (a.w.length > 50) {
				a.w.shift();
			}
			this.guardar(ws, a);
		}
	}

	// ---------- mensagens ----------
	async webSocketMessage(ws, bruto) {
		var eu = this.dados(ws);
		if (this.demais(eu, bruto.length || bruto.byteLength || 0)) {
			try {
				ws.close(1008, "mensagens demais");
			} catch (e) {}
			return;
		}
		if (typeof bruto !== "string" || bruto.length > LIMITE_MENSAGEM) {
			return;
		}
		var msg;
		try {
			msg = JSON.parse(bruto);
		} catch (e) {
			return;
		}
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			return;
		}
		var self = this;

		// mensagem para uma pessoa (oferta, resposta, candidatos): vai com o remetente verdadeiro
		if (!msg.request) {
			if (!msg.UUID) {
				return;
			}
			var alvo = this.porUuid(msg.UUID);
			if (!alvo) {
				return;
			}
			msg.UUID = eu.u;
			delete msg.from;
			this.enviar(alvo, msg);
			return;
		}

		if (msg.request === "play") {
			var sid = lerId(msg.streamID);
			if (!sid) {
				return;
			}
			var dono = this.porStream(sid, function (p) {
				return enxerga(eu.p, p);
			});
			if (!dono) {
				this.esperar(ws, sid);
				return;
			}
			if (dono === ws) {
				return;
			}
			var aDono = this.dados(dono);
			if (aDono.r && aDono.r !== eu.r) {
				this.esperar(ws, sid);
				return;
			}
			this.enviar(dono, { request: "offerSDP", UUID: eu.u });
			return;
		}

		if (msg.request === "seed") {
			var meu = lerId(msg.streamID);
			if (!meu) {
				return;
			}
			if (!podePublicar(eu.p, meu)) {
				this.enviar(ws, { request: "alert", message: "Stream ID not allowed." });
				return;
			}
			if (eu.s && eu.s !== meu) {
				this.enviar(ws, { request: "alert", message: "Stream ID cannot change on an existing connection." });
				return;
			}
			// um convidado publica a câmera e, se quiser, a tela (cada uma numa conexão), mais uma de folga para a
			// reconexão: com o mesmo convite, no máximo 3 conexões publicando (senão um convidado só viraria várias
			// "pessoas" e passaria do limite do plano)
			if (/^[chr]-/.test(eu.p)) {
				var mesmos = this.abertos().filter(function (v) {
					var a2 = self.dados(v);
					return v !== ws && a2.p === eu.p && !!a2.s;
				}).length;
				if (mesmos >= 3) {
					this.enviar(ws, { request: "alert", message: "Too many streams for this guest." });
					return;
				}
			}
			var outro = this.porStream(meu, function (p) {
				return ehRepasse(p) === ehRepasse(eu.p);
			});
			if (outro && outro !== ws) {
				this.enviar(ws, { request: "alert", message: "Stream ID is already in use." });
				return;
			}
			eu.s = meu;
			this.guardar(ws, eu);
			if (eu.r) {
				this.avisarSala(eu.r, { request: "videoaddedtoroom", UUID: eu.u, streamID: meu }, ws, eu.p);
			} else {
				this.abertos().forEach(function (v) {
					var a = self.dados(v);
					if (a.w && a.w.indexOf(meu) !== -1 && enxerga(a.p, eu.p)) {
						a.w = a.w.filter(function (x) {
							return x !== meu;
						});
						self.guardar(v, a);
						self.enviar(ws, { request: "offerSDP", UUID: a.u });
					}
				});
			}
			return;
		}

		if (msg.request === "joinroom") {
			var sala = lerId(msg.roomid).toLowerCase();
			if (!sala || eu.r) {
				return;
			}
			var antes = this.membros(sala);
			var diretor = this.diretorDa(sala);
			var resposta = { request: "listing", list: [] };
			var souDiretor = false;
			if (msg.claim && eu.p === "d") {
				if (!diretor) {
					souDiretor = true;
					resposta.claim = true;
				} else {
					resposta.claim = false;
					resposta.director = this.dados(diretor).u;
				}
			} else if (diretor && !ehRepasse(eu.p)) {
				resposta.director = this.dados(diretor).u;
			}
			antes.forEach(function (m) {
				var a = self.dados(m);
				if (!enxerga(eu.p, a.p)) {
					return;
				}
				var item = { UUID: a.u };
				if (a.s) {
					item.streamID = a.s;
				}
				resposta.list.push(item);
			});
			eu.r = sala;
			eu.d = souDiretor;
			this.guardar(ws, eu);
			this.enviar(ws, resposta);
			var aviso = { request: "someonejoined", UUID: eu.u };
			if (souDiretor) {
				aviso.director = true;
			}
			if (eu.s) {
				aviso.streamID = eu.s;
			}
			antes.forEach(function (m) {
				if (enxerga(self.dados(m).p, eu.p)) {
					self.enviar(m, aviso);
				}
			});
			return;
		}

		if (msg.request === "migrate") {
			var alvoId = lerId(msg.target);
			var destino = lerId(msg.roomid).toLowerCase();
			if (!alvoId || !destino || !eu.r || !eu.d || eu.p !== "d" || alvoId === eu.u) {
				return;
			}
			var alvoWs = this.porUuid(alvoId);
			if (!alvoWs) {
				return;
			}
			var aAlvo = this.dados(alvoWs);
			if (aAlvo.r !== eu.r || ehRepasse(aAlvo.p)) {
				return;
			}
			var noDestino = this.membros(destino);
			var dirDestino = this.diretorDa(destino);
			aAlvo.r = destino;
			aAlvo.d = false;
			this.guardar(alvoWs, aAlvo);
			var visao = { request: "transferred", list: [] };
			if (dirDestino) {
				visao.director = this.dados(dirDestino).u;
			}
			noDestino.forEach(function (m) {
				var a = self.dados(m);
				if (!enxerga(aAlvo.p, a.p)) {
					return;
				}
				var item = { UUID: a.u };
				if (a.s) {
					item.streamID = a.s;
				}
				visao.list.push(item);
			});
			this.enviar(alvoWs, visao);
			noDestino.forEach(function (m) {
				if (enxerga(self.dados(m).p, aAlvo.p)) {
					self.enviar(m, { request: "someonejoined", UUID: aAlvo.u, streamID: aAlvo.s || undefined });
				}
			});
		}
		// outros pedidos (ex.: "ping" do NaveCast) não precisam de resposta
	}

	async webSocketClose(ws, codigo) {
		this.ritmo.delete(this.dados(ws).u);
		try {
			ws.close(codigo === 1005 || codigo === 1006 ? 1000 : codigo, "tchau");
		} catch (e) {}
	}

	async webSocketError(ws) {
		try {
			ws.close(1011, "erro");
		} catch (e) {}
	}
}
