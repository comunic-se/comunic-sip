# softphone-extension — extensão "Comunic.Chat"

Softphone do Comunic Chat para Chrome e Edge (Manifest V3). Usa o Linkus SDK (`ys-webrtc-sdk-core`) para registrar o ramal no Yeastar e fazer/receber chamadas WebRTC direto do navegador.

O nome exibido no navegador é **Comunic.Chat**; internamente o projeto se chama Comunic.SIP.

## Build e instalação (dev)

```powershell
npm install
npm run build:prod   # produção: backend https://177.93.130.128 + PBX comunic.ras.yeastar.com
npm run build -- --backend=http://localhost:8787 --pbx=https://<pbx>   # outro ambiente (dev, parceiro)
npm run watch -- --backend=http://localhost:8787                        # rebuild automático
npm run pack         # build:prod + release/comunic-chat-<versão>.zip para instalação manual (ID fixo)
npm run pack:store   # idem, sem a "key", para enviar à Chrome Web Store / Edge Add-ons
npm run typecheck    # checagem de tipos (tsc --noEmit)
```
1. `chrome://extensions` → ligar **Modo do desenvolvedor** → **Carregar sem compactação** → selecionar `dist/`.
2. Abrir o Comunic Chat: o ramal registra sozinho. **Não há tela de conectividade**: o backend e o PBX vêm do build (`--backend` é obrigatório; `--pbx` aceita vários, separados por vírgula). A engrenagem abre só os ajustes de **áudio** e o link para o site (www.comunic.chat).
3. Abrir ou atualizar o Comunic Chat: o ramal registra sozinho.

Depois de qualquer alteração: `npm run build` e recarregar a extensão em `chrome://extensions`.

> **ID da extensão em dev:** extensão carregada sem compactação tem o ID derivado da pasta. Se a pasta mudar de lugar, o ID muda e o painel deixa de falar com a extensão — abra o painel com `?ext=<novo-id>`. Publicada na Chrome Web Store, o ID é fixo.

## Funcionalidades

- **Login integrado:** captura a sessão do Comunic Chat e o backend devolve o ramal + assinatura do SDK. Nenhuma senha de ramal é digitada.
- **Assinatura com validade:** renovada sozinha 15 min antes de vencer (`chrome.alarms`), sem derrubar chamada em andamento.
- **Transferência:** abas **Teclado** (igual ao discador, com apagar) e **Ramais** (lista da empresa com busca por nome ou número; digitar uma letra já abre a lista). Se o nome digitado bater com um único ramal, Consultar/Transferir usam esse ramal.
- **Em ligação:** a barra de abas some.
- **Visual (0.4.0):** popup 300×468, abas numa doca flutuante com indicador que desliza, onda ao tocar em teclas e botões, listas em cascata, carregamento com linhas-fantasma e telas de chamada animadas (respeita "reduzir movimento" do sistema). Teclado físico: digitar números na aba Teclado vai para o campo; na chamada, com o teclado aberto, manda DTMF.
- **Rediscagem:** **Ligar** (ou Enter) com o campo vazio preenche o último número discado (`lastDialed`, gravado pelo background em toda discagem; sem ele, a última realizada dos Recentes). O segundo toque liga.
- **Janela solta:** o botão ao lado da engrenagem abre a extensão numa janela própria (`popup.html#/solta`) que não fecha sozinha; se já estiver aberta, só foca. A janela da extensão (solta ou da chamada) lembra posição e tamanho (`winBounds`).
- **Presença:** avisa o backend (`POST /v1/presence`) quando o registro muda e a cada minuto (`chrome.alarms`), para o painel mostrar Conectado/Desconectado.
- **Chamadas:** discador, receber (toque suave + notificação do Chrome com Atender/Recusar), mudo, espera, DTMF, transferência cega e assistida (consulta), histórico (CDR do ramal).
- **Interface abre sozinha na chamada:** ao discar pelo click-to-call e ao receber chamada, a extensão aparece já na tela da chamada (recebida: nome do contato, Atender/Recusar). Ordem: se o popup ou a janela da extensão já estão abertos, só foca e mostra a chamada (nunca duplica, via `chrome.runtime.getContexts`); com o Chrome em primeiro plano, abre o popup (`chrome.action.openPopup()`); senão (minimizado, sem foco ou navegador abaixo do 127), abre uma janela própria (`popup.html#/chamada`), que fecha sozinha 3 s depois que a chamada termina. Na chamada recebida a notificação com Atender/Recusar aparece sempre, junto. Sem nome do PBX, o número é procurado nos contatos do Comunic Chat (últimos 8 dígitos).
- **Click-to-call:** em qualquer site (inclusive dentro de iframes), passe o mouse sobre um telefone e clique em **Ligar**; ou selecione o número e use o clique direito → **Ligar para "…" com Comunic.Chat**. Reconhece (X = 0–9, Z = 1–9, com ou sem `-`, `()` e espaços): `XXXXXXXX`, `9XXXXXXXX`, `ZZXXXXXXXX`, `ZZ9XXXXXXXX`, `0ZZXXXXXXXX`, `0ZZ9XXXXXXXX`, `55ZZXXXXXXXX`, `55ZZ9XXXXXXXX`, `+55ZZXXXXXXXX`, `+55ZZ9XXXXXXXX` (disca sem o 0 e sem o 55). Ignora datas, CPF/CNPJ, valores, 0800 e campos de digitação. Disca só com o ramal registrado e sem outra chamada em andamento.
- **Filas:** aba que só aparece para quem é agente de alguma fila do painel. Mostra cada fila (fixo/dinâmico, na fila/fora/pausado, quantos esperando), deixa **entrar/sair** das filas em que a pessoa é agente dinâmico e **pausar/retomar** (com motivo do PBX) em todas as filas de uma vez. Só age no ramal da própria pessoa (`GET/POST /v1/me/queues`); atualiza a cada 10 s com a aba aberta.
- **Contatos:** busca por nome ou número, criar e editar (nome, telefone, e-mail), ligar. Criar/editar abre numa tela por cima da lista (sem rolar a página). No **Histórico**, cada chamada tem **Salvar como contato** (telefone já preenchido; se o número já é contato, abre a edição dele). **Não há remoção** — por regra de negócio e porque a API do Helena não oferece.
- **Ponte com o painel:** o painel de gestão (aberto dentro do Comunic Chat, em iframe) pede a sessão à extensão, então o gestor entra sem colar token. O domínio do painel precisa estar em `externally_connectable`.

## Arquitetura interna

| Peça | Arquivo | Papel |
|---|---|---|
| Service worker | `src/background.ts` | Orquestra tudo: login integrado, notificações, mensagens entre popup e offscreen, contatos via backend, ponte externa com o painel |
| Offscreen document | `src/offscreen.ts` | Roda o SDK do Yeastar (registro SIP, áudio, eventos de chamada) e o toque de chamada recebida (WebAudio). Fica vivo com o popup fechado. |
| Popup | `src/popup/*` | Interface: Teclado, Contatos (contatos do Comunic Chat e ramais da empresa com status), Histórico, telas de chamada e Ajustes de áudio |
| Config de build | `src/shared/config.ts` | `BACKEND_URL` e `BUILD_INFO`, injetados pelo `build.mjs` |
| Áudio | `src/shared/audio.ts` | Ajustes de áudio: microfone, alto-falante, dispositivo e volume do toque |
| Chamadas | `src/call/` | Tela de chamada e lógica de controle usada pelo popup |
| Click-to-call | `src/content/click-to-call.ts` | Content script em todos os sites http/https (exceto `api.wts.chat`/`api.flw.chat`), em todos os frames (`all_frames` + `match_origin_as_fallback`, que cobre iframes `about:blank`/`srcdoc`). Não altera o DOM do app (React): o botão "Ligar" fica numa camada própria (Shadow DOM fechado). Build separado em IIFE |
| Telefones | `src/shared/phone.ts` | Reconhece e normaliza números (DDD + número, sem 55, como a aba Contatos) |
| Microfone | `src/request-mic.*` | Janela visível que pede permissão de microfone (o offscreen não consegue exibir o pedido) |
| Tipos de mensagem | `src/shared/messages.ts` | Contrato entre popup, background e offscreen |

### Mensagens internas
Cada mensagem leva um `target` (`background`, `offscreen` ou `popup`).

| Tipo | De → para | Para quê |
|---|---|---|
| `INIT_SDK` / `INIT` | popup/background → offscreen | Iniciar o SDK com ramal, assinatura e URL do PBX (configuração manual) |
| `RENEW` | background → offscreen | Nova assinatura (login integrado ou renovação): reinicia o SDK agora, ou ao fim da chamada em andamento |
| `CALL`, `CALL_ACTION` | popup → background → offscreen | Discar; atender, recusar, desligar, mudo, espera, DTMF, transferências |
| `STATUS`, `CALL_STATE`, `CALL_EVENT` | offscreen → background → popup | Status de registro e estado da chamada |
| `GET_STATUS`, `GET_HISTORY` | popup → background/offscreen | Estado atual e histórico |
| `REQUEST_MIC` | offscreen → background | Abrir a janela de permissão de microfone |
| `CONTACTS_SEARCH`, `CONTACT_SAVE` | popup → background | Buscar/salvar contatos (o background chama o backend) |
| `GET_REG` | background → offscreen | Status atual do registro (para a presença) |
| `CLICK_TO_CALL` | página → background | Disca o número (valida, confere ramal registrado e se não há chamada); também usado pelo menu de clique direito |
| `DIRECTORY` | popup → background | Ramais da empresa para a transferência (`GET /v1/directory`) |
| `MY_QUEUES` | popup → background | Filas em que o atendente é agente e o estado dele (`GET /v1/me/queues`) |
| `MY_QUEUE_ACTION` | popup → background | Entrar/sair (dinâmico) ou pausar/retomar numa fila (`POST /v1/me/queues/:id`) |
| `POP_OUT` | popup → background | Abre a janela solta da extensão ou foca a que já está aberta |
| `SHOW_CALL` | background → popup | A interface já estava aberta quando chegou click-to-call/chamada: sai dos Ajustes e mostra a chamada |
| `DIALER` | popup → background | Disparador: `GET /v1/me/dialer` (faixa da campanha e número em curso) e `POST /v1/dialer/campaigns/:id/start\|pause` |
| `PANEL_SESSION` (externa) | painel → background | O painel pede uma sessão; o background abre `/v1/panel/session` com a sessão captada |

### O que fica guardado
| Onde | Chave | Conteúdo |
|---|---|---|
| `chrome.storage.local` | `pbxURL`, `extension`, `signature`, `signExpiresAt` | Ramal e assinatura entregues pelo backend e o vencimento dela (epoch, segundos) |
| `chrome.storage.local` | `lastDialed` | Último número discado (rediscagem) |
| `chrome.storage.local` | `winBounds` | Posição e tamanho da janela da extensão (solta ou da chamada) |
| `chrome.storage.session` | `uiWindowId` | Id da janela da extensão aberta agora (para salvar `winBounds`) |
| `chrome.storage.local` | `audio` | Ajustes de áudio (`micId`, `speakerId`, `ringId`, `ringVolume`, `ringEnabled`). O offscreen recebe por `GET_AUDIO`/`AUDIO_SETTINGS` (ele não acessa storage) |
| `chrome.storage.session` (só memória, some ao fechar o navegador) | `helenaToken` | Último token de sessão do Comunic Chat captado |
| `chrome.storage.session` | `panelJwt` | JWT do backend (12 h) usado pela aba Contatos |

### Permissões
- `offscreen`, `storage`, `notifications`, `webRequest`, `alarms` (renovação da assinatura), `contextMenus` ("Ligar para…").
- `content_scripts`: páginas do Comunic Chat (monitor de sessão) e todos os sites http/https, inclusive iframes (click-to-call).
- `host_permissions`: `api.wts.chat` e `api.flw.chat` (para captar a sessão).
- `host_permissions`: `*.wts.chat` e `*.flw.chat` (o `webRequest` do login integrado só enxerga a requisição com permissão para a API **e** para a página do Comunic Chat que a fez), mais o backend e o PBX informados no build (gerados no `dist/manifest.json`). Não há permissão opcional pedida em tempo de execução.
- `externally_connectable`: `localhost`, `127.0.0.1` e `*.comunic.chat` — quem pode pedir sessão à extensão (o painel).

## Navegadores compatíveis
- **Mínimo: Chrome/Edge 116** (`minimum_chrome_version` no manifest), por causa de `chrome.runtime.getContexts`.
- **Popup aberto sozinho: Chrome/Edge 127+.** `chrome.action.openPopup()` chamado pelo service worker só vale para todas as extensões a partir do 127 (do 118 ao 126, só para extensões instaladas por política). Do 116 ao 126 a chamada abre na janela própria da extensão — funciona igual, só não ancora no ícone.
- O manifest (JSON) não aceita comentário: a exigência do 127 fica documentada aqui e no `CHANGELOG.md`.

## Padrão visual
Segue o design do Comunic Chat: fonte Inter, azul de ação `#2563eb`, fundo `#f1f5f9`, botões em pílula, ícones Heroicons de contorno. Janela de 320×420, sem rolagem nas telas de teclado e chamada (Contatos e Histórico rolam).

Armadilha conhecida: no CSS, uma regra com `display` (grid/flex) anula o atributo `hidden`. Por isso existe `[hidden] { display: none !important; }` em `popup.css` — não remova.

## Ícones e marca
- Ícone da extensão: `assets/icon-{16,32,48,128}.png`, gerados a partir do logo Comunic PABX.
- Logo Comunic.Chat: `assets/logo-comunic.svg`.

## ID da extensão
A chave pública em `manifest.json` (`key`) fixa o ID em **`gihpjglehjmbghdfodgoekdpfkigamci`** em qualquer computador. O painel usa esse ID para pedir a sessão à extensão (`EXT_ID` em `comunic-sip-backend/public/painel.html`). Ao publicar na loja, o ID muda; veja `docs/implantacao.md`.
