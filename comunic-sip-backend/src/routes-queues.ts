// Filas do PBX: listar, criar, editar, excluir e importar filas da empresa.
//
// A configuração vive no PBX (fonte da verdade); o banco guarda só o vínculo
// empresa -> fila (queue_link). O número da fila e os agentes precisam estar no
// bloco de números da empresa (extension_range), que no Yeastar vale para ramal,
// fila, grupo, IVR e fluxo de chamada.
//
// Comportamento do PBX confirmado em 01/12/2026 (Claude outputs/teste-filas-pbx.mjs
// e teste-filas-fase2.mjs):
//   - create devolve { id }; número já usado por QUALQUER objeto -> 40003 com
//     duplicate_field_list (ver describeDuplicate);
//   - update: campo omitido fica como está; lista enviada substitui (na ordem enviada);
//   - delete de fila inexistente -> 60001;
//   - destino de falha pelo ID interno; voltar para end_call exige fail_dest_value ''.
//
// Destinos liberados (fase 2): encerrar, ramal, correio de voz de ramal, outra fila
// da empresa e número externo. URA, grupo de toque e fluxo de chamada NÃO: o PBX só
// devolve nome + ID deles, então não dá para garantir que são da empresa (PBX
// compartilhado). Fila com um desses destinos (configurado direto no PBX) aparece
// com o destino "do PBX" e o painel não o altera, a não ser que a pessoa escolha outro.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from './db.js';
import { requireAuth, type PanelToken } from './auth.js';
import { decryptSecret } from './crypto.js';
import { listAgentsCached } from './helena-admin.js';
import { resolveTargetCompany, extInRanges } from './routes-panel.js';
import type { Permission } from './rbac.js';
import {
  PbxApiError, describeDuplicate, openapiGet,
  findExtensionsByNumber, getExtensionById, listMohPlaylists,
  queryQueues, getQueue, findQueueByNumber, createQueue, updateQueue, deleteQueue,
  queueAgentStatus, queueCallStatus, listPauseReasons, queueAgentLogin, queueAgentPause, queuePerformance,
  RING_STRATEGIES, MAX_WAIT_LIMIT,
  type PbxCreds, type PbxQueue, type PbxQueueAgent, type QueueAgentRef, type RingStrategy,
} from './yeastar.js';

type Range = { fromExt: string; toExt: string };
interface Ctx { companyId: string; pbxId: string; creds: PbxCreds; ranges: Range[] }
type Link = { id: string; pbxQueueId: number; queueNumber: string; name: string };

class HttpError { constructor(readonly code: number, readonly msg: string) {} }

/** Empresa alvo + credenciais da OpenAPI do PBX dela. */
async function context(user: PanelToken, requested: string | undefined, perm: Permission): Promise<Ctx> {
  const target = await resolveTargetCompany(user, requested, perm);
  if (!target) throw new HttpError(403, 'fora do seu escopo');
  return companyCtx(target.companyId);
}

/** Contexto da empresa SEM checar permissão — só para rotas do próprio atendente. */
async function companyCtx(companyId: string): Promise<Ctx> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, include: { pbx: true, ranges: true } });
  if (!company) throw new HttpError(404, 'empresa não encontrada');
  const pbx = company.pbx;
  if (!pbx.clientIdEnc || !pbx.clientSecretEnc) {
    throw new HttpError(400, 'API do PBX não configurada (Client ID/Secret no cadastro do PBX)');
  }
  return {
    companyId: company.id,
    pbxId: pbx.id,
    creds: { baseUrl: pbx.baseUrl.replace(/\/+$/, ''), accessId: decryptSecret(pbx.clientIdEnc), accessKey: decryptSecret(pbx.clientSecretEnc) },
    ranges: company.ranges,
  };
}

/** Converte erro em resposta. Duplicado -> 409 com quem ocupa o número. */
function fail(req: FastifyRequest, reply: FastifyReply, e: unknown) {
  if (e instanceof HttpError) return reply.code(e.code).send({ error: e.msg });
  const dup = describeDuplicate(e);
  if (dup) return reply.code(409).send({ error: dup.charAt(0).toUpperCase() + dup.slice(1) + '.' });
  if (e instanceof PbxApiError) {
    req.log.warn({ path: e.path, errcode: e.errcode }, 'erro na OpenAPI de filas');
    return reply.code(502).send({ error: `o PBX recusou: ${e.errmsg} (código ${e.errcode ?? 'sem resposta'})` });
  }
  req.log.error(e);
  return reply.code(500).send({ error: 'falha inesperada' });
}

const agentOut = (list: PbxQueueAgent[] | undefined) =>
  (list ?? []).map((a) => ({ number: String(a.text2 ?? ''), name: String(a.text ?? '') }));

// ---------------------------------------------------------------------------
// Destino quando a espera acaba / não há agentes (fail_dest)
// ---------------------------------------------------------------------------

/** Destinos que o painel escolhe (os demais só são exibidos). */
const FAILURE_TYPES = ['end_call', 'extension', 'ext_vm', 'queue', 'external_num'] as const;
type FailureType = (typeof FAILURE_TYPES)[number];
interface FailureIn { type: FailureType; target?: string }
interface FailureOut { type: string; target: string | null; label: string | null; editable: boolean }

/** Cache por pedido: ID de ramal -> ramal (o PBX devolve o destino pelo ID). */
type ExtCache = Map<number, Promise<{ number: string; name: string } | null>>;

async function describeFailure(ctx: Ctx, q: PbxQueue, links: Link[], cache: ExtCache): Promise<FailureOut> {
  const type = String(q.fail_dest ?? 'end_call') || 'end_call';
  const value = String(q.fail_dest_value ?? '');
  if (type === 'end_call') return { type, target: null, label: null, editable: true };
  if (type === 'external_num') return { type, target: value, label: value, editable: true };
  if (type === 'extension' || type === 'ext_vm') {
    const id = Number(value);
    if (!cache.has(id)) cache.set(id, getExtensionById(ctx.creds, id).catch(() => null));
    const e = await cache.get(id)!;
    // Ramal fora do bloco (configurado direto no PBX): mostra, mas não expõe nome de outro cliente.
    if (!e || !extInRanges(e.number, ctx.ranges)) return { type, target: null, label: `ID ${value} no PBX`, editable: false };
    return { type, target: e.number, label: e.name ? `${e.number} · ${e.name}` : e.number, editable: true };
  }
  if (type === 'queue') {
    const l = links.find((x) => x.pbxQueueId === Number(value));
    return l ? { type, target: l.queueNumber, label: `${l.queueNumber} · ${l.name}`, editable: true }
      : { type, target: null, label: `fila ID ${value} (fora do painel)`, editable: false };
  }
  return { type, target: null, label: null, editable: false };
}

/** Valida o destino escolhido e devolve os campos fail_* para o PBX. */
async function resolveFailure(ctx: Ctx, f: FailureIn, selfPbxQueueId?: number): Promise<Record<string, string>> {
  const t = (f.target ?? '').trim();
  switch (f.type) {
    case 'end_call':
      return { fail_dest: 'end_call', fail_dest_prefix: '', fail_dest_value: '' };
    case 'extension':
    case 'ext_vm': {
      if (!extInRanges(t, ctx.ranges)) throw new HttpError(400, `destino: ramal ${t || '(vazio)'} fora do bloco de números da empresa`);
      const e = (await findExtensionsByNumber(ctx.creds, [t])).get(t);
      if (!e) throw new HttpError(400, `destino: ramal ${t} não existe no PBX`);
      return { fail_dest: f.type, fail_dest_prefix: '', fail_dest_value: String(e.id) };
    }
    case 'queue': {
      const l = await prisma.queueLink.findFirst({ where: { companyId: ctx.companyId, pbxId: ctx.pbxId, queueNumber: t } });
      if (!l) throw new HttpError(400, `destino: a fila ${t || '(vazia)'} não é uma fila da empresa no painel`);
      if (l.pbxQueueId === selfPbxQueueId) throw new HttpError(400, 'destino: a fila não pode mandar para ela mesma');
      return { fail_dest: 'queue', fail_dest_prefix: '', fail_dest_value: String(l.pbxQueueId) };
    }
    case 'external_num': {
      const n = t.replace(/[\s().-]/g, '');
      if (!/^\d{8,15}$/.test(n)) throw new HttpError(400, 'destino: número externo deve ter de 8 a 15 dígitos (DDD + número)');
      return { fail_dest: 'external_num', fail_dest_prefix: '', fail_dest_value: n };
    }
  }
}

// ---------------------------------------------------------------------------
// Saída
// ---------------------------------------------------------------------------

async function queueOut(ctx: Ctx, link: Link, q: PbxQueue | undefined, links: Link[], cache: ExtCache) {
  if (!q) {
    return { id: link.id, pbxQueueId: link.pbxQueueId, number: link.queueNumber, name: link.name, missing: true };
  }
  return {
    id: link.id,
    pbxQueueId: link.pbxQueueId,
    number: String(q.number),
    name: q.name,
    ringStrategy: q.ring_strategy,
    maxWait: q.max_wait_time ?? null,
    failure: await describeFailure(ctx, q, links, cache),
    agentTimeout: q.agent_timeout ?? 0,
    retryTime: q.retry_time ?? 0,
    wrapUpTime: q.wrap_up_time ?? 0,
    maxCalls: q.max_calls ?? 0,
    ringInUse: Boolean(q.enb_ring_in_use),
    moh: q.moh ?? '',
    announcePosition: Boolean(q.enb_announce_pos),
    announceHoldTime: Boolean(q.enb_announce_hold_time),
    announceFreq: q.caller_announce_freq ?? 0,
    staticAgents: agentOut(q.static_agent_list),
    dynamicAgents: agentOut(q.dynamic_agent_list),
    managers: agentOut(q.manager_list),
    missing: false,
  };
}

async function linksOf(companyId: string): Promise<Link[]> {
  return prisma.queueLink.findMany({ where: { companyId }, orderBy: { queueNumber: 'asc' } });
}

// ---------------------------------------------------------------------------
// Validação do corpo
// ---------------------------------------------------------------------------

interface QueueInput {
  number?: string;
  name?: string;
  ringStrategy?: RingStrategy;
  maxWait?: number;
  failure?: FailureIn;
  agentTimeout?: number;
  retryTime?: number;
  wrapUpTime?: number;
  maxCalls?: number;
  ringInUse?: boolean;
  moh?: string;
  announcePosition?: boolean;
  announceHoldTime?: boolean;
  announceFreq?: number;
  staticAgents?: string[];
  dynamicAgents?: string[];
  managers?: string[];
}

function numberList(v: unknown, label: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !/^\d{1,10}$/.test(x.trim()))) {
    throw new HttpError(400, `${label}: lista de ramais inválida`);
  }
  const list = v.map((x: string) => x.trim());
  if (new Set(list).size !== list.length) throw new HttpError(400, `${label}: ramal repetido`);
  if (list.length > 200) throw new HttpError(400, `${label}: no máximo 200 ramais`);
  return list;
}

function intField(v: unknown, label: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label}: de ${min} a ${max}`);
  return n;
}

function boolField(v: unknown, label: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new HttpError(400, `${label}: valor inválido`);
  return v;
}

function parseInput(b: any, creating: boolean): QueueInput {
  const out: QueueInput = {};
  if (creating || b.number !== undefined) {
    const n = String(b.number ?? '').trim();
    if (!/^\d{1,10}$/.test(n)) throw new HttpError(400, 'número da fila inválido');
    out.number = n;
  }
  if (creating || b.name !== undefined) {
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 63) throw new HttpError(400, 'nome da fila: de 1 a 63 caracteres');
    out.name = name;
  }
  if (creating || b.ringStrategy !== undefined) {
    const s = b.ringStrategy ?? 'ring_all';
    if (!RING_STRATEGIES.includes(s)) throw new HttpError(400, 'estratégia de toque inválida');
    out.ringStrategy = s;
  }
  out.maxWait = intField(b.maxWait, 'Espera máxima (s)', 0, MAX_WAIT_LIMIT);
  if (b.failure !== undefined) {
    const f = b.failure ?? {};
    if (!FAILURE_TYPES.includes(f.type)) throw new HttpError(400, 'destino inválido');
    out.failure = { type: f.type, target: typeof f.target === 'string' ? f.target : undefined };
  }
  // 0 = padrão do PBX (é o que uma fila nova tem); o PBX aceita.
  out.agentTimeout = intField(b.agentTimeout, 'Tempo de toque por agente (s)', 0, 600);
  out.retryTime = intField(b.retryTime, 'Pausa entre agentes (s)', 0, 600);
  out.wrapUpTime = intField(b.wrapUpTime, 'Descanso após atender (s)', 0, 3600);
  out.maxCalls = intField(b.maxCalls, 'Máximo de pessoas esperando', 0, 9999);
  out.ringInUse = boolField(b.ringInUse, 'Tocar em quem está em ligação');
  if (b.moh !== undefined) {
    if (typeof b.moh !== 'string' || b.moh.length > 64) throw new HttpError(400, 'música de espera inválida');
    out.moh = b.moh;
  }
  out.announcePosition = boolField(b.announcePosition, 'Anunciar posição');
  out.announceHoldTime = boolField(b.announceHoldTime, 'Anunciar tempo de espera');
  out.announceFreq = intField(b.announceFreq, 'Intervalo dos anúncios (s)', 0, 999);
  out.staticAgents = numberList(b.staticAgents, 'Agentes fixos');
  out.dynamicAgents = numberList(b.dynamicAgents, 'Agentes dinâmicos');
  out.managers = numberList(b.managers, 'Gerentes');
  const both = (out.staticAgents ?? []).filter((n) => (out.dynamicAgents ?? []).includes(n));
  if (both.length) throw new HttpError(400, `ramal ${both[0]} não pode ser agente fixo e dinâmico ao mesmo tempo`);
  return out;
}

/** Campos simples do PBX (tempos, música, anúncios) a partir do que foi enviado. */
async function optionsBody(ctx: Ctx, input: QueueInput): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  if (input.ringStrategy !== undefined) body.ring_strategy = input.ringStrategy;
  if (input.maxWait !== undefined) body.max_wait_time = input.maxWait;
  if (input.agentTimeout !== undefined) body.agent_timeout = input.agentTimeout;
  if (input.retryTime !== undefined) body.retry_time = input.retryTime;
  if (input.wrapUpTime !== undefined) body.wrap_up_time = input.wrapUpTime;
  if (input.maxCalls !== undefined) body.max_calls = input.maxCalls;
  if (input.ringInUse !== undefined) body.enb_ring_in_use = input.ringInUse ? 1 : 0;
  if (input.announcePosition !== undefined) body.enb_announce_pos = input.announcePosition ? 1 : 0;
  if (input.announceHoldTime !== undefined) body.enb_announce_hold_time = input.announceHoldTime ? 1 : 0;
  if (input.announceFreq !== undefined) body.caller_announce_freq = input.announceFreq;
  if (input.moh !== undefined) {
    if (input.moh !== '' && input.moh !== 'follow_system' && !(await listMohPlaylists(ctx.creds)).includes(input.moh)) {
      throw new HttpError(400, `música de espera "${input.moh}" não existe no PBX`);
    }
    body.moh = input.moh;
  }
  return body;
}

/**
 * Números -> IDs de ramal no PBX. Todos precisam estar no bloco da empresa e existir
 * no PBX. Devolve um tradutor número -> id.
 */
async function resolveAgents(ctx: Ctx, input: QueueInput): Promise<Map<string, number>> {
  const all = [...(input.staticAgents ?? []), ...(input.dynamicAgents ?? []), ...(input.managers ?? [])];
  const out = new Map<string, number>();
  if (!all.length) return out;
  const outside = all.find((n) => !extInRanges(n, ctx.ranges));
  if (outside) throw new HttpError(400, `ramal ${outside} fora do bloco de números da empresa`);
  const found = await findExtensionsByNumber(ctx.creds, all);
  const missing = [...new Set(all)].find((n) => !found.has(n));
  if (missing) throw new HttpError(400, `ramal ${missing} não existe no PBX`);
  for (const [n, e] of found) out.set(n, e.id);
  return out;
}

/** Lista de envio, preservando a habilidade (number_value) de quem já estava na fila. */
function refs(numbers: string[], ids: Map<string, number>, current?: PbxQueueAgent[], withSkill = true): QueueAgentRef[] {
  const skill = new Map((current ?? []).map((a) => [String(a.value), a.number_value]));
  return numbers.map((n) => {
    const id = String(ids.get(n));
    const s = withSkill ? skill.get(id) : undefined;
    return { value: id, type: 'extension', ...(s !== undefined ? { number_value: Number(s) } : {}) };
  });
}

/** Filas do PBX cujo número está no bloco da empresa e que ninguém vinculou ainda. */
async function unlinkedQueues(ctx: Ctx): Promise<PbxQueue[]> {
  const linked = new Set([
    ...(await prisma.queueLink.findMany({ where: { pbxId: ctx.pbxId }, select: { pbxQueueId: true } })).map((l) => l.pbxQueueId),
    // Filas do disparador (uma por ramal) são do sistema: não aparecem para importar.
    ...(await prisma.dialerQueue.findMany({ where: { pbxId: ctx.pbxId }, select: { pbxQueueId: true } })).map((l) => l.pbxQueueId),
  ]);
  const out: PbxQueue[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await openapiGet(ctx.creds, 'v1.0/queue/list', { page, page_size: 100 });
    const list: PbxQueue[] = Array.isArray(r.data) ? r.data : Array.isArray(r.queue_list) ? r.queue_list : [];
    for (const q of list) {
      if (!linked.has(Number(q.id)) && extInRanges(String(q.number), ctx.ranges)) out.push(q);
    }
    if (list.length < 100) break;
  }
  return out.sort((a, b) => String(a.number).localeCompare(String(b.number)));
}

async function audit(companyId: string, actor: string, action: string, payload: Record<string, unknown>) {
  await prisma.auditLog.create({ data: { companyId, actor, action, payload: payload as any } });
}

// ---------------------------------------------------------------------------
// Tempo real
// ---------------------------------------------------------------------------

const AGENT_STATE: Record<number, string> = { 0: 'unknown', 1: 'idle', 2: 'in_call', 3: 'ringing', 4: 'in_call', 5: 'on_hold' };
const callOut = (c: { caller_number: string; caller_display_name: string; callee_number: string; callee_display_name: string; duration: number }, withAgent: boolean) => ({
  callerNumber: String(c.caller_number ?? ''),
  callerName: String(c.caller_display_name ?? ''),
  ...(withAgent ? { agentNumber: String(c.callee_number ?? ''), agentName: String(c.callee_display_name ?? '') } : {}),
  seconds: Number(c.duration ?? 0),
});

/**
 * Painel ao vivo de todas as filas da empresa. Várias abas/pessoas olhando a mesma
 * empresa dividem uma leitura do PBX a cada 3 s (2 chamadas da API por fila).
 */
const LIVE_TTL_MS = 3000;
const liveCache = new Map<string, { at: number; data: Promise<unknown> }>();

async function readLive(ctx: Ctx) {
  const links = await linksOf(ctx.companyId);
  const queues = await Promise.all(links.map(async (l) => {
    try {
      const [agents, calls] = await Promise.all([queueAgentStatus(ctx.creds, l.pbxQueueId), queueCallStatus(ctx.creds, l.pbxQueueId)]);
      return {
        id: l.id,
        number: l.queueNumber,
        name: l.name,
        agents: agents.map((a) => ({
          number: String(a.number),
          name: String(a.name ?? ''),
          type: a.agent_type === 'dynamic' ? 'dynamic' : 'static',
          loggedIn: a.is_login === 1,
          paused: a.is_pause === 1,
          // O PBX mantém o motivo antigo depois de retomar: só vale com pausa.
          pauseReason: a.is_pause === 1 ? String(a.pause_reason ?? '') : '',
          pauseAutoSeconds: a.is_pause === 1 ? Number(a.max_threshold_for_pause_time ?? 0) : 0,
          state: AGENT_STATE[Number(a.call_status)] ?? 'unknown',
        })),
        waiting: calls.waiting_list.map((c) => callOut(c, false)),
        active: calls.active_list.map((c) => callOut(c, true)),
        ringing: calls.ringing_list.map((c) => callOut(c, true)),
      };
    } catch (e) {
      return { id: l.id, number: l.queueNumber, name: l.name, error: e instanceof PbxApiError ? e.errmsg : 'falha ao ler o PBX' };
    }
  }));
  let pauseReasons: { code: string; reason: string }[] = [];
  try { pauseReasons = await listPauseReasons(ctx.creds); } catch { /* opcional */ }
  return { at: Date.now(), pauseReasons, queues };
}

// ---------------------------------------------------------------------------
// Relatório por fila (o PBX calcula; ver queuePerformance em yeastar.ts)
// ---------------------------------------------------------------------------

const REPORT_MAX_DAYS = 92;
const REPORT_TTL_MS = 60_000;
const reportCache = new Map<string, { at: number; data: Promise<unknown> }>();

/** 'YYYY-MM-DD' -> Date UTC (meia-noite), ou null. */
function parseDay(s: unknown): Date | null {
  const m = String(s ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCDate() === +m[3] ? d : null;
}
const pbxDay = (d: Date, time: string) =>
  `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()} ${time}`;

async function readReport(ctx: Ctx, from: Date, to: Date) {
  const links = await linksOf(ctx.companyId);
  const rows = await queuePerformance(ctx.creds, links.map((l) => l.pbxQueueId), pbxDay(from, '00:00:00'), pbxDay(to, '23:59:59'));
  // Defesa: só filas da empresa (o PBX é compartilhado), casando pelo número.
  const byNum = new Map(rows.map((r) => [String(r.queue_num), r]));
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    queues: links.map((l) => {
      const r = byNum.get(l.queueNumber);
      return {
        number: l.queueNumber,
        name: l.name,
        total: n(r?.total_calls),
        answered: n(r?.answered_calls),
        missed: n(r?.missed_calls),
        abandoned: n(r?.abandoned_calls),
        answeredRate: n(r?.answered_rate),
        missedRate: n(r?.missed_rate),
        abandonedRate: n(r?.abandoned_rate),
        avgWaitAnswered: n(r?.average_waiting_time),
        avgWaitAll: n(r?.all_call_average_waiting_time),
        maxWait: n(r?.max_waiting_time),
        avgTalk: n(r?.average_talking_time),
        avgHold: n(r?.average_hold_time),
      };
    }),
  };
}

/** Leitura ao vivo com cache por empresa (painel e extensão dividem a mesma leitura). */
type LiveData = Awaited<ReturnType<typeof readLive>>;
function getLive(ctx: Ctx): Promise<LiveData> {
  let hit = liveCache.get(ctx.companyId);
  if (!hit || Date.now() - hit.at > LIVE_TTL_MS) {
    hit = { at: Date.now(), data: readLive(ctx) };
    liveCache.set(ctx.companyId, hit);
    hit.data.catch(() => liveCache.delete(ctx.companyId));
  }
  return hit.data as Promise<LiveData>;
}

type AgentAction = 'login' | 'logout' | 'pause' | 'unpause';
const AGENT_ACTIONS: AgentAction[] = ['login', 'logout', 'pause', 'unpause'];

/**
 * Ação de um agente numa fila: valida (ramal do bloco, agente desta fila, dinâmico
 * para entrar/sair, motivo existente) e executa no PBX. `self` = o próprio atendente.
 */
async function agentAction(
  ctx: Ctx, link: Link, number: string, b: { action?: string; reason?: string; autoSeconds?: number }, actor: string, self: boolean,
): Promise<void> {
  const action = b.action as AgentAction;
  if (!AGENT_ACTIONS.includes(action)) throw new HttpError(400, 'ação inválida');
  if (!extInRanges(number, ctx.ranges)) throw new HttpError(400, `ramal ${number} fora do bloco de números da empresa`);

  const q = await getQueue(ctx.creds, link.pbxQueueId);
  if (!q) throw new HttpError(404, 'a fila não existe mais no PBX');
  const isDynamic = agentOut(q.dynamic_agent_list).some((a) => a.number === number);
  const isStatic = agentOut(q.static_agent_list).some((a) => a.number === number);
  if (!isDynamic && !isStatic) throw new HttpError(400, self ? 'você não é agente desta fila' : `o ramal ${number} não é agente desta fila`);
  if ((action === 'login' || action === 'logout') && !isDynamic) {
    throw new HttpError(400, self ? 'nesta fila você é agente fixo: dá para pausar, mas não sair' : 'só agente dinâmico entra e sai da fila; agente fixo pode ser pausado');
  }

  const ext = (await findExtensionsByNumber(ctx.creds, [number])).get(number);
  if (!ext) throw new HttpError(400, `ramal ${number} não existe no PBX`);

  let reason: string | undefined, reasonText: string | undefined, autoSeconds: number | undefined;
  if (action === 'pause') {
    if (b.reason) {
      const r = (await listPauseReasons(ctx.creds)).find((p) => p.code === b.reason);
      if (!r) throw new HttpError(400, 'motivo de pausa inválido');
      reason = r.code; reasonText = r.reason;
    }
    if (b.autoSeconds !== undefined && b.autoSeconds !== 0) {
      const s = Number(b.autoSeconds);
      if (!Number.isInteger(s) || s < 10 || s > 86400) throw new HttpError(400, 'volta automática: de 10 s a 24 h');
      autoSeconds = s;
    }
  }

  if (action === 'login' || action === 'logout') await queueAgentLogin(ctx.creds, link.pbxQueueId, [ext.id], action);
  else await queueAgentPause(ctx.creds, link.pbxQueueId, [ext.id], action, { reason, autoSeconds });

  liveCache.delete(ctx.companyId); // a próxima leitura já mostra a mudança
  await audit(ctx.companyId, actor, `queue_agent_${action}`, {
    queue: link.queueNumber, agent: number, ...(self ? { self: true } : {}),
    ...(reasonText ? { reason: reasonText } : {}), ...(autoSeconds ? { autoSeconds } : {}),
  });
}

/** Ramal vinculado ao próprio atendente (a extensão nunca escolhe outro). */
async function myExtension(user: PanelToken): Promise<string> {
  const link = await prisma.extensionLink.findUnique({
    where: { companyId_helenaUserId: { companyId: user.companyId, helenaUserId: user.userId } },
  });
  if (!link) throw new HttpError(404, 'nenhum ramal vinculado a você');
  return link.extensionNumber;
}

export async function registerQueueRoutes(app: FastifyInstance): Promise<void> {
  // Filas da empresa, com a configuração lida do PBX, + ramais que podem ser agentes.
  app.get('/v1/panel/queues', { preHandler: requireAuth('view_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const ctx = await context(user, (req.query as any).companyId, 'view_queues');
      const links = await linksOf(ctx.companyId);
      const pbxQueues = await queryQueues(ctx.creds, links.map((l) => l.pbxQueueId));
      const byId = new Map(pbxQueues.map((q) => [Number(q.id), q]));

      // Nome alterado direto no PBX: atualiza o vínculo (só para listar/auditar).
      for (const l of links) {
        const q = byId.get(l.pbxQueueId);
        if (q && q.name !== l.name) { await prisma.queueLink.update({ where: { id: l.id }, data: { name: q.name } }); l.name = q.name; }
      }

      // Ramais vinculados da empresa (com nome do Comunic Chat, se der para buscar).
      const extLinks = await prisma.extensionLink.findMany({ where: { companyId: ctx.companyId }, orderBy: { extensionNumber: 'asc' } });
      const company = await prisma.company.findUnique({ where: { id: ctx.companyId }, select: { helenaApiTokenEnc: true } });
      let names = new Map<string, string>();
      if (company?.helenaApiTokenEnc) {
        try {
          names = new Map((await listAgentsCached(ctx.companyId, company.helenaApiTokenEnc)).map((a) => [a.userId, a.name ?? '']));
        } catch { /* sem nomes: a lista sai só com números */ }
      }

      const manage = await resolveTargetCompany(user, ctx.companyId, 'manage_queues');
      let playlists: string[] = [];
      if (manage) { try { playlists = await listMohPlaylists(ctx.creds); } catch { /* opcional */ } }
      const cache: ExtCache = new Map();
      return {
        canManage: Boolean(manage),
        ranges: ctx.ranges.map((r) => ({ from: r.fromExt, to: r.toExt })),
        extensions: extLinks.map((l) => ({ number: l.extensionNumber, name: names.get(l.helenaUserId) ?? '' })),
        playlists,
        items: await Promise.all(links.map((l) => queueOut(ctx, l, byId.get(l.pbxQueueId), links, cache))),
      };
    } catch (e) { return fail(req, reply, e); }
  });

  // Ao vivo: agentes (logado, pausado, em ligação...) e chamadas (esperando, em atendimento, tocando).
  app.get('/v1/panel/queues/live', { preHandler: requireAuth('view_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const ctx = await context(user, (req.query as any).companyId, 'view_queues');
      return await getLive(ctx);
    } catch (e) { return fail(req, reply, e); }
  });

  // Extensão: filas em que o PRÓPRIO atendente é agente, com o estado dele em cada uma.
  // Não exige permissão do painel: só enxerga e mexe no próprio ramal.
  app.get('/v1/me/queues', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const ext = await myExtension(user);
      const ctx = await companyCtx(user.companyId);
      const live = await getLive(ctx);
      const queues = live.queues.flatMap((q) => {
        if (!('agents' in q)) return [];
        const me = q.agents!.find((a) => a.number === ext);
        if (!me) return [];
        return [{
          id: q.id, number: q.number, name: q.name,
          type: me.type, loggedIn: me.loggedIn, paused: me.paused, pauseReason: me.pauseReason, pauseAutoSeconds: me.pauseAutoSeconds,
          waiting: q.waiting!.length,
        }];
      });
      return { extension: ext, pauseReasons: live.pauseReasons, queues };
    } catch (e) { return fail(req, reply, e); }
  });

  // Extensão: o próprio atendente entra/sai (dinâmico) ou pausa/retoma numa fila.
  app.post('/v1/me/queues/:id', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const ext = await myExtension(user);
      const link = await prisma.queueLink.findUnique({ where: { id: (req.params as any).id } });
      if (!link || link.companyId !== user.companyId) throw new HttpError(404, 'fila não encontrada');
      const ctx = await companyCtx(user.companyId);
      await agentAction(ctx, link, ext, (req.body ?? {}) as any, user.userId, true);
      return { ok: true };
    } catch (e) { return fail(req, reply, e); }
  });

  // Relatório por fila no período (?from=YYYY-MM-DD&to=YYYY-MM-DD, até 92 dias).
  app.get('/v1/panel/queues/report', { preHandler: requireAuth('view_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const q = req.query as { companyId?: string; from?: string; to?: string };
    try {
      const from = parseDay(q.from), to = parseDay(q.to);
      if (!from || !to || from > to) throw new HttpError(400, 'período inválido (from/to em AAAA-MM-DD)');
      if ((+to - +from) / 86_400_000 + 1 > REPORT_MAX_DAYS) throw new HttpError(400, `período de no máximo ${REPORT_MAX_DAYS} dias`);
      const ctx = await context(user, q.companyId, 'view_queues');
      const key = `${ctx.companyId}|${q.from}|${q.to}`;
      let hit = reportCache.get(key);
      if (!hit || Date.now() - hit.at > REPORT_TTL_MS) {
        hit = { at: Date.now(), data: readReport(ctx, from, to) };
        reportCache.set(key, hit);
        hit.data.catch(() => reportCache.delete(key));
        if (reportCache.size > 500) for (const [k, v] of reportCache) if (Date.now() - v.at > REPORT_TTL_MS) reportCache.delete(k);
      }
      return await hit.data;
    } catch (e) { return fail(req, reply, e); }
  });

  // Ação num agente da fila: entrar/sair (só dinâmico), pausar/retomar.
  app.post('/v1/panel/queues/:id/agents/:number', { preHandler: requireAuth('manage_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const { id, number } = req.params as { id: string; number: string };
    const b = (req.body ?? {}) as { action?: string; reason?: string; autoSeconds?: number };
    try {
      const link = await prisma.queueLink.findUnique({ where: { id } });
      if (!link) throw new HttpError(404, 'fila não encontrada');
      const ctx = await context(user, link.companyId, 'manage_queues');
      if (link.companyId !== ctx.companyId) throw new HttpError(403, 'fora do seu escopo');
      await agentAction(ctx, link, number, b, user.userId, false);
      return { ok: true };
    } catch (e) { return fail(req, reply, e); }
  });

  // Filas que já existem no PBX, no bloco da empresa, e ainda não estão no painel.
  app.get('/v1/panel/queues/unlinked', { preHandler: requireAuth('manage_queues') }, async (req, reply) => {
    try {
      const ctx = await context(req.user as PanelToken, (req.query as any).companyId, 'manage_queues');
      return { items: (await unlinkedQueues(ctx)).map((q) => ({ pbxQueueId: Number(q.id), number: String(q.number), name: q.name })) };
    } catch (e) { return fail(req, reply, e); }
  });

  // Traz para o painel uma fila que já existe no PBX (não muda nada no PBX).
  app.post('/v1/panel/queues/import', { preHandler: requireAuth('manage_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as { pbxQueueId?: number; companyId?: string };
    try {
      const ctx = await context(user, b.companyId, 'manage_queues');
      const id = Number(b.pbxQueueId);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'pbxQueueId inválido');
      const q = await getQueue(ctx.creds, id);
      if (!q) throw new HttpError(404, 'fila não encontrada no PBX');
      if (!extInRanges(String(q.number), ctx.ranges)) throw new HttpError(400, `fila ${q.number} fora do bloco de números da empresa`);
      const taken = await prisma.queueLink.findFirst({ where: { pbxId: ctx.pbxId, OR: [{ pbxQueueId: id }, { queueNumber: String(q.number) }] } });
      if (taken) throw new HttpError(409, `a fila ${q.number} já está vinculada`);
      const link = await prisma.queueLink.create({
        data: { companyId: ctx.companyId, pbxId: ctx.pbxId, pbxQueueId: id, queueNumber: String(q.number), name: q.name, createdBy: user.userId },
      });
      await audit(ctx.companyId, user.userId, 'queue_import', { number: q.number, name: q.name, pbxQueueId: id });
      return queueOut(ctx, link, q, await linksOf(ctx.companyId), new Map());
    } catch (e) { return fail(req, reply, e); }
  });

  // Cria a fila no PBX e vincula à empresa.
  app.post('/v1/panel/queues', { preHandler: requireAuth('manage_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as any;
    try {
      const ctx = await context(user, b.companyId, 'manage_queues');
      const input = parseInput(b, true);
      const number = input.number!;
      if (!extInRanges(number, ctx.ranges)) throw new HttpError(400, `número ${number} fora do bloco de números da empresa`);
      if (await prisma.queueLink.findFirst({ where: { pbxId: ctx.pbxId, queueNumber: number } })) {
        throw new HttpError(409, `a fila ${number} já existe no painel`);
      }
      const ids = await resolveAgents(ctx, input);
      const failure = await resolveFailure(ctx, input.failure ?? { type: 'end_call' });
      const body: Record<string, unknown> = {
        number,
        name: input.name,
        max_wait_time: 0,
        ...(await optionsBody(ctx, input)),
        ...failure,
        static_agent_list: refs(input.staticAgents ?? [], ids),
        dynamic_agent_list: refs(input.dynamicAgents ?? [], ids),
        manager_list: refs(input.managers ?? [], ids, undefined, false),
      };

      let pbxQueueId: number;
      try {
        pbxQueueId = await createQueue(ctx.creds, body);
      } catch (e) {
        // Sem resposta: o PBX pode ter criado. Só assume a fila se for a nossa (mesmo nome).
        if (!(e instanceof PbxApiError) || !e.uncertain) throw e;
        const found = await findQueueByNumber(ctx.creds, number);
        if (!found || found.name !== input.name) throw new HttpError(502, 'o PBX não respondeu; confira a lista antes de tentar de novo');
        pbxQueueId = Number(found.id);
      }

      let link;
      try {
        link = await prisma.queueLink.create({
          data: { companyId: ctx.companyId, pbxId: ctx.pbxId, pbxQueueId, queueNumber: number, name: input.name!, createdBy: user.userId },
        });
      } catch (e) {
        // Não deixa fila órfã no PBX se o vínculo não foi gravado.
        await deleteQueue(ctx.creds, pbxQueueId).catch(() => undefined);
        throw e;
      }
      const { number: _n, ...rest } = input;
      await audit(ctx.companyId, user.userId, 'queue_create', {
        number, ...rest, failure: input.failure ?? { type: 'end_call' },
      });
      return queueOut(ctx, link, (await getQueue(ctx.creds, pbxQueueId)) ?? undefined, await linksOf(ctx.companyId), new Map());
    } catch (e) { return fail(req, reply, e); }
  });

  // Edita a fila. Só os campos enviados mudam; listas enviadas substituem as atuais.
  app.patch('/v1/panel/queues/:id', { preHandler: requireAuth('manage_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as any;
    try {
      const link = await prisma.queueLink.findUnique({ where: { id: (req.params as any).id } });
      if (!link) throw new HttpError(404, 'fila não encontrada');
      const ctx = await context(user, link.companyId, 'manage_queues');
      if (link.companyId !== ctx.companyId) throw new HttpError(403, 'fora do seu escopo');
      if (b.number !== undefined) throw new HttpError(400, 'o número da fila não pode ser alterado');
      const input = parseInput(b, false);

      const current = await getQueue(ctx.creds, link.pbxQueueId);
      if (!current) throw new HttpError(404, 'a fila não existe mais no PBX');
      // Fixo e dinâmico não podem se cruzar considerando também a lista que NÃO foi enviada.
      const staticNums = input.staticAgents ?? agentOut(current.static_agent_list).map((a) => a.number);
      const dynamicNums = input.dynamicAgents ?? agentOut(current.dynamic_agent_list).map((a) => a.number);
      const both = staticNums.filter((n) => dynamicNums.includes(n));
      if (both.length) throw new HttpError(400, `ramal ${both[0]} não pode ser agente fixo e dinâmico ao mesmo tempo`);

      const ids = await resolveAgents(ctx, input);
      const body: Record<string, unknown> = await optionsBody(ctx, input);
      if (input.name !== undefined) body.name = input.name;
      if (input.failure) Object.assign(body, await resolveFailure(ctx, input.failure, link.pbxQueueId));
      if (input.staticAgents) body.static_agent_list = refs(input.staticAgents, ids, current.static_agent_list);
      if (input.dynamicAgents) body.dynamic_agent_list = refs(input.dynamicAgents, ids, current.dynamic_agent_list);
      if (input.managers) body.manager_list = refs(input.managers, ids, undefined, false);
      if (!Object.keys(body).length) throw new HttpError(400, 'nada para alterar');

      await updateQueue(ctx.creds, link.pbxQueueId, body);
      if (input.name !== undefined) await prisma.queueLink.update({ where: { id: link.id }, data: { name: input.name } });
      await audit(ctx.companyId, user.userId, 'queue_update', { number: link.queueNumber, ...input });
      return queueOut(ctx, { ...link, name: input.name ?? link.name }, (await getQueue(ctx.creds, link.pbxQueueId)) ?? undefined, await linksOf(ctx.companyId), new Map());
    } catch (e) { return fail(req, reply, e); }
  });

  // Exclui a fila do PBX (padrão) ou só tira do painel (?keepOnPbx=1).
  app.delete('/v1/panel/queues/:id', { preHandler: requireAuth('manage_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const keepOnPbx = (req.query as any).keepOnPbx === '1';
    try {
      const link = await prisma.queueLink.findUnique({ where: { id: (req.params as any).id } });
      if (!link) throw new HttpError(404, 'fila não encontrada');
      const ctx = await context(user, link.companyId, 'manage_queues');
      if (link.companyId !== ctx.companyId) throw new HttpError(403, 'fora do seu escopo');
      // Outra fila da empresa manda para esta? Avisa antes de quebrar o destino dela.
      if (!keepOnPbx) {
        const others = (await linksOf(ctx.companyId)).filter((l) => l.id !== link.id);
        const qs = await queryQueues(ctx.creds, others.map((l) => l.pbxQueueId));
        const dep = qs.find((q) => q.fail_dest === 'queue' && Number(q.fail_dest_value) === link.pbxQueueId);
        if (dep) throw new HttpError(409, `a fila ${dep.number} manda chamadas para esta quando a espera acaba; troque o destino dela antes`);
      }
      const result = keepOnPbx ? 'kept' : await deleteQueue(ctx.creds, link.pbxQueueId);
      await prisma.queueLink.delete({ where: { id: link.id } });
      await audit(ctx.companyId, user.userId, keepOnPbx ? 'queue_unlink' : 'queue_delete', {
        number: link.queueNumber, name: link.name, pbxQueueId: link.pbxQueueId, pbx: result,
      });
      return { ok: true, pbx: result };
    } catch (e) { return fail(req, reply, e); }
  });
}
