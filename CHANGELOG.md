# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/).

## [Não lançado]

### Adicionado
- **Painel: enviar chamada ao CRM.** Em Chamadas, o botão **CRM** acha o contato pelo número, lista os cards dele (código, painel, etapa) e anota a chamada no card escolhido — ou cria um card novo no painel/etapa escolhido, já com o contato. A anotação leva, à escolha: dados da chamada, resumo e transcrição, áudio anexado (copiado pelo Comunic Chat via link temporário de 10 min) e link "Abrir no painel" (`/painel#chamada=<id>`), mais uma observação. Permissão nova `send_to_crm` (atendente: as próprias chamadas; supervisor: do grupo; admin: da empresa); transcrição exige ouvir gravações e áudio exige baixar. Auditoria `crm_note`. Variável opcional `PUBLIC_URL`.
- **Painel: transcrição das chamadas.** Em Chamadas, o botão **Transcrição** abre o resumo e a conversa transcritos pela IA do PBX (quem falou — ramal/atendente ou cliente — e em que momento), com "Copiar texto" e "Ouvir gravação". Filtro "Só com transcrição". O backend coleta as transcrições a cada 10 min (`cdr/aidownload`), guarda só as das empresas cadastradas e converte o resumo (HTML do PBX) em texto. Quem vê: quem pode ouvir gravações. Migration `20261202120000_call_transcripts`.
- **Extensão: aba Filas** (0.2.7). Aparece só para quem é agente de alguma fila. Mostra cada fila com o estado da pessoa (fixo/dinâmico, na fila, fora, pausado com motivo) e quantos estão esperando. Botão Entrar/Sair nas filas em que a pessoa é agente dinâmico; Pausar (com motivo do PBX) e Retomar valem para todas as filas de uma vez. Só mexe no próprio ramal (rotas novas `GET/POST /v1/me/queues`, auditadas).
- **Extensão: interface abre sozinha no click-to-call e na chamada recebida** (0.2.6). Ao discar pelo botão "Ligar" ou pelo clique direito, e ao receber chamada, a extensão aparece já na tela da chamada. Se já está aberta (popup ou janela), só foca e mostra a chamada, sem duplicar. Com o Chrome em primeiro plano abre o popup; minimizado/sem foco abre uma janela própria (380×600) que fecha sozinha 3 s após a chamada terminar. A notificação com Atender/Recusar passa a aparecer sempre na chamada recebida (antes sumia com o Chrome em foco). Sem nome vindo do PBX, quem liga é procurado nos contatos do Comunic Chat. Popup automático exige Chrome/Edge 127+; do 116 ao 126 usa a janela.
- **Painel: relatórios de fila.** Aba "Relatórios" na tela Filas: por fila e no total do período (ontem, 7/30 dias, este mês ou datas livres): recebidas, atendidas, perdidas e abandonadas com %, espera média, maior espera e conversa média, calculados pelo próprio PBX (`call_report` v1.0). Nova rota `GET /v1/panel/queues/report`.
- **Painel: Filas ao vivo.** Aba "Ao vivo" na tela Filas, atualizada a cada 5 s: chamadas esperando (com a maior espera), em atendimento e tocando, agentes livres e o estado de cada agente (livre, em ligação, tocando, em espera, pausado com motivo, fora da fila). Com `manage_queues`: entrar/sair da fila (agente dinâmico) e pausar/retomar com motivo do PBX e volta automática opcional, tudo auditado.
- **Painel: Filas — destino e opções (fase 2).** Escolha do que acontece quando a espera acaba ou não há agentes: encerrar, ramal, correio de voz do ramal, outra fila da empresa ou número externo (destinos configurados direto no PBX, como URA e fluxo, aparecem e são mantidos). Tempo tocando cada agente, pausa antes do próximo, descanso após atender, máximo de pessoas esperando, tocar para quem está em ligação, música de espera e anúncios de posição/tempo estimado. Coluna "Ao esgotar" na lista. Não deixa excluir uma fila que é destino de outra.
- **Painel: Filas.** Nova tela para criar, editar e excluir filas do PBX: número (no bloco da empresa), nome, estratégia de toque (Tocar todos, Em ordem, Rodízio…), espera máxima, agentes fixos com ordem, agentes dinâmicos e gerentes. **Importar do PBX** traz filas que já existem no bloco. Se o número já é usado no PBX, a mensagem diz por quem (ramal, fila, fluxo de chamada…). Permissões novas `view_queues` e `manage_queues`, ajustáveis por usuário/grupo/função. Migration `20261201120000_queues`.
- **Extensão: chamada recebida aparece na tela.** Com o Chrome em primeiro plano, a extensão abre sozinha já tocando (sem notificação). Com o Chrome atrás de outra janela, minimizado ou sem foco, aparece a notificação do Chrome com o logo do Comunic.Chat, nome/número e Atender/Recusar. Clicar num botão executa a ação, some com a notificação e traz o Chrome para a frente com a extensão aberta (se o Chrome não permitir abrir o popup, abre uma janelinha da extensão). Clicar no corpo da notificação só abre a extensão. Durante a chamada, o aviso "Em conversa / Desligar" só aparece se o Chrome não estiver na frente.
- **Extensão: busca na transferência pelas duas abas.** Digitando nome ou número, a aba **Teclado** mostra os ramais encontrados numa linha acima do teclado (que encolhe para o Desligar continuar à vista), e a aba **Ramais** filtra a lista — sem pular de aba. Busca ignora acento e maiúscula, e quem começa com o que foi digitado aparece primeiro. Apagar pelo botão também atualiza a busca.
- **Extensão: toque de telefone de verdade.** O "plim-plom" (que parecia notificação) virou um toque de telefone em loop até atender/recusar, com 6 opções em Ajustes → Som do toque (Campainha de telefone — padrão —, Clássico Brasil, Toque duplo, Americano, Digital/PABX e Suave); escolher já toca uma amostra. Volume muda na hora, inclusive tocando. A notificação da chamada não toca mais o som do sistema por cima.
- **Painel: Chamadas com gravações.** A tela Gravações saiu; em Chamadas cada linha com gravação tem **Ouvir** e **Baixar**, e dá para marcar várias (a seleção vale entre páginas) e **baixar em ZIP** (até 200 por vez, montado em fluxo, auditado como `recording_download_zip`). Novo filtro "Só com gravação".
- **Painel: filtros por grupo** (setores do Comunic Chat) em Chamadas, Dashboard e Ramais, e por atendente em Chamadas e Dashboard; em Ramais também por função e status. Nova rota `GET /v1/panel/groups`.
- **Painel: acessos por usuário, grupo e função** (o mais específico vence: usuário > grupo > função > papel) e **grupos visíveis por pessoa**. Tudo na tela Ramais: abas Usuários | Grupos | Funções; em "Configurar", a pessoa recebe ramal (lista dos livres da faixa), acessos e grupos visíveis. A tela Acessos saiu. Migration `20261116150000_access_rules` (os ajustes por pessoa existentes viram regras de usuário; `permission_grant` é removida).
- **Extensão: ENTER liga.** Digitou o número no teclado, Enter disca (com o foco no campo ou numa tecla). Sem ramal conectado, avisa em vez de discar.
- **Extensão: visual do Comunic Chat** (medido em comunic.flw.chat): cabeçalho branco com o logo e pílula de status ("Ramal 201 · Disponível"), faixa azul de aviso no padrão "Ative as notificações na web" para desconexão/falha, área cinza `#f1f5f9`, abas com destaque cinza no item ativo, segmentos como "Novos/Meus", campos contornados de 6px e botões pílula.
- **Extensão: ajustes de áudio.** A engrenagem permite escolher o microfone (vale na próxima chamada), o alto-falante da voz da chamada e o dispositivo do toque (esses dois mudam na hora). Também dá para ajustar o volume do toque, ligar ou desligar o toque, testar o som e medir o nível do microfone. Se um dispositivo é desconectado, a extensão volta sozinha ao padrão do sistema.
- **Extensão: ramais da organização na aba Contatos** (alternância Contatos / Ramais), com busca por nome ou número, status Conectado/Desconectado e botão de ligar. O `/v1/directory` passa a devolver o `status` de presença.
- **Deploy em VM dedicada:**
  - Caddy com HTTPS automático, inclusive certificado de IP (`docker-compose.caddy.yml`, `deploy/Caddyfile`);
  - `scripts/preparar-vm.sh` (Docker, firewall, fail2ban, atualizações automáticas);
  - `scripts/gerar-env.sh` (segredos novos);
  - `scripts/primeiro-acesso.mjs` (PBX e empresa num banco novo, com segredos digitados sem eco e testados no PBX).

### Alterado
- **Extensão: Transferir só com a chamada atendida.** O botão fica desabilitado enquanto chama/toca e o painel de transferência fecha se a chamada ainda não foi atendida.
- **Extensão: Ajustes sem barra de abas.** Em Ajustes a barra inferior some; a engrenagem fica destacada e vira "Fechar ajustes".
- **Extensão: novo ícone** — o balão do "C" do logo Comunic Chat (16/32/48/128 e 512 para a loja).
- **Extensão com ID fixo** (`gihpjglehjmbghdfodgoekdpfkigamci`, pela `key` no manifest) e painel apontando para ele. Novos `npm run pack` (zip para instalação manual) e `npm run pack:store` (zip sem `key` para a loja).
- **Extensão sem configuração de conectividade:** backend e PBX são definidos no build (`npm run build:prod` ou `--backend`/`--pbx`) e entram como permissões fixas no manifest gerado. Saíram a URL do backend, o "Ativar login integrado" e o modo manual (PBX/ramal/assinatura digitados), além da mensagem `INIT_SDK`.
- **Segurança para produção:** extensão só entrega sessão à origem exata do backend; limite de requisições (geral e apertado em login, emergência, presença, exportação, sincronizar) com chave por sessão; cabeçalhos de segurança e CSP do painel; backup cifrado do banco com rotação e restauração/teste em banco temporário (`scripts/backup.sh`, `scripts/restaurar.sh`).
- **Click-to-call no Comunic Chat:** botão "Ligar" ao passar o mouse sobre um telefone (sem alterar o DOM do app) e menu de clique direito "Ligar para…"; reconhecimento de telefones brasileiros com recusa de datas, CPF/CNPJ e valores; só disca com ramal registrado e sem chamada em andamento.
- **Gravações no painel:** lista com filtros, player no rodapé e botão de ouvir também em Chamadas; áudio por proxy autenticado (nada armazenado), permissão separada para **baixar** (`download_recording`), auditoria de cada escuta/download. Gravações ligadas às chamadas pelo `uid` do CDR. Migration `20261112170000_recordings`.
- **Chamadas e Dashboard no painel:** coleta periódica do CDR pela OpenAPI do Yeastar (Client ID/Secret no cadastro do PBX, cifrados), associação de cada chamada à empresa (faixa ou DID) e ao atendente; lista com filtros, exportação CSV auditada, indicadores, gráficos por dia/hora e ranking por atendente, tudo respeitando o escopo de cada pessoa. Migration `20261112150000_cdr_sync`.
- **Granulação total de acessos:** interruptor por pessoa e permissão para todos os usuários (inclusive retirar o que o papel daria), "Conceder acessos" ajustável só pelo master, master intocável, migration `20261112140000_permission_deny`.
- **Mínimo privilégio no painel:** Super Administrador do Comunic Chat altera; Administrador só visualiza; Atendente vê só o próprio. Novo papel `COMPANY_VIEWER`, permissões `view_extensions` e `manage_access`, módulo **Acessos** para conceder/revogar permissões extras (sem autoelevação, valendo na hora, auditado) e `GET /v1/panel/me` com as permissões efetivas. Script `papel-plataforma.mjs`; o seed não concede mais SUPER_ADMIN.
- **Status do ramal no painel:** Conectado / Desconectado / Desvinculado, com base no sinal de presença da extensão (`POST /v1/presence`, a cada minuto); a coluna atualiza sozinha a cada 30 s.
- **Acesso de emergência ao painel:** SUPER_ADMIN com usuário + senha (Argon2id) + código do autenticador (TOTP), criado só por script (`scripts/admin-emergencia.mjs`); bloqueio após 5 falhas, limite por IP, sessão de 1 h e auditoria. Substitui a entrada manual por token.
- **Transferência com diretório de ramais:** aba "Ramais" com os atendentes da empresa (nome + ramal), busca por nome ou número; teclado completo com apagar na aba "Teclado". Nova rota `GET /v1/directory`.
- **Discador:** botão de apagar (clique apaga um dígito, segurar limpa tudo); barra de abas oculta durante a ligação.
- **Módulo Empresas no painel:** cadastrar e editar empresas, PBXs (só SUPER_ADMIN), faixas de ramal e token do Helena; ativar/desativar. Credenciais testadas antes de salvar, segredos cifrados, faixas sem sobreposição no mesmo PBX, auditoria de tudo. Substitui os scripts de seed no dia a dia.
- **Backend multi-tenant** (Fastify 5 + Prisma 6 + Postgres 16): empresas, PBX, faixas de ramal, vínculos, papéis e auditoria.
- **Login integrado:** a extensão capta a sessão do Comunic Chat; o backend valida no Helena, aplica o gate de empresa e devolve ramal + assinatura do SDK.
- **RBAC multinível:** SUPER_ADMIN, PARTNER_ADMIN, COMPANY_ADMIN, SUPERVISOR, AGENT com escopos all/partner/company/department/self.
- **Painel de gestão** (`/painel`) com login pela extensão e módulo Ramais (vincular/desvincular), feito para abrir dentro do Comunic Chat (menu "Página interna"); só pode ser embutido pelos domínios do Comunic Chat (`frame-ancestors`).
- **Contatos na extensão:** buscar, criar e editar (nome, telefone, e-mail) via backend com token permanente da empresa.
- Toque de chamada recebida e notificação com Atender/Recusar.
- Segredos cifrados com AES-256-GCM; cache de token OpenAPI do Yeastar com refresh.
- Documentação em `docs/`.

### Alterado
- **Assinatura do ramal com validade** (`SIGN_TTL_SECONDS`, padrão 12 h) em vez de nunca expirar; a extensão renova sozinha 15 min antes e, se houver chamada, aplica só ao fim dela. O backend recusa gerar assinatura sem vencimento.
- **Docker (opção A):** compose de produção sem Caddy, Postgres sem porta publicada, API só em `127.0.0.1`, limites de memória e senha do banco obrigatória; `docker-compose.dev.yml` para o Postgres de dev e `docker-compose.proxy.yml` para proxy em container. `Dockerfile` gera o client do Prisma, inclui painel e scripts, roda como usuário `node`, tem healthcheck e aplica as migrations ao subir.
- Extensão renomeada para **Comunic.Chat**, com ícones e logo oficiais.
- Popup redesenhado no padrão visual do Comunic Chat (320×420, sem rolagem no teclado e nas telas de chamada).
- Postgres de dev na porta `5433` (a 5432 costuma estar ocupada).

### Removido
- `Caddyfile` e o serviço `caddy` (o TLS fica no proxy existente do host).
- Rota de depuração `/v1/sip/signature` e o mapeamento fixo de ramais por variável de ambiente.

### Corrigido
- **Extensão: toque parava depois do primeiro ciclo** com o Chrome em segundo plano. Agora cada ciclo do toque é disparado pelo relógio de áudio (não por timer, que o Chrome atrasa em segundo plano), confere se o áudio está rodando e religa se o Chrome/Windows o suspendeu. Toca até atender, recusar, a chamada cair ou ser encerrada. O console do offscreen registra `toque: ciclo N` e `toque: parou após N ciclo(s)` para diagnóstico.
- **Extensão desconectava sozinha.** O token da sessão do Comunic Chat vale ~1 h e a extensão só o captava quando via uma requisição; renovações e reconexões usavam token vencido e o ramal ficava fora. Agora:
  - um monitor nas abas do Comunic Chat (`session-watch.js`) lê o token vigente da própria página e avisa a extensão (e é injetado nas abas já abertas ao instalar/atualizar);
  - um watchdog a cada minuto confere o registro e reconecta sozinho (sem derrubar chamada, com intervalo crescente entre falhas para respeitar o limite do login);
  - se o backend recusa o token, a extensão busca o atual na aba e tenta de novo;
  - o popup mostra o estado real do ramal e da chamada mesmo depois de o Chrome suspender o processo de fundo.
- Coleta de chamadas: parava após ~3 h de histórico em PBX movimentado (páginas sobrepostas); agora usa marcador de horário. DID lido do campo `did`. Datas em texto no padrão DD/MM.
- Coleta gravava chamadas de outros clientes do mesmo PBX; agora só de empresas cadastradas, e a migration `20261112160000_cdr_cursor` apaga as que entraram.
- "Sair" da sessão de emergência entrava de novo sozinho pela extensão.
- Aviso de sessão de emergência aparecia em sessão normal (`display:flex` anulava `hidden`).
- Perfil "Administrador" do Comunic Chat ganhava poder de alteração (qualquer perfil com "ADMIN" virava admin).
- Telefone vazio nos contatos (diferença de caixa `phoneNumber`/`phonenumber` no Helena).
- Busca de contatos ignorada (`textFilter` não funciona; usar `name`/`phoneNumber`).
- Elementos com `hidden` aparecendo no popup (CSS `display` sobrescrevendo).
