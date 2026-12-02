// Emissão da assinatura (sign) do Linkus SDK. Recebe as credenciais do PBX do
// tenant (decifradas pelo chamador). Os segredos ficam só no backend/banco.
//
// IMPORTANTE (Yeastar): no máximo 8 access tokens válidos por aplicação.
// access_token vale 30 min e refresh_token 24 h. Por isso o token é CACHEADO
// por PBX e renovado com refresh_token — nunca pedimos get_token a cada login.

export interface PbxCreds {
  baseUrl: string;
  accessId: string;
  accessKey: string;
}

const HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': 'Comunic.SIP-backend/0.1', // obrigatório: sem User-Agent o PBX não responde
};

interface TokenEntry { access: string; accessExp: number; refresh?: string; refreshExp: number }
const cache = new Map<string, TokenEntry>();
const MARGIN_MS = 60_000; // renova 1 min antes de expirar

function key(pbx: PbxCreds): string { return `${pbx.baseUrl}|${pbx.accessId}`; }

function safeJson(text: string): any {
  try { return JSON.parse(text); } catch { return null; }
}

function store(pbx: PbxCreds, j: any): string {
  const access = j?.access_token ?? j?.data?.access_token;
  if (!access) return '';
  const now = Date.now();
  const accessTtl = Number(j?.access_token_expire_time ?? 1800) * 1000;
  const refreshTtl = Number(j?.refresh_token_expire_time ?? 86400) * 1000;
  cache.set(key(pbx), {
    access,
    accessExp: now + accessTtl,
    refresh: j?.refresh_token ?? j?.data?.refresh_token,
    refreshExp: now + refreshTtl,
  });
  return access as string;
}

async function newToken(pbx: PbxCreds): Promise<string> {
  const res = await fetch(`${pbx.baseUrl}/openapi/v1.0/get_token`, {
    method: 'POST', headers: HEADERS,
    body: JSON.stringify({ username: pbx.accessId, password: pbx.accessKey }),
  });
  const text = await res.text();
  const token = store(pbx, safeJson(text));
  if (!token) throw new Error(`get_token sem access_token (HTTP ${res.status}): ${text}`);
  return token;
}

async function refreshToken(pbx: PbxCreds, refresh: string): Promise<string> {
  const res = await fetch(`${pbx.baseUrl}/openapi/v1.0/refresh_token`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ refresh_token: refresh }),
  });
  return store(pbx, safeJson(await res.text()));
}

/** Token válido do cache; renova por refresh_token ou, em último caso, get_token. */
export async function getToken(pbx: PbxCreds, force = false): Promise<string> {
  const e = cache.get(key(pbx));
  const now = Date.now();
  if (!force && e && now < e.accessExp - MARGIN_MS) return e.access;
  if (e?.refresh && now < e.refreshExp - MARGIN_MS) {
    const t = await refreshToken(pbx, e.refresh).catch(() => '');
    if (t) return t;
  }
  cache.delete(key(pbx));
  return newToken(pbx);
}

/** Testa as credenciais do PBX pedindo um token novo. Não lança. */
export async function checkPbx(pbx: PbxCreds): Promise<boolean> {
  try {
    return Boolean(await getToken(pbx, true));
  } catch {
    return false;
  }
}

async function signOnce(pbx: PbxCreds, token: string, extension: string, expireTime: number): Promise<{ sign?: string; text: string; status: number }> {
  const res = await fetch(
    `${pbx.baseUrl}/openapi/v1.0/sign/create?access_token=${encodeURIComponent(token)}`,
    { method: 'POST', headers: HEADERS, body: JSON.stringify({ username: extension, sign_type: 'sdk', expire_time: expireTime }) },
  );
  const text = await res.text();
  const json = safeJson(text);
  return { sign: json?.data?.sign ?? json?.sign, text, status: res.status };
}

/**
 * Gera a assinatura do Linkus SDK para o ramal.
 * @param expireTime instante de expiração em epoch (segundos). Obrigatório:
 *   0 criaria uma assinatura que nunca expira — não usar.
 */
export async function createSignature(pbx: PbxCreds, extension: string, expireTime: number): Promise<string> {
  if (!Number.isFinite(expireTime) || expireTime <= Math.floor(Date.now() / 1000)) {
    throw new Error('expireTime precisa ser um instante futuro (epoch em segundos)');
  }
  let r = await signOnce(pbx, await getToken(pbx), extension, expireTime);
  if (!r.sign) {
    // token pode ter sido revogado/expirado no PBX: força um novo e tenta uma vez.
    r = await signOnce(pbx, await getToken(pbx, true), extension, expireTime);
  }
  if (!r.sign) throw new Error(`sign/create sem sign (HTTP ${r.status}): ${r.text}`);
  return r.sign;
}


// ---------------------------------------------------------------------------
// OpenAPI genérica
// ---------------------------------------------------------------------------

/**
 * Erros de TOKEN (a operação NÃO executou no PBX): só nesses casos repetimos com
 * token novo. Doc "Error Code and Error Message": 10004 TOKEN EXPIRED ("The access
 * token or web session is time out"). A doc não lista código para token ausente/
 * malformado; HTTP 401 também é tratado como erro de token.
 */
const TOKEN_ERRCODES = new Set([10004]);
/** 60001 DATA NOT FOUND ("The data does not exist"). */
export const ERR_NOT_FOUND = 60001;
/**
 * 40003 DUPLICATE KEY VALUE. Vem com duplicate_field_list. Visto no PBX (01/12/2026):
 *   - número de outra fila:   [{field:'number', value:'4098'}]
 *   - número de ramal:        [{field:'number', value:'4000', external_source:'extension', external_source_name:'<nome>'}]
 *   - número de fluxo/IVR...: [{field:'number', value:'4099', external_source:'call_flow', external_source_name:'<nome>'}]
 * O número é único entre TODOS os objetos do PBX; só o create revela o conflito com
 * grupo/IVR/fluxo, então o erro precisa chegar ao painel com quem ocupa o número.
 */
export const ERR_DUPLICATE = 40003;

export interface PbxDuplicateField {
  field: string;
  value?: string;
  external_source?: string;
  external_source_name?: string;
}

/** Erro da OpenAPI. errcode null = sem resposta JSON (rede/HTTP): resultado INCERTO. */
export class PbxApiError extends Error {
  constructor(
    readonly path: string,
    readonly errcode: number | null,
    readonly errmsg: string,
    readonly httpStatus: number | null,
    readonly duplicates: PbxDuplicateField[] = [],
  ) {
    super(`OpenAPI ${path}: ${errmsg} (errcode ${errcode ?? '?'})`);
    this.name = 'PbxApiError';
  }
  /** Sem errcode não dá para saber se o PBX executou (ex.: caiu a conexão na resposta). */
  get uncertain(): boolean { return this.errcode === null; }
}

const SOURCE_LABEL: Record<string, string> = {
  extension: 'ramal', queue: 'fila', ring_group: 'grupo de toque', ivr: 'URA (IVR)', call_flow: 'fluxo de chamada',
  conference: 'sala de conferência', paging: 'grupo de paging', vm_group: 'grupo de correio de voz',
};

/** Texto para o painel: "o número 4099 já é usado por fluxo de chamada "X"". null se não for duplicado. */
export function describeDuplicate(e: unknown): string | null {
  if (!(e instanceof PbxApiError) || e.errcode !== ERR_DUPLICATE) return null;
  const parts = e.duplicates.map((d) => {
    const what = d.field === 'number' ? 'o número' : d.field === 'name' ? 'o nome' : `o campo ${d.field}`;
    const val = d.value ? ` ${d.value}` : '';
    const src = d.external_source ? SOURCE_LABEL[d.external_source] ?? d.external_source : 'outra fila';
    const name = d.external_source_name ? ` "${d.external_source_name}"` : '';
    return `${what}${val} já é usado por ${src}${name} no PBX`;
  });
  return parts.length ? parts.join('; ') : 'valor já usado por outro objeto no PBX';
}

type Query = Record<string, string | number>;

/**
 * Chamada na OpenAPI (path ex.: 'v1.0/cdr/list'). Usa o token em cache; se e SÓ se
 * o PBX recusar o token (operação não executada), pede um novo e repete UMA vez.
 * Qualquer outro erro é lançado sem repetir — inclusive em create, que não pode
 * ser repetido às cegas. Nunca coloca o access_token na mensagem de erro.
 */
async function openapiCall(pbx: PbxCreds, method: 'GET' | 'POST', path: string, query: Query = {}, body?: unknown): Promise<any> {
  const call = async (token: string) => {
    const qs = new URLSearchParams({ ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])), access_token: token });
    let res: Response;
    try {
      res = await fetch(`${pbx.baseUrl}/openapi/${path}?${qs}`, {
        method, headers: HEADERS, body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e: any) {
      throw new PbxApiError(path, null, `falha de rede: ${e?.message ?? e}`, null);
    }
    const text = await res.text();
    return { status: res.status, json: safeJson(text) };
  };
  const tokenRejected = (r: { status: number; json: any }) =>
    r.status === 401 || (r.json && TOKEN_ERRCODES.has(Number(r.json.errcode)));

  let r = await call(await getToken(pbx));
  if (tokenRejected(r)) r = await call(await getToken(pbx, true));
  if (!r.json || typeof r.json.errcode !== 'number') {
    throw new PbxApiError(path, null, `resposta inválida (HTTP ${r.status})`, r.status);
  }
  if (r.json.errcode !== 0) {
    const dups = Array.isArray(r.json.duplicate_field_list) ? r.json.duplicate_field_list : [];
    throw new PbxApiError(path, r.json.errcode, r.json.errmsg ?? 'FAILURE', r.status, dups);
  }
  return r.json;
}

/** GET na OpenAPI do PBX (ex.: 'v1.0/cdr/list'). Lança PbxApiError. */
export function openapiGet(pbx: PbxCreds, path: string, query: Query = {}): Promise<any> {
  return openapiCall(pbx, 'GET', path, query);
}

/** POST (corpo JSON) na OpenAPI do PBX. Lança PbxApiError. */
export function openapiPost(pbx: PbxCreds, path: string, body: unknown): Promise<any> {
  return openapiCall(pbx, 'POST', path, {}, body);
}

// ---------------------------------------------------------------------------
// Ramais (só o necessário para traduzir número -> ID)
// ---------------------------------------------------------------------------

export interface PbxExtension { id: number; number: string; name: string }

/**
 * Busca ramais pelo NÚMERO (extension/search). A doc não diz se search_value é
 * exato ou parcial, então filtramos o resultado pelo número exato.
 * Devolve número -> ramal; números que não existem no PBX ficam de fora.
 */
export async function findExtensionsByNumber(pbx: PbxCreds, numbers: string[]): Promise<Map<string, PbxExtension>> {
  const out = new Map<string, PbxExtension>();
  for (const n of [...new Set(numbers)]) {
    const r = await openapiGet(pbx, 'v1.0/extension/search', { search_value: n, page: 1, page_size: 50 });
    const hit = (Array.isArray(r.data) ? r.data : []).find((e: any) => String(e?.number) === n);
    if (hit) out.set(n, { id: Number(hit.id), number: String(hit.number), name: String(hit.caller_id_name ?? '') });
  }
  return out;
}

/** Ramal pelo ID (extension/get). null se não existir. */
export async function getExtensionById(pbx: PbxCreds, id: number): Promise<PbxExtension | null> {
  try {
    const r = await openapiGet(pbx, 'v1.0/extension/get', { id });
    const e = Array.isArray(r.data) ? r.data[0] : r.data;
    if (!e) return null;
    return { id: Number(e.id ?? id), number: String(e.number ?? ''), name: String(e.caller_id_name ?? '') };
  } catch (e) {
    if (e instanceof PbxApiError && e.errcode === ERR_NOT_FOUND) return null;
    throw e;
  }
}

/** Nomes das playlists de música de espera (play_list/list -> play_list[].list_name). */
export async function listMohPlaylists(pbx: PbxCreds): Promise<string[]> {
  const r = await openapiGet(pbx, 'v1.0/play_list/list');
  const list: any[] = Array.isArray(r.play_list) ? r.play_list : Array.isArray(r.data) ? r.data : [];
  return list.map((p) => String(p.list_name ?? '')).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Filas (developer-guide P-Series: queue/list|get|query|search|create|update|delete)
// ---------------------------------------------------------------------------

/** Valores exatos de ring_strategy na doc oficial. */
export const RING_STRATEGIES = ['ring_all', 'least_recent', 'fewest_calls', 'random', 'rrmemory', 'linear'] as const;
export type RingStrategy = (typeof RING_STRATEGIES)[number];

/**
 * Todos os fail_dest da doc (o painel só libera um subconjunto; ver routes-queues).
 * Confirmado no PBX (01/12/2026, teste-filas-fase2.mjs):
 *   - extension/ext_vm/queue/...: fail_dest_value = ID interno (número do ramal -> 40002);
 *     ID inexistente -> 40002 "exist not exist";
 *   - external_num: fail_dest_value = número; fail_dest_prefix = prefixo de rota ('' = nenhum);
 *   - voltar para end_call NÃO limpa fail_dest_value: mande fail_dest_value '' junto.
 *   - system/get_menuoptions de ivr/ring_group/call_flow/queue traz só {text: nome, value: ID},
 *     sem o número: não serve para saber de qual empresa é o objeto.
 */
export const FAIL_DESTS = [
  'end_call', 'extension', 'ext_vm', 'group_vm', 'ivr', 'call_flow', 'ring_group', 'queue', 'external_num', 'play_greeting',
] as const;
export type FailDest = (typeof FAIL_DESTS)[number];

/** max_wait_time: segundos, 0..9999999 (0 = sem limite). */
export const MAX_WAIT_LIMIT = 9_999_999;

/** Agente como o PBX aceita: value = ID do ramal (não o número). */
export interface QueueAgentRef { value: string; type?: 'extension'; number_value?: number }

/** Agente como o PBX devolve (text = nome, text2 = número do ramal). */
export interface PbxQueueAgent { value: string; type?: string; text?: string; text2?: string; number_value?: number }

/** Fila como o PBX devolve. Campos não usados pelo painel ficam no índice. */
export interface PbxQueue {
  id: number;
  number: string;
  name: string;
  ring_strategy: string;
  max_wait_time?: number;
  fail_dest?: string;
  fail_dest_prefix?: string;
  fail_dest_value?: string;
  dynamic_agent_list?: PbxQueueAgent[];
  static_agent_list?: PbxQueueAgent[];
  manager_list?: PbxQueueAgent[];
  // Padrões de fila nova no PBX: todos 0/'' (0 = padrão do PBX / sem limite).
  agent_timeout?: number;
  retry_time?: number;
  wrap_up_time?: number;
  max_calls?: number;
  enb_ring_in_use?: number;
  /** 'follow_system' = música do sistema; '' = sem música; senão nome da playlist. */
  moh?: string;
  enb_announce_pos?: number;
  enb_announce_hold_time?: number;
  caller_announce_freq?: number;
  [k: string]: unknown;
}

/** Converte a lista devolvida pelo PBX no formato de envio (para preservar no update). */
export function toAgentRefs(list: PbxQueueAgent[] | undefined, withSkill = true): QueueAgentRef[] {
  return (list ?? []).map((a) => ({
    value: String(a.value),
    type: 'extension',
    ...(withSkill && a.number_value !== undefined ? { number_value: Number(a.number_value) } : {}),
  }));
}

/** Detalhes de várias filas numa chamada (queue/query?ids=1,2). IDs inexistentes não voltam. */
export async function queryQueues(pbx: PbxCreds, ids: number[]): Promise<PbxQueue[]> {
  if (!ids.length) return [];
  const out: PbxQueue[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const r = await openapiGet(pbx, 'v1.0/queue/query', { ids: ids.slice(i, i + 50).join(',') });
    if (Array.isArray(r.data)) out.push(...r.data);
  }
  return out;
}

/** Uma fila (queue/get). null se o PBX disser que não existe. */
export async function getQueue(pbx: PbxCreds, id: number): Promise<PbxQueue | null> {
  try {
    const r = await openapiGet(pbx, 'v1.0/queue/get', { id });
    return r.data ?? null;
  } catch (e) {
    if (e instanceof PbxApiError && e.errcode === ERR_NOT_FOUND) return null;
    throw e;
  }
}

/** Fila com este número exato (queue/search filtrado), ou null. */
export async function findQueueByNumber(pbx: PbxCreds, number: string): Promise<PbxQueue | null> {
  const r = await openapiGet(pbx, 'v1.0/queue/search', { search_value: number, page: 1, page_size: 50 });
  const list: PbxQueue[] = Array.isArray(r.queue_list) ? r.queue_list : Array.isArray(r.data) ? r.data : [];
  return list.find((q) => String(q.number) === number) ?? null;
}

/**
 * Cria a fila (queue/create). NUNCA repete: se der erro incerto (rede), o chamador
 * deve conferir com findQueueByNumber antes de qualquer outra ação.
 */
export async function createQueue(pbx: PbxCreds, body: Record<string, unknown>): Promise<number> {
  const r = await openapiPost(pbx, 'v1.0/queue/create', body);
  const id = Number(r.id ?? r.data?.id);
  if (!Number.isInteger(id) || id <= 0) throw new PbxApiError('v1.0/queue/create', null, 'PBX não devolveu o id da fila', null);
  return id;
}

/**
 * Edita a fila (queue/update). Confirmado no PBX (01/12/2026): campo omitido fica
 * como está (inclusive listas); lista enviada SUBSTITUI a anterior e a ordem enviada
 * é a ordem gravada (importa no ring_strategy 'linear'); [] esvazia a lista.
 */
export async function updateQueue(pbx: PbxCreds, id: number, body: Record<string, unknown>): Promise<void> {
  await openapiPost(pbx, 'v1.0/queue/update', { ...body, id });
}

// ---------------------------------------------------------------------------
// Filas em tempo real (queue/agent_status, queue/call_status, agent_login/pause).
// Confirmado no PBX (01/12/2026, teste-filas-tempo-real.mjs, firmware 83.25.0.27):
//   - fila recém-criada leva ~2,5 s para aparecer no agent_status; depois as ações
//     refletem em < 0,1 s;
//   - pausa com motivo (código *01...) funciona; o motivo continua em pause_reason
//     depois de tirar a pausa (só vale com is_pause=1);
//   - fixo pode ser pausado; login/logout de FIXO responde SUCCESS e é ignorado;
//   - ext_id inexistente -> 60001.
// ---------------------------------------------------------------------------

/** call_status do agente: 0 desconhecido, 1 livre, 2 em ligação, 3 tocando, 4 nova chamada durante ligação, 5 em espera. */
export interface PbxAgentStatus {
  name: string;
  number: string;
  is_login: number;
  is_pause: number;
  call_status: number;
  pause_reason: string;
  agent_type: 'static' | 'dynamic' | string;
  max_threshold_for_pause_time: number;
  max_threshold_for_logout_time: number;
}

export interface PbxQueueCall {
  call_id: string;
  caller_number: string;
  caller_display_name: string;
  callee_number: string;
  callee_display_name: string;
  duration: number;
}

export interface PbxQueueCalls {
  waiting_list: PbxQueueCall[];
  active_list: PbxQueueCall[];
  ringing_list: PbxQueueCall[];
}

export async function queueAgentStatus(pbx: PbxCreds, queueId: number): Promise<PbxAgentStatus[]> {
  const r = await openapiGet(pbx, 'v1.0/queue/agent_status', { id: queueId });
  return Array.isArray(r.data) ? r.data : [];
}

export async function queueCallStatus(pbx: PbxCreds, queueId: number): Promise<PbxQueueCalls> {
  const r = await openapiGet(pbx, 'v1.0/queue/call_status', { id: queueId });
  const arr = (v: unknown) => (Array.isArray(v) ? (v as PbxQueueCall[]) : []);
  return { waiting_list: arr(r.waiting_list), active_list: arr(r.active_list), ringing_list: arr(r.ringing_list) };
}

/** Motivos de pausa do PBX (globais): code = código de serviço (*01), reason = texto. */
export async function listPauseReasons(pbx: PbxCreds): Promise<{ code: string; reason: string }[]> {
  const r = await openapiGet(pbx, 'v1.0/queue_pause_reason/list', { page: 1, page_size: 100 });
  return (Array.isArray(r.data) ? r.data : []).map((p: any) => ({ code: String(p.code ?? ''), reason: String(p.reason ?? '') })).filter((p: { code: string }) => p.code);
}

/** Entra/sai da fila (só agente DINÂMICO; o PBX ignora fixo). */
export async function queueAgentLogin(pbx: PbxCreds, queueId: number, extIds: number[], operation: 'login' | 'logout'): Promise<void> {
  await openapiGet(pbx, 'v1.0/queue/agent_login', { queue_id: queueId, ext_ids: extIds.join(','), operation });
}

/** Pausa/retoma. autoSeconds: 0 = até retomar; >= 10 = volta sozinho. reason = código (*01). */
export async function queueAgentPause(
  pbx: PbxCreds, queueId: number, extIds: number[], operation: 'pause' | 'unpause', opts: { reason?: string; autoSeconds?: number } = {},
): Promise<void> {
  const q: Query = { queue_id: queueId, ext_ids: extIds.join(','), operation };
  if (operation === 'pause') {
    if (opts.reason) q.reason = opts.reason;
    if (opts.autoSeconds) q.max_threshold_for_pause_time = opts.autoSeconds;
  }
  await openapiGet(pbx, 'v1.0/queue/agent_pause', q);
}

// ---------------------------------------------------------------------------
// Relatório de desempenho de filas (call_report/list type=queueperformance).
// Confirmado no PBX (01/12/2026, teste-relatorios-fila.mjs, firmware 83.25.0.27):
//   - só a v1.0 devolve dados; a v2.0 responde SUCCESS vazio (dados "novos" são do 84.21+);
//   - v1.0 só entende start_time/end_time em MM/DD/YYYY HH:mm:ss (outros formatos:
//     SUCCESS vazio, sem erro!) — horário do PBX;
//   - fila sem chamadas no período não aparece na lista;
//   - o dia corrente vem vazio (o PBX consolida depois); queueperformanceactivity
//     (por dia) e o detalhe por agente vieram vazios — não usar.
// ---------------------------------------------------------------------------

export interface PbxQueuePerformance {
  queue: string;
  queue_num: string;
  total_calls: number;
  answered_calls: number;
  missed_calls: number;
  abandoned_calls: number;
  answered_rate: number;
  missed_rate: number;
  abandoned_rate: number;
  average_waiting_time: number;
  all_call_average_waiting_time: number;
  max_waiting_time: number;
  average_talking_time: number;
  average_hold_time: number;
  average_handle_time: number;
}

/** Datas em MM/DD/YYYY HH:mm:ss (horário do PBX). */
export async function queuePerformance(pbx: PbxCreds, queueIds: number[], start: string, end: string): Promise<PbxQueuePerformance[]> {
  if (!queueIds.length) return [];
  const r = await openapiGet(pbx, 'v1.0/call_report/list', {
    type: 'queueperformance', queue_id_list: queueIds.join(','), start_time: start, end_time: end,
  });
  return Array.isArray(r.queue_performance_list) ? r.queue_performance_list : [];
}

/** Exclui a fila (GET queue/delete). "Não encontrada" conta como sucesso. */
export async function deleteQueue(pbx: PbxCreds, id: number): Promise<'deleted' | 'not_found'> {
  try {
    await openapiGet(pbx, 'v1.0/queue/delete', { id });
    return 'deleted';
  } catch (e) {
    if (e instanceof PbxApiError && e.errcode === ERR_NOT_FOUND) return 'not_found';
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Controle de chamadas (disparador): call/dial, call/query, call/hangup.
// Mesmo uso do Comunic Shot (Python, testado no PBX da Comunic): a origem é uma
// FILA que só tem o ramal do atendente; o PBX liga para o número externo e, quando
// ele atende, entrega na fila, que toca o ramal. Pela API o PBX não liga de um
// número externo direto para um ramal.
// ---------------------------------------------------------------------------

/** Perna da chamada em call/query: { <tipo>: { channel_id, member_status, to, ... } }. */
export interface PbxCallMember { channel_id?: string; member_status?: string; to?: string; from?: string; number?: string }
export interface PbxActiveCall { call_id?: string; members?: Record<string, PbxCallMember>[] }

/** Origina a chamada. NUNCA repete (repetir ligaria duas vezes). Devolve o call_id, se vier. */
export async function callDial(pbx: PbxCreds, caller: string, callee: string, dialPermission?: string): Promise<string | null> {
  const body: Record<string, string> = { caller, callee };
  if (dialPermission) body.dial_permission = dialPermission;
  const r = await openapiPost(pbx, 'v1.0/call/dial', body);
  return r.call_id != null ? String(r.call_id) : null;
}

/** Chamadas em curso (call/query). Filtro por ramal, call_id ou tipo. Erro do PBX = lista vazia. */
export async function callQuery(pbx: PbxCreds, q: { extension?: string; call_id?: string; type?: string }): Promise<PbxActiveCall[]> {
  try {
    const r = await openapiGet(pbx, 'v1.0/call/query', q as Record<string, string>);
    return Array.isArray(r.data) ? r.data : [];
  } catch (e) {
    if (e instanceof PbxApiError && e.errcode !== null) return [];
    throw e;
  }
}

/** Desliga uma perna da chamada. */
export async function callHangup(pbx: PbxCreds, channelId: string): Promise<void> {
  await openapiPost(pbx, 'v1.0/call/hangup', { channel_id: channelId });
}
