# API do backend

Base em dev: `http://localhost:8787`. Respostas em JSON. Rotas protegidas exigem `Authorization: Bearer <JWT>` — o JWT é emitido pelo próprio backend (validade **12 h**) nas rotas de sessão abaixo.

Erros seguem o formato `{ "error": "mensagem legível" }`. O backend não devolve tokens nem detalhes internos nas mensagens.

## Público

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | `{ "ok": true }` |
| GET | `/painel` | Página do painel. Responde com `Content-Security-Policy: frame-ancestors …` para só poder ser embutida pelo Comunic Chat (ver `PANEL_FRAME_ANCESTORS`) |
| GET | `/logo-comunic.svg` | Logo usado na tela de conexão do painel |

## Sessão

Nas duas rotas o corpo é `{ "helenaToken": "<sessão do Comunic Chat>" }`. O backend valida a sessão em `GET /core/v1/agent/me` do Helena, aplica o **gate** (empresa cadastrada e `active`) e resolve o papel do usuário.

### `POST /v1/auth/extension` — login integrado da extensão
**200**
```json
{
  "token": "<JWT>",
  "role": "AGENT",
  "user": { "userId": "...", "companyId": "...", "name": "..." },
  "extension": "4004",
  "pbxUrl": "https://pbx.exemplo.com:8088",
  "sign": "<assinatura do Linkus SDK>",
  "signExpiresAt": 1794470400
}
```
`signExpiresAt` é o vencimento da assinatura em epoch (segundos), definido por `SIGN_TTL_SECONDS` (padrão 12 h). A extensão renova antes disso chamando esta mesma rota.

| Código | Quando |
|---|---|
| 400 | `helenaToken` ausente |
| 401 | sessão do Comunic Chat inválida |
| 403 | empresa não habilitada no Comunic.SIP |
| 404 | usuário sem ramal vinculado |
| 500 | empresa sem PBX configurado |
| 502 | falha ao gerar a assinatura no Yeastar |

### `POST /v1/panel/session` — sessão do painel
Mesma validação, sem exigir ramal.
```json
{
  "token": "<JWT>",
  "role": "COMPANY_ADMIN",
  "scope": { "companyId": "...", "partnerId": null, "departmentIds": [] },
  "company": { "id": "...", "name": "..." }
}
```

### `POST /v1/panel/emergency-login` — acesso de emergência
Corpo `{ username, password, code }` (código TOTP de 6 dígitos). **200**: `{ token, role: "SUPER_ADMIN", emergency: true, scope, company }`, JWT de **1 h**.
| Código | Quando |
|---|---|
| 400 | campo faltando |
| 401 | usuário, senha ou código inválidos (mensagem única, de propósito) |
| 423 | conta bloqueada por 15 min após 5 falhas |
| 429 | mais de 10 tentativas do mesmo IP em 15 min |

### `GET /v1/me` (JWT)
Devolve o conteúdo do JWT atual: `{ "user": { ... } }`.

## Painel — ramais (JWT)

Leitura exige `view_extensions` (o escopo filtra: empresa, setor ou só o próprio usuário); alteração exige `manage_extensions`.

SUPER_ADMIN e PARTNER_ADMIN podem passar `companyId` (corpo ou query) para agir em outra empresa do seu escopo; os demais agem só na própria. Fora do escopo → **403**.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/panel/users` | Agentes da empresa (lidos do Helena com o token permanente), o ramal vinculado e `status`: `online` (extensão registrada), `offline` ou `unlinked` (sem ramal), com `lastSeen` (epoch ms do último sinal) |
| GET | `/v1/panel/ranges` | Faixas de ramal da empresa |
| POST | `/v1/panel/extensions` | Vincula `{ helenaUserId, extension, companyId? }`. Se o usuário já tem ramal, troca. **400** se o ramal estiver fora das faixas da empresa. O banco impede o mesmo ramal para dois usuários da empresa |
| DELETE | `/v1/panel/extensions/:helenaUserId` | Desvincula (`?companyId=` opcional) |

Vincular e desvincular gravam `audit_log` (`extension_link` / `extension_unlink`, com autor e payload).

## Filas do próprio atendente — extensão (JWT)

Qualquer usuário autenticado; age **só no ramal vinculado a ele** (nunca recebe outro ramal no pedido).

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/me/queues` | `{ extension, pauseReasons: [{code,reason}], queues: [{ id, number, name, type, loggedIn, paused, pauseReason, pauseAutoSeconds, waiting }] }` — só as filas em que o ramal é agente. **404** sem ramal vinculado. Usa a mesma leitura ao vivo do painel (cache de 3 s por empresa) |
| POST | `/v1/me/queues/:id` | `{ action: login\|logout\|pause\|unpause, reason?, autoSeconds? }` — mesmas regras do painel (entrar/sair só se for dinâmico). Auditoria `queue_agent_<action>` com `self: true` |

## Painel — filas (JWT)

A configuração da fila vive no PBX (lida e alterada pela OpenAPI do Yeastar, com o Client ID/Secret do PBX); o banco guarda só o vínculo empresa → fila (`queue_link`). **O painel não cria filas**: elas são criadas no PBX e trazidas com "Importar do PBX". Número da fila e agentes precisam estar no **bloco de números** da empresa (`extension_range`). Leitura exige `view_queues`; o resto, `manage_queues`. `companyId` funciona como nos ramais.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/panel/queues` | `{ canManage, ranges, extensions: [{number,name}], playlists, items }`. Cada item: `id`, `number`, `name`, `ringStrategy`, `maxWait` (s; 0 = sem limite), `failure` (`{type, target, label, editable}`), `agentTimeout`, `retryTime`, `wrapUpTime`, `maxCalls`, `ringInUse`, `moh`, `announcePosition`, `announceHoldTime`, `announceFreq`, `staticAgents`/`dynamicAgents`/`managers` (`[{number,name}]`, na ordem do PBX). `missing: true` se a fila foi apagada direto no PBX |
| PATCH | `/v1/panel/queues/:id` | Altera só os campos enviados (`name, ringStrategy, maxWait, failure, agentTimeout, retryTime, wrapUpTime, maxCalls, ringInUse, moh, announcePosition, announceHoldTime, announceFreq, staticAgents, dynamicAgents, managers`; listas = números de ramal); lista enviada substitui a atual, na ordem enviada (a habilidade de quem já estava é mantida). O número não muda |
| DELETE | `/v1/panel/queues/:id` | Apaga a fila no PBX e tira do painel. `?keepOnPbx=1` só tira do painel |
| GET | `/v1/panel/queues/live` | Ao vivo (`view_queues`): `{ at, pauseReasons: [{code,reason}], queues }`. Cada fila: `agents` (`number`, `name`, `type` static/dynamic, `loggedIn`, `paused`, `pauseReason`, `pauseAutoSeconds`, `state` idle/in_call/ringing/on_hold/unknown), `waiting` (`callerNumber`, `callerName`, `seconds`), `active` e `ringing` (+ `agentNumber`, `agentName`). Fila que falhou no PBX vem com `error`. Leitura do PBX compartilhada por empresa a cada 3 s |
| GET | `/v1/panel/queues/report?from=AAAA-MM-DD&to=AAAA-MM-DD` | Desempenho por fila no período (`view_queues`, até 92 dias), calculado pelo PBX (`call_report` v1.0, `queueperformance`): `{ from, to, queues: [{ number, name, total, answered, missed, abandoned, answeredRate, missedRate, abandonedRate, avgWaitAnswered, avgWaitAll, maxWait, avgTalk, avgHold }] }` (tempos em segundos). Fila sem chamadas vem zerada. O dia corrente pode vir vazio (o PBX consolida depois). Cache de 60 s por empresa e período |
| POST | `/v1/panel/queues/:id/agents/:number` | `{ action: login\|logout\|pause\|unpause, reason?, autoSeconds? }`. Entrar/sair só para agente **dinâmico** (o PBX ignora fixo); pausar/retomar para fixo e dinâmico. `reason` = código de `pauseReasons` (ex.: `*01`); `autoSeconds` 10–86400 = volta sozinho. O ramal precisa ser agente da fila. Auditoria `queue_agent_<action>` |
| GET | `/v1/panel/queues/unlinked` | `{ items: [{pbxQueueId, number, name}], dialer: [{number, name, extension}] }` — filas do PBX com número no bloco da empresa que ainda não estão no painel (paginando pelo `total_number` do PBX). `dialer` = filas do bloco que ficam de fora por serem do disparador |
| POST | `/v1/panel/queues/import` | `{ pbxQueueId }` — vincula uma fila existente, sem alterar o PBX |

`failure` = `{ type, target }`: `end_call`; `extension` / `ext_vm` (target = número do ramal, no bloco da empresa — o backend troca pelo ID do PBX); `queue` (target = número de outra fila da empresa no painel); `external_num` (target = 8 a 15 dígitos). URA, grupo de toque e fluxo de chamada não são aceitos: o PBX só informa nome + ID deles, sem número, então não dá para garantir que são da empresa. `moh` = `follow_system` (música do sistema), `""` (sem música) ou nome de playlist do PBX. Tempos em segundos; 0 = padrão do PBX. Excluir uma fila que é destino de outra → **409**.

Ramal fixo e dinâmico ao mesmo tempo → **400**. Ramal fora do bloco ou inexistente no PBX → **400**. Erro do PBX → **502** com o código. Auditoria: `queue_update`, `queue_delete`, `queue_unlink`, `queue_import`.

## Painel — empresas e PBX (JWT)

Permissões: `provision_company` (SUPER_ADMIN em todas; PARTNER_ADMIN só nas empresas do seu `partnerId`) e `manage_pbx` (só SUPER_ADMIN). Segredos entram cifrados e **nunca** voltam nas respostas — a API só informa se estão configurados. Toda escrita grava `audit_log`.

| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/v1/panel/pbx` | `provision_company` | PBXs que o chamador pode atribuir (SUPER: todos; PARTNER: os já usados pelas suas empresas). `sdkAccessId` só para SUPER |
| POST | `/v1/panel/pbx` | `manage_pbx` | Cria `{ name, baseUrl, sdkAccessId, sdkAccessKey }`. URL precisa ser `https://`. **Testa as credenciais** (`get_token`) antes de salvar |
| PATCH | `/v1/panel/pbx/:id` | `manage_pbx` | Altera nome; para mudar URL/AccessID é preciso reenviar o `sdkAccessKey` (testado de novo) |
| GET | `/v1/panel/companies` | `provision_company` | Empresas no escopo: PBX, faixas, nº de ramais vinculados, `helenaTokenSet`, `active` |
| POST | `/v1/panel/companies` | `provision_company` | Cria `{ id, name, pbxId, partnerId?, rangeFrom?, rangeTo?, helenaToken?, active? }`. `id` = UUID da conta no Comunic Chat. PARTNER cria sempre com o próprio `partnerId`. **409** se já existe |
| PATCH | `/v1/panel/companies/:id` | `provision_company` | Altera `name`, `active`, `pbxId`. Ninguém desativa a própria empresa |
| PUT | `/v1/panel/companies/:id/helena-token` | `provision_company` | Grava o token permanente `{ token }` depois de testá-lo no Helena |
| POST | `/v1/panel/companies/:id/ranges` | `provision_company` | Adiciona faixa `{ from, to }` |
| DELETE | `/v1/panel/companies/:id/ranges/:rangeId` | `provision_company` | Remove faixa; recusa se houver ramal vinculado que ficaria fora das faixas |

Regras das faixas: só dígitos (2 a 6), início e fim com o mesmo número de dígitos, início ≤ fim, sem sobreposição com outra faixa da mesma empresa nem com faixas de **outras empresas no mesmo PBX**. Não existe exclusão de empresa: desative (`active: false`).

## Contatos (JWT)

Usam o **token permanente da empresa** (gravado com `scripts/set-helena-token.mjs`). Sem ele → **400**.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/contacts?query=` | Busca por nome; com dígitos, busca por telefone. Resposta `{ items: [...] }` |
| POST | `/v1/contacts` | Cria `{ name, phoneNumber, email? }` (nome e telefone obrigatórios) |
| PUT | `/v1/contacts/:id` | Edita os mesmos campos |

Não existe remoção (regra de negócio; a API do Helena também não oferece). Telefone normalizado para `55DDDNUMERO`. Falha no Helena → **502**.

## Diretório de ramais (JWT)

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/directory` | Ramais da **própria empresa** do usuário: `{ items: [{ extension, name, me }] }`, em ordem alfabética. Fonte: vínculos atendente → ramal do Comunic.SIP; nomes vindos do Helena (token permanente, cache de 5 min). Sem token do Helena, devolve "Ramal NNNN" como nome. Usado na transferência da extensão |

## Chamadas e Dashboard (JWT)

Dados coletados do PBX pela OpenAPI (ver `integracoes-helena-yeastar.md`). Filtro por escopo: **self** = só as próprias (dono ou outra ponta de chamada interna) · **department** = atendentes dos meus setores · **company** = a empresa · **all** = master (pode pedir `companyId=*` para incluir chamadas sem empresa identificada). Se a pessoa tem **grupos visíveis** ajustados (`user_visibility`), eles substituem o padrão de self/department/company (as próprias chamadas continuam visíveis).

| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/v1/panel/calls` | `view_cdr` | Lista paginada. Filtros: `from`, `to` (YYYY-MM-DD, fuso do PBX), `type` (`Inbound`/`Outbound`/`Internal`), `status` (`answered`/`missed`), `q` (número ou nome), `userId`, `group` (setor do Comunic Chat), `rec=1` (só com gravação), `page`, `pageSize` (≤100). Cada item traz `hasRecording`; a resposta traz `canPlay` e `canDownload` |
| GET | `/v1/panel/calls/export` | `export_cdr` (+ escopo de `view_cdr`) | CSV com `;` e BOM (abre direto no Excel), até 50 mil linhas. Grava `cdr_export` no `audit_log` |
| GET | `/v1/panel/dashboard` | `view_dashboard` | Filtros `from`, `to`, `group`, `userId`. `kpis` (recebidas, atendidas, perdidas, taxa de atendimento, efetuadas, internas, conversa média/total, espera média), `byDay`, `byHour`, `byUser`, `syncedAt`, `apiConfigured` |
| POST | `/v1/panel/pbx/:id/sync` | `manage_pbx` | Força a coleta agora (chamadas + vínculo das gravações). Auditado |
| GET | `/v1/panel/calls/:id/recording` | `play_recording` (+ `download_recording` com `?download=1`) | Áudio por **proxy autenticado**: o backend confere o escopo, pede a URL ao PBX (`recording/download`, cache de 25 min) e repassa o arquivo. Endereço e token do PBX nunca chegam ao navegador; nada é gravado em disco. Auditoria: `recording_download` sempre; `recording_play` 1× por pessoa/chamada a cada 10 min |
| POST | `/v1/panel/recordings/zip` | `download_recording` | `{ ids: [callId…] }` (até 200, até 1 GB). Cada chamada é conferida no escopo de `download_recording`; as fora do escopo são ignoradas. Devolve um ZIP (sem compressão, áudio já é comprimido) montado em fluxo, com os arquivos `gravacao-AAAAMMDDHHMM-<de>-<para>.<ext>`; se alguma não vier do PBX, entra um `LEIA-ME.txt` listando as que faltaram. Auditoria: `recording_download_zip` com a lista |

O cadastro do PBX (`POST/PATCH /v1/panel/pbx`) aceita `apiClientId` + `apiClientSecret` (Integrations → API), testados antes de salvar e cifrados; o `GET` informa só `apiConfigured`, `cdrSyncedAt` e `cdrSyncError`.

### Transcrição (IA do PBX)

A coleta de CDR também busca, a cada `AI_SYNC_INTERVAL_MIN` (padrão 10 min), a transcrição e o resumo gerados pela IA do PBX (`cdr/aidownload` v2.0 — funciona no firmware 83.25). O arquivo traz todos os clientes do PBX; só ficam os trechos de chamadas já gravadas em `calls`, na tabela `call_transcript` (um registro por trecho/leg). Primeira vez: `CDR_BACKFILL_DAYS`, um dia por vez; depois, as últimas 6 h. O resumo chega em HTML e é guardado como **texto simples**. `AI_SYNC_ENABLED=false` desliga. Falha aqui só vai para o log.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/panel/calls/:id/transcript` | `play_recording` e a chamada no escopo dessa permissão. `{ summary, segments: [{ speaker, agent, number, text, offset (s desde a 1ª fala), duration }] }`. Quem falou: ramal da chamada → `"4001 · Nome"`; outro número → `"Cliente"`. Auditoria `transcript_view` (no máx. 1 por pessoa/chamada a cada 10 min) |

Em `/v1/panel/calls`, cada item ganha `hasTranscript` e o filtro `tr=1` traz só chamadas com transcrição. `GET /v1/panel/calls/:id` devolve uma chamada (`view_cdr`, no escopo) — usado pelo link `/painel#chamada=<id>`.

### Enviar ao CRM (anotação num card do Comunic Chat)

Permissão `send_to_crm` e a chamada no escopo dela. Usa o token da Helena da empresa. Transcrição só vai se a pessoa pode ouvir gravações (`play_recording`); áudio só se pode baixar (`download_recording`).

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/panel/calls/:id/crm` | `{ phone, contact: {id,name}\|null, cards: [{id,key,title,panelTitle,stepTitle,status}], panels: [{id,title,steps:[{id,title}]}], can: {transcript, audio} }`. Contato pelo número externo da chamada (com/sem 55); cards dele em todos os painéis (arquivados de fora) |
| POST | `/v1/panel/calls/:id/crm` | `{ cardId \| newCard: {stepId,title}, details?, transcript?, audio?, link?, note? }` → anotação `POST /crm/v1/panel/card/{id}/note` em texto simples. Card novo leva o contato, se existir. Áudio: link temporário `GET /v1/public/rec/<token>/<arquivo>` (10 min, até 3 downloads, apagado logo após a anotação) que a Helena baixa e copia (`cdn.flw.chat`). Resposta `{ ok, cardId, cardKey, cardTitle, createdCard, audioOk }`. Auditoria `crm_note` |

#### Durante a ligação (extensão)

O atendente vincula a ligação a um card enquanto fala; o backend anota quando a ligação entra no CDR. Tabela `crm_link`: `PENDING` (espera a ligação no CDR) → `NOTED` (anotado; espera a transcrição) → `DONE`, ou `EXPIRED` (não apareceu em 24 h) / `FAILED` / `CANCELED`. Processamento a cada 1 min (`startCrmLinks`); não anota enquanto o vínculo foi alterado há menos de 45 s (observação sendo escrita). A ligação é a do mesmo número externo (últimos 8 dígitos) em curso entre o momento em que a extensão a viu e o vínculo/fim (±90 s), preferindo a do próprio ramal/atendente. Áudio espera até 10 min a gravação aparecer; a transcrição vai numa segunda anotação, esperando até `CRM_TRANSCRIPT_WAIT_MIN` (padrão 180).

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/me/crm` | `{ send, transcript, audio }`: o que a pessoa pode (botão CRM só com `send`) |
| GET | `/v1/me/crm/lookup?phone=` | `send_to_crm`. `{ phone, contact, cards, panels }` do número (mesmo formato do painel). 30/min |
| POST | `/v1/me/crm/links` | `send_to_crm`. `{ phone, direction, elapsedS, endedAgoS?, cardId \| newCard: {stepId,title,contactName?}, note?, transcript?, audio?, details?, link? }`. Card novo é criado na hora (com o contato; `contactName` cria o contato se o número não for contato). `elapsedS`/`endedAgoS`: há quantos segundos a ligação começou/terminou (relativo, sem depender do relógio do PC). Resposta `{ id, status, statusText, cardKey, cardTitle, createdCard, note, opts }`. Auditoria `crm_link`. 20/min |
| GET | `/v1/me/crm/links/:id` | Estado do vínculo (só o próprio) |
| PATCH | `/v1/me/crm/links/:id` | Só em `PENDING`: `{ note?, transcript?, audio?, endedAgoS? }` (a extensão manda `endedAgoS: 0` ao desligar) |
| DELETE | `/v1/me/crm/links/:id` | Só em `PENDING`: desvincula (o card criado continua no CRM) |

`PUBLIC_URL` (opcional) fixa o endereço usado nos links; vazio = deduz do pedido.

## Painel — sessão e acessos (JWT)

| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/v1/panel/me` | qualquer | `{ userId, role, emergency, company, deptIds, permissions }` — permissões **efetivas** (papel + regras) com escopo; o painel usa para mostrar só o que pode |
| GET | `/v1/panel/groups` | qualquer | Setores da empresa no Comunic Chat (`/core/v2/department`, cache de 5 min): `{ items: [{ id, name }] }`. Usado nos filtros |
| GET | `/v1/panel/access` | `manage_access` | `groups` (com nº de pessoas), `profiles` (funções existentes; `admin=true` = regra por função não se aplica), `rules.group` / `rules.profile` (`{ id: { permissão: true/false } }`) e `users` — para cada permissão `on`, `source` (`master` · `role` · `profile` · `group` · `user`), `explicit`, `inherited` (o que valeria sem o ajuste individual) e `locked`; mais `visibility { custom, departmentIds, locked }` |
| PUT | `/v1/panel/access/rule` | `manage_access` | `{ subjectType: 'user'\|'group'\|'profile', subjectId, permission, value: true\|false\|null }` — liga, desliga ou volta a herdar. **403** com o motivo se travado (master, próprio usuário, permissão só do master, outro admin) · **400** em regra de função de administrador · **404** se o alvo não for da empresa. Auditoria: `access_rule_allow` / `access_rule_deny` / `access_rule_inherit` |
| PUT | `/v1/panel/access/visibility/:helenaUserId` | `manage_access` | `{ departmentIds: [..] \| null }` — grupos cujos dados a pessoa enxerga (`null` = padrão). Mesmas travas do ajuste individual. Auditoria: `access_visibility` |

Respostas **403** dizem "você não tem permissão para esta ação" ou "fora do seu escopo".

## Disparador de ligações (JWT)

Ver `docs/disparador-de-ligacoes.md`. Acesso: `run_dialer` (campanhas no próprio ramal, de quem é dono ou criou), `view_dialer` (ver as da empresa), `manage_dialer` (criar/rodar para qualquer atendente da empresa). Campanha de outra pessoa sem acesso responde **404**.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/v1/me/dialer` | Extensão: campanhas no **meu** ramal discando ou pausadas no meio (até 3): `{ items: [{ id, name, running, pausing, phase, message, counts: {total,pending,answered}, current: {phone, name, startedAt, cardKey, cardTitle, linkId} }], canRun }`. `linkId` = vínculo de CRM criado quando o cliente atendeu (a extensão grava a observação nele) |
| GET | `/v1/dialer/options` | `{ can: {run, view, manage, transcript, audio}, me: {userId, extension, status}, agents: [{userId, name, extension, status}] (só com manage), crm: {panels: [{id,title,steps}], error} }` |
| GET | `/v1/dialer/campaigns` | Campanhas: da empresa (view/manage) ou as próprias. `?mine=1` força as próprias. Cada item com `counts` (`total, pending, dialing, answered, noAnswer, error, interrupted`) e `running` |
| POST | `/v1/dialer/campaigns` | `{ name, ownerUserId?, text?, ringSeconds? (10–120, padrão 30), intervalSec? (0–600, 3), hourStart?, hourEnd? ("HH:MM", fuso do PBX), dialPrefix?, crm?: {stepId, transcript?, audio?} \| null }`. `ownerUserId` de outra pessoa exige `manage_dialer`; o dono precisa ter ramal. `text` = lista colada/CSV. Resposta com `added: {added, repeated, ignored}` |
| GET | `/v1/dialer/campaigns/:id` | Campanha + `live` (`running, pausing, phase, message, seconds, current {phone,name,cardKey}, log[]`) + `canWrite` |
| PATCH | `/v1/dialer/campaigns/:id` | Mesmos campos de configuração (parada). **409** se estiver discando |
| DELETE | `/v1/dialer/campaigns/:id` | Exclui a campanha (parada) **só se nenhum número foi discado**; com histórico de ligações responde **409** |
| POST | `/v1/dialer/campaigns/:id/targets` | `{ text }` — acrescenta números (sem repetir; até 5000 por campanha) → `{ added, repeated, ignored }` |
| GET | `/v1/dialer/campaigns/:id/targets` | `?status=PENDING\|ANSWERED\|UNANSWERED\|…&q=&page=&pageSize=` — números com situação, tentativas, última tentativa, conversa (s), card e, para quem atendeu, `call` (a ligação no histórico, no formato de `/v1/panel/calls/:id`, achada pelo número e horário até 10 min; só no escopo de `view_cdr`) para ouvir, baixar, ver a transcrição e anotar no CRM pelas rotas de Chamadas |
| POST | `/v1/dialer/campaigns/:id/start` | Inicia/continua. Confere ramal ainda vinculado, um disparo por ramal, números na fila, API do PBX e, com card, token do Comunic Chat + `send_to_crm` (e `play_recording`/`download_recording` para transcrição/áudio). Quem inicia é o dono das anotações no CRM |
| POST | `/v1/dialer/campaigns/:id/pause` | Para depois da ligação atual (chamada ainda tocando é desligada e o número volta para a fila) |
| POST | `/v1/dialer/campaigns/:id/retry` | "Ligar de novo para quem não atendeu": `NO_ANSWER`, `ERROR`, `INTERRUPTED` → `PENDING` |
| POST | `/v1/dialer/campaigns/:id/clone-unanswered` | `{ name? }` — nova campanha só com quem não atendeu (mesmas configurações) |
| GET | `/v1/dialer/campaigns/:id/export` | CSV (`;`, BOM). `?only=unanswered` = só quem não atendeu. Auditoria `dialer_export` |

Situações do número: `PENDING` (na fila), `DIALING`, `ANSWERED`, `NO_ANSWER` (tempo de toque, ocupado ou recusou), `ERROR` (o PBX recusou / não saiu), `INTERRUPTED` (servidor reiniciou durante a ligação). Auditoria: `dialer_campaign_create/update/delete/start/pause/retry`, `dialer_targets_add`, `dialer_queue_create`.

## Presença (JWT)

| Método | Rota | Descrição |
|---|---|---|
| POST | `/v1/presence` | A extensão informa o próprio status: `{ status: "online" \| "offline" }`. Enviado quando o registro muda e a cada 1 min enquanto registrado. Sem sinal por **2,5 min**, o ramal aparece como desconectado. Guardado em memória (volta em até 1 min após reiniciar o backend) |

## CORS
Só as origens em `ALLOWED_ORIGINS` (separadas por vírgula). Vazio = nega chamadas de outras origens. A extensão não depende de CORS (usa permissão de host) e o painel é servido pelo próprio backend.
