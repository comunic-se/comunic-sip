# Painel de gestão e controle de acesso (RBAC)

## Como o painel é exibido
O painel abre **dentro do Comunic Chat**, como menu personalizado do tipo **Página interna** (iframe). Por isso ele não tem barra de topo, logo, nome da empresa, papel, avatar nem botão "Sair" — o Comunic Chat já mostra tudo isso. O painel exibe só o menu dos módulos e o conteúdo.

### Cadastro do menu no Comunic Chat
Em Ajustes → menus personalizados → **Novo menu personalizado**:

| Campo | Valor |
|---|---|
| Nome | ex.: `Telefonia` |
| Ícone | à escolha |
| Comportamento | **Página interna** |
| Permissões | Super Administrador e Administrador (quem gerencia ramais). Atendentes só quando houver módulos para eles |
| Categoria | Admin (ou Ajustes) |
| URL | `https://<backend>/painel` |
| Parâmetros | opcionais (Id do usuário / Id da conta) — ver abaixo |
| Contas | as empresas habilitadas no Comunic.SIP |

**As permissões do menu só escondem o item.** Quem decide o que cada pessoa vê e altera é o backend, pelo papel. Abrir a URL direto não dá mais acesso do que o papel permite.

**Parâmetros de URL (Id do usuário / Id da conta) não autenticam ninguém** — qualquer um pode alterá-los. Se usados, servem só para conferir que batem com a sessão; a identidade vem sempre da sessão captada pela extensão.

### Login
O painel pede a sessão à extensão Comunic.Chat (mensagem externa `PANEL_SESSION`), que chama `POST /v1/panel/session`. Nada é digitado ou colado. Requisitos: extensão instalada e o domínio do painel em `externally_connectable` do manifest (hoje `localhost`, `127.0.0.1` e `*.comunic.chat`). Em dev, se o ID da extensão mudou: `/painel?ext=<id>`.

Se a sessão expirar (401), o painel volta à tela de conexão e tenta de novo pela extensão.

**Acesso de emergência:** sem Comunic Chat/extensão, um SUPER_ADMIN entra com usuário + senha + código do autenticador (seção "Acesso de emergência" em `seguranca.md`). Sessão de 1 h, **presa à aba** onde foi aberta (não vaza para outras abas e some ao fechar), com aviso amarelo e botão Sair. Depois de Sair, o painel não entra sozinho pela extensão até você clicar em "Entrar pela extensão". A antiga entrada manual por token (dev) foi removida.

### Embutir só no Comunic Chat
A rota `/painel` envia `Content-Security-Policy: frame-ancestors 'self' https://*.wts.chat https://*.flw.chat`. Outro site que tente embutir o painel é bloqueado pelo navegador. Para whitelabel em outro domínio, ajuste `PANEL_FRAME_ANCESTORS`.

## Princípio: mínimo privilégio
Ninguém recebe mais acesso do que o necessário. O **papel** dá o básico; qualquer coisa além disso é uma **permissão extra concedida explicitamente**, com autor e data, e registrada na auditoria. O backend valida toda ação — esconder botões no painel é só conveniência.

## Papéis
| Papel | Como é atribuído | O que pode por padrão |
|---|---|---|
| SUPER_ADMIN | **Acesso de emergência** (senha + TOTP) ou `platform_role` cadastrado por script (`scripts/papel-plataforma.mjs`). Nunca automático | Tudo, em todas as empresas |
| PARTNER_ADMIN | `platform_role` com `partnerId` (script) | Tudo nas empresas do parceiro |
| COMPANY_ADMIN | Perfil **Super Administrador** no Comunic Chat | Alterar ramais e **conceder permissões** na própria empresa; ver tudo da empresa |
| COMPANY_VIEWER | Perfil **Administrador** no Comunic Chat | **Só visualizar** ramais, dashboard e chamadas da empresa |
| SUPERVISOR | `role_override` | Ver dados do(s) próprio(s) setor(es) |
| AGENT | Perfil **Atendente** / **Atendente restrito** (padrão) | Ver só o **próprio** ramal, chamadas e gravações |

Resolução (`resolveScope` em `src/rbac.ts`): `platform_role` > `role_override` > perfil do Comunic Chat. O papel é calculado a cada login; mudanças de perfil no Comunic Chat valem no próximo login (sessão máx. 12 h). Já a remoção de papel de plataforma, a desativação da empresa ou da conta de emergência e qualquer ajuste em Acessos valem **na hora**: o backend revalida a sessão no banco a cada pedido.

## Matriz (papel → escopo)
Escopos: `all` > `partner` > `company` > `department` > `self`. "—" = sem acesso.

| Permissão | SUPER | PARTNER | COMPANY_ADMIN | COMPANY_VIEWER | SUPERVISOR | AGENT |
|---|---|---|---|---|---|---|
| `provision_company` | all | partner | — | — | — | — |
| `manage_pbx` | all | — | — | — | — | — |
| `manage_branding` / `manage_roles` | all | partner | — | — | — | — |
| `manage_access` (conceder permissões) | all | partner | company | — | — | — |
| `view_extensions` | all | partner | company | company | department | self |
| `manage_extensions` | all | partner | company | — | — | — |
| `view_queues` | all | partner | company | company | department | — |
| `manage_queues` (criar, alterar, excluir, importar) | all | partner | company | — | — | — |
| `view_dashboard` | all | partner | company | company | department | self |
| `view_cdr` | all | partner | company | company | department | self |
| `export_cdr` | all | partner | company | — | — | — |
| `play_recording` (ouvir) | all | partner | company | — | department | self |
| `download_recording` (baixar) | all | partner | company | — | — | — |
| `send_to_crm` (anotar chamada num card) | all | partner | company | — | department | self |
| `run_dialer` (disparador no próprio ramal) | all | partner | company | — | self | self |
| `view_dialer` (ver campanhas da empresa) | all | partner | company | company | — | — |
| `manage_dialer` (campanhas de qualquer atendente) | all | partner | company | — | — | — |

Fonte de verdade: `MATRIX` em `src/rbac.ts`.

## Funcionalidades por empresa (o que a empresa contratou)
Antes de qualquer permissão, cada recurso precisa estar **habilitado para a empresa**. Só o master liga e desliga, em Empresas → **Funcionalidades** (interruptor por recurso). Desabilitado lá, ninguém da empresa usa, seja qual for o papel ou o ajuste individual — e o backend recusa (403) na hora, inclusive nas rotas da extensão.

| Funcionalidade | Depende de | Permissões que ela libera |
|---|---|---|
| Filas | — | `view_queues`, `manage_queues` |
| Filas ao vivo | Filas | `view_queue_live`, `pause_queue_agents` |
| Relatórios de filas | Filas | `view_queue_reports` |
| Dashboard | — | `view_dashboard` |
| Dashboard por atendente | Dashboard | `view_dashboard_agents` |
| Histórico de chamadas | — | `view_cdr` |
| Exportar chamadas (CSV) | Histórico | `export_cdr` |
| Ouvir gravações | — | `play_recording` |
| Baixar gravações | — | `download_recording` |
| Baixar várias em ZIP | Baixar gravações | `download_zip` |
| Transcrição e resumo da IA | Ouvir gravações | `view_transcript` |
| Vínculo ao CRM | — | `send_to_crm` |
| Disparador de ligações | — | `run_dialer`, `view_dialer`, `manage_dialer` |
| Relatórios do disparador | Disparador | `export_dialer` |

Ramais e Acessos são o núcleo e não se desligam. Guardado em `company.features` (JSON); chave ausente = habilitada, então empresas antigas continuam com tudo. Fonte de verdade: `FEATURES` / `FEATURE_OF` em `src/rbac.ts`. Ordem da decisão: **empresa → dependência → ajuste da pessoa → papel**. O master não é limitado pelas funcionalidades da própria empresa.

## Permissões finas (03/12/2026)
Cada pedaço do painel tem a sua permissão. As novas nascem com o mesmo padrão da "mãe" em cada papel (ninguém ganhou nem perdeu nada com a divisão) e só valem se a mãe valer:

| Permissão | Depende de | Onde aparece |
|---|---|---|
| `view_queue_live` | `view_queues` | Filas → Ao vivo |
| `pause_queue_agents` | `view_queue_live` | Ao vivo → Entrar/Sair/Pausar/Retomar (antes exigia `manage_queues`) |
| `view_queue_reports` | `view_queues` | Filas → Relatórios |
| `manage_queues` | `view_queues` | Editar, importar e excluir filas |
| `manage_extensions` | `view_extensions` | Vincular/desvincular ramal |
| `view_dashboard_agents` | `view_dashboard` | Tabela "Por atendente" |
| `view_transcript` | `play_recording` | Transcrição no painel, no CRM e no disparador (antes vinha com `play_recording`) |
| `download_zip` | `download_recording` | Seleção e "Baixar ZIP" |
| `export_dialer` | — | Relatório (CSV) das campanhas |

Desligar a mãe desliga as filhas sem apagar o ajuste delas: religando, voltam como estavam. Fonte: `REQUIRES` em `src/rbac.ts`.

## Interface: interruptor e esmaecido
- Todo liga/desliga é um **interruptor**: azul com bolinha branca = habilitado; cinza = desabilitado. Acabaram os seletores "Ligado/Desligado".
- **Nada some**: o que não está habilitado aparece **esmaecido** (cinza, semitransparente). O clique só mostra o motivo: *"Recurso não habilitado para a sua empresa"* (funcionalidade) ou *"Não habilitado para o seu usuário"* (permissão).
- Módulo inteiro sem acesso: o item do menu fica esmaecido com cadeado e abre uma tela explicando o módulo e o que ele oferece. Exceção: **Empresas** (gestão da plataforma) só aparece para o master.
- Na tela de acessos da pessoa, as permissões ficam agrupadas por módulo; as filhas aparecem recuadas, com "Depende de: …" quando a mãe está desligada e "Não habilitado para a empresa" quando a empresa não contratou. Ponto azul + "voltar ao padrão da função" = ajuste individual.

## Acessos por usuário (tela Ramais)
Fica na tela **Ramais**, no botão **Configurar** de cada pessoa: ramal, acessos e grupos visíveis. Os acessos são ajustados **só por usuário**: cada permissão é um **interruptor** (azul = habilitado, cinza = desabilitado) mostrando o que vale agora, vindo do papel ou de um ajuste já feito. Mudar grava o ajuste da pessoa. **Desabilitado tira a permissão por completo**, inclusive sobre as próprias chamadas (ex.: atendente com "Ver chamadas" desabilitado não vê nem as dele; com "Enviar ao CRM" desabilitado, o botão CRM fica esmaecido).

`usuário  >  papel`

- As abas **Grupos** e **Funções** (regras por setor e por perfil do Comunic Chat) foram retiradas em 03/12/2026. As regras gravadas antes continuam na tabela `access_rule`, mas o backend as ignora, e a rota de acessos aceita só `subjectType: "user"`.
- Administradores da empresa só são ajustados pelo master.
- **Acesso total (master):** no "Configurar" da pessoa, só quem é SUPER_ADMIN (ex.: login de emergência) vê a opção. Ligar dá o papel de plataforma SUPER_ADMIN (tudo, em todas as empresas) com o ID que o próprio Comunic Chat informa; vale no próximo login da pessoa. Rota `PUT /v1/panel/access/master/:userId { on }`, auditada (`platform_role_add`/`platform_role_remove`). O script `papel-plataforma.mjs` continua valendo.

**Grupos visíveis** (tabela `user_visibility`): de quais grupos a pessoa vê chamadas, gravações e dashboard. Padrão = os grupos dela no Comunic Chat (setor) ou a empresa toda (quem tem escopo empresa). Ajustado, substitui o padrão (ex.: supervisora do Comercial vê Comercial + Financeiro). As próprias chamadas aparecem sempre.

Permissões ajustáveis: todas as de `GRANTABLE` em `src/rbac.ts` (ramais, filas e suas abas, dashboard e tabela por atendente, chamadas, exportar, ouvir, transcrição, baixar, ZIP, CRM, disparador e relatórios dele) e **conceder acessos** — todas com escopo da empresa, e só se a empresa tiver a funcionalidade.

Regras de segurança:
| Regra | Por quê |
|---|---|
| **Master** (SUPER_ADMIN; PARTNER_ADMIN no seu parceiro; acesso de emergência) tem tudo e **não pode ser restringido** | É o dono da plataforma e a saída de emergência |
| **Ninguém altera os próprios acessos** nem a própria visibilidade | Sem autoelevação |
| "Conceder acessos" (em qualquer nível) e mudanças em **outro admin da empresa** só pelo master | Um admin não pode criar outros admins nem rebaixar colegas |
| Cada pessoa **sempre vê os próprios** dados (ramal, chamadas, gravações) | Desligar "Chamadas" tira a visão da empresa, não a do próprio histórico |
| Mudanças valem **na hora** (o backend consulta `access_rule` e `user_visibility` a cada pedido) | Revogar não espera a sessão expirar |
| Tudo no `audit_log` (`access_rule_allow/deny/inherit`, `access_visibility`) | Responsabilidade e rastreio |

Mudança de perfil ou de setor no Comunic Chat vale no próximo login da pessoa (sessão de até 12 h).

## Módulos
| Módulo | Permissão | Estado |
|---|---|---|
| Ramais (ver: `view_extensions`; vincular/desvincular: `manage_extensions`) | `view_extensions` / `manage_extensions` | **pronto** — sem `manage_extensions` a tela fica "Somente visualização" |
| Acessos (por usuário + grupos visíveis) — dentro de Ramais | `manage_access` | **pronto** — o "Configurar" de cada pessoa só para quem concede acessos |
| Filas (criar, editar, excluir, importar do PBX) | `view_queues` / `manage_queues` | **pronto (configuração, ao vivo e relatórios)** — sem `manage_queues` a tela fica "Somente visualização" |
| Dashboard (indicadores, por dia/hora, por atendente) | `view_dashboard` | **pronto** — períodos Hoje / 7 / 30 dias; filtros por grupo e atendente |
| Chamadas com gravações (filtros por período, tipo, status, grupo, atendente e "só com gravação"; ouvir; baixar uma; marcar várias e baixar em ZIP; exportar CSV) | `view_cdr` / `play_recording` / `download_recording` / `export_cdr` | **pronto** — a antiga tela Gravações foi absorvida |
| Empresas (cadastro, PBX, faixas, token, ativar/desativar) | `provision_company` / `manage_pbx` | **pronto** — só aparece para SUPER/PARTNER; aba PBX só para SUPER |
| Disparador (campanhas de ligações automáticas, card no CRM para quem atendeu, relatório) | `run_dialer` / `view_dialer` / `manage_dialer` | **novo** — ver `disparador-de-ligacoes.md` |

## Regras do módulo Empresas
- Nova empresa: ID da conta no Comunic Chat (UUID), nome, PBX, faixa inicial, token do Helena (opcional, pode ser depois) e se já nasce ativa.
- Credenciais do PBX e token do Helena são **testados antes de salvar** e ficam cifrados; a tela só mostra "Configurado"/"Pendente".
- Faixas não podem se sobrepor a faixas de outras empresas no mesmo PBX; remover faixa com ramal vinculado é recusado.
- Desativar uma empresa pede confirmação (segundo clique) e bloqueia o login integrado e o painel dela na hora (sessões abertas caem no próximo pedido). Ninguém desativa a própria empresa.
- PARTNER_ADMIN só vê e cria empresas do próprio parceiro e só usa PBXs que já atendem suas empresas.

## Regras do módulo Ramais
- Coluna **Status**: **Conectado** (extensão com o ramal registrado, sinal nos últimos 2,5 min), **Desconectado** (tem ramal, mas sem sinal — passe o mouse para ver o último sinal) e **Desvinculado** (sem ramal). Atualiza sozinha a cada 30 s.
- Só ramais dentro das faixas (`extension_range`) da empresa.
- Um ramal por usuário e um usuário por ramal dentro da empresa (restrições únicas no banco).
- Toda alteração grava `audit_log`.

## Regras do módulo Filas
- A fila vive no PBX; o painel lê e altera lá. Quem tem `view_queues` vê **todas** as filas da empresa (a configuração não é recortada por grupo).
- Número da fila e agentes dentro do bloco de números da empresa. No Yeastar o número é único entre ramais, filas, grupos, URAs e fluxos de chamada: o painel só descobre conflito com grupo/URA/fluxo ao salvar, e a mensagem diz quem usa o número.
- Agentes **fixos** (ordem editável; vale na estratégia "Em ordem"), **dinâmicos** (entram/saem pelo telefone) e **gerentes**. Um ramal não pode ser fixo e dinâmico ao mesmo tempo.
- **Ao esgotar** (espera máxima, fila cheia ou sem agentes): encerrar, ramal, correio de voz do ramal, outra fila da empresa ou número externo (gera custo; fica na auditoria). Só destinos que se provam da empresa: URA, grupo de toque e fluxo de chamada configurados direto no PBX aparecem como "Manter" e o painel não os altera. Ramal de destino fora do bloco aparece só como "ID no PBX", sem nome. Uma fila que é destino de outra não pode ser excluída.
- **Ao vivo** (aba da tela Filas, atualiza a cada 5 s): por fila, chamadas esperando (com a maior espera), em atendimento, tocando e agentes livres; cada agente com o estado (livre, em ligação, tocando, em espera, pausado com motivo, fora da fila). Quem tem `pause_queue_agents` faz entrar/sair (só agente dinâmico) e pausar/retomar (com motivo e volta automática opcional). Cada ação fica na auditoria.
- **Relatórios** (aba da tela Filas, `view_queue_reports`): por fila e no total do período (ontem, 7 ou 30 dias, este mês ou datas livres, até 92 dias): recebidas, atendidas, perdidas (ninguém atendeu) e abandonadas (quem ligou desistiu), com %, espera média, maior espera e conversa média. Os números vêm do relatório do próprio PBX, que só consolida o dia depois — por isso os períodos terminam ontem. Por agente e por dia o PBX (firmware 83) não devolve dados pela API.
- Toque e espera: tempo tocando cada agente, pausa antes do próximo, descanso após atender, máximo de pessoas esperando, tocar para quem está em ligação, música de espera (playlists do PBX) e anúncios de posição/tempo estimado.
- **Importar do PBX** traz filas já existentes no bloco sem alterar nada. Excluir apaga no PBX (pede segundo clique) ou, com "Manter no PBX", só tira do painel.
