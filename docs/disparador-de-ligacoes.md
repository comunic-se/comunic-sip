# Disparador de ligações

Discador automático dentro do Comunic.SIP: o atendente (ou o gestor por ele) monta uma
**campanha** com uma lista de números (CSV ou colar do Excel), o backend liga um número de
cada vez pelo PBX, entrega no ramal quem atende, **cria um card no painel/etapa do CRM
escolhido para quem atendeu** e gera o relatório de quem atendeu e de quem não atendeu.

Substitui o **Comunic Shot** (`Disparador de ligações/ComunicShot`, Python local).

## Ponto de partida: como o Comunic Shot funciona

- Programa Python num computador da rede do PBX, painel em `localhost:8080`.
- Lista colada ou CSV (tab, `;` ou `,`; nome em qualquer coluna; sem repetidos).
- Um número por vez: espera o ramal ficar livre e o horário permitido, disca com
  `POST call/dial` **tendo como origem uma fila que só tem o ramal do atendente** (pela
  API o PBX não liga de um número externo direto para um ramal; a fila chama o externo e,
  quando ele atende, toca o ramal). Acompanha com `GET call/query` a cada 1 s.
- Atendeu → espera a conversa terminar. Não atendeu no tempo de toque → `call/hangup`.
  Ocupado/recusou → não atendeu. Não saiu → erro (3 erros seguidos param tudo).
- Pausar nunca corta conversa; "Ligar de novo para quem não atendeu"; CSV de resultados.
- **Não cria card no CRM.**
- Riscos: Client Secret e tokens em texto puro em `dados/`, TLS sem verificação, um PC por
  atendente, tokens próprios disputando o limite de 8 do Yeastar com o backend.

## Decisões (02/12/2026)

| Pergunta | Decisão |
|---|---|
| Quem inicia a campanha | **Os dois**: o atendente para o próprio ramal e o gestor para qualquer atendente da empresa |
| Card no CRM | **Só para quem atendeu**, no painel/etapa escolhido na campanha. Número que não é contato vira contato com o nome do CSV |
| Quem não atendeu | **Nova tentativa manual** ("Ligar de novo para quem não atendeu"), com relatório dos não atendidos da campanha (CSV) e "Nova campanha com quem não atendeu" para cadenciar depois |

## Como funciona

1. **Fila do disparador:** na primeira campanha de um ramal o backend cria no PBX uma fila
   "Disparador <ramal>" num número livre do bloco da empresa, só com aquele ramal como
   agente fixo e "encerrar" ao esgotar. Fica em `dialer_queue` (não aparece na tela Filas
   nem no "Importar do PBX").
2. **Motor (backend, `src/dialer.ts`):** um laço por campanha em andamento, com as
   credenciais da OpenAPI já cifradas no cadastro do PBX e o mesmo cache de token do
   backend. Antes de cada número confere:
   - horário da campanha (fuso do PBX);
   - **ramal Conectado** (sinal de presença da extensão) — sem atendente, não liga;
   - ramal livre por dois sinais do PBX — a perna do próprio ramal não está em nenhuma chamada ativa (`call/query?extension=`; uma ligação transferida para outro ramal continua ativa, mas a perna do ramal fica `BYE`)
     e o agente **livre** na fila do disparador (`queue/agent_status`, `call_status = 1`) —, confirmado
     em 2 consultas seguidas. Se o PBX não responder, espera (nunca liga na dúvida).
3. **Discagem:** `call/dial { caller: <fila>, callee: <prefixo+número>, dial_permission: <ramal> }`
   e `call/query` a cada 1 s, com as mesmas regras do Comunic Shot (tempo de toque,
   intervalo, 3 erros seguidos param a campanha, pausar não corta conversa).
   A conversa só é dada como encerrada quando a chamada some **e** o ramal aparece livre em 3
   consultas seguidas: ao passar para a fila/ramal o PBX pode trocar a identificação da chamada, e
   o Comunic Shot/1ª versão daqui concluíam cedo demais (ligava o próximo com o atendente falando,
   visto no teste de 02/12/2026). Atendente ocupado logo depois da discagem também conta como "atendeu".
4. **Atendeu:** acha ou cria o contato, cria o card no painel/etapa escolhido (título
   "<nome ou número> · <campanha>") e um vínculo de CRM (`crm_link`) para o processo que já
   existe anotar no card os dados da chamada, o áudio e a transcrição quando a ligação entra
   no histórico do PBX.
5. **Relatório:** por número — situação, tentativas, horário, duração da conversa, card
   criado, erro — e, para quem atendeu, Transcrição, Ouvir, Baixar e CRM (as ações da tela
   Chamadas, pela ligação achada no histórico). Exporta CSV (todos ou só quem não atendeu).
   O histórico não se apaga: números não são removidos e só se exclui campanha que ainda
   não discou ninguém.
6. **Reinício do servidor:** campanhas em andamento continuam sozinhas; o número que estava
   sendo discado vira "Interrompido" (não é religado sozinho, para não ligar duas vezes).

## Situações de cada número

| Situação | Quando |
|---|---|
| Na fila (`PENDING`) | ainda não discado, ou recolocado para nova tentativa |
| Discando (`DIALING`) | chamada em curso |
| Atendeu (`ANSWERED`) | cliente atendeu e a chamada foi para o ramal |
| Não atendeu (`NO_ANSWER`) | tempo de toque esgotado, ocupado ou recusou |
| Erro (`ERROR`) | o PBX recusou ou a ligação não saiu |
| Interrompido (`INTERRUPTED`) | o servidor reiniciou durante a chamada |

"Ligar de novo para quem não atendeu" recoloca `NO_ANSWER`, `ERROR` e `INTERRUPTED`.

## Permissões

| Permissão | Padrão | Uso |
|---|---|---|
| `run_dialer` | Atendente, Supervisor e Admin: ligado | Criar e rodar campanhas **no próprio ramal** |
| `view_dialer` | Admin e Administrador (visualizador): empresa | Ver campanhas e relatórios de todos da empresa |
| `manage_dialer` | Admin: empresa | Criar, rodar, pausar e excluir campanhas de qualquer atendente |

Criar card exige que a empresa tenha o token permanente do Comunic Chat. Auditoria:
`dialer_campaign_create/update/delete/start/pause/retry`, `dialer_targets_add`,
`dialer_export`.

## Fases

1. **Backend + painel** (este passo): campanhas, motor, card no CRM para quem atendeu,
   relatório e exportação, tela "Disparador" no painel.
2. **Extensão** (feito, 0.2.11): faixa com a campanha e Pausar/Continuar; a chamada do disparador
   aparece como "Disparador · campanha" com o nome da lista; o CRM abre sozinho no card criado
   (o vínculo de CRM nasce quando o cliente atende) e a observação salva sozinha. Rota
   `GET /v1/me/dialer` (campanhas no meu ramal e o número em curso).
3. **Extras:** agendamento, lista a partir de contatos do Comunic Chat por etiqueta,
   eventos do PBX em tempo real no lugar da consulta a cada 1 s.

## Testar no PBX antes de liberar

- [ ] `call/dial` com origem na fila do disparador e `dial_permission` = ramal (rota de saída e prefixo).
- [ ] Como a chamada aparece no CDR (direção, `call_from` = fila?) e se a anotação do card encontra a chamada.
- [ ] Caixa postal da operadora conta como "atendeu" (limitação do PBX, igual ao Comunic Shot).
- [ ] Vários atendentes com campanhas ao mesmo tempo (consulta a cada 1 s por campanha).

## Ligações ativas: cuidados legais

Validar com o jurídico antes de usar em telemarketing: lista "Não Me Perturbe", prefixo
0303 da Anatel para telemarketing ativo e horários permitidos por lei estadual. O
disparador respeita a janela de horário da campanha e nunca liga sem atendente conectado.
Os números da campanha são dados pessoais: exclua campanhas que não são mais necessárias.
