# nave-sinal

Sinalização (o "aperto de mão" antes do vídeo) do estúdio virtual da **Estúdios Nave**, rodando na Cloudflare.

- `sinal.js`: um [Durable Object](https://developers.cloudflare.com/durable-objects/) por sala, com hibernação de WebSockets. Fala o mesmo protocolo do servidor "advanced" do VDO.Ninja ([steveseguin/websocket_server](https://github.com/steveseguin/websocket_server), `vdoninja_advanced.js`, de Steve Seguin, AGPLv3), usado pelo VDO.Ninja com `&wss2=`.
- `worker.js`: o worker que serve a nossa cópia sem modificações do VDO.Ninja ([KOALLAN/nave-video-core](https://github.com/KOALLAN/nave-video-core)) e encaminha `/sinal/<sala>` para o Durable Object. A conexão só é aceita vindo da própria página.
- `wrangler.jsonc`: a configuração do worker.

A sinalização só repassa as mensagens de combinação da conexão (SDP e candidatos ICE). O áudio e o vídeo vão direto entre os participantes, ou por um servidor TURN.

## Licença

GNU Affero General Public License v3 (AGPL-3.0-only), a mesma do código original. Veja [LICENSE](LICENSE).

Baseado no trabalho de Steve Seguin (VDO.Ninja). Este projeto não é oficial nem afiliado ao VDO.Ninja.
