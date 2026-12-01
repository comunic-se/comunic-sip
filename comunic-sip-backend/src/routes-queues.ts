// Filas do PBX (fase 1): listar, criar, editar, excluir e importar filas da empresa.
//
// A configuração vive no PBX (fonte da verdade); o banco guarda só o vínculo
// empresa -> fila (queue_link). O número da fila e os agentes precisam estar no
// bloco de números da empresa (extension_range), que no Yeastar vale para ramal,
// fila, grupo, IVR e fluxo de chamada.
//
// Comportamento do PBX confirmado em 01/12/2026 (Claude outputs/teste-filas-pbx.mjs):
//   - create devolve { id }; número já usado por QUALQUER objeto -> 40003 com
//     duplicate_field_list (ver describeDuplicate);
//   - update: campo omitido fica como está; lista enviada substitui (na ordem enviada);
//   - delete de fila inexistente -> 60001.
//
// Fase 1: o destino quando ninguém atende é sempre "encerrar" (end_call) nas filas
// criadas aqui; filas importadas mantêm o destino que já têm (o painel não o altera).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from './db.js';
import { requireAuth, type PanelToken } from './auth.js';
import { decryptSecret } from './crypto.js';
import { listAgentsCached } from './helena-admin.js';
import { resolveTargetCompany, extInRanges } from './routes-panel.js';
import type { Permission } from './rbac.js';
import {
  PbxApiError, describeDuplicate, openapiGet,
  findExtensionsByNumber, queryQueues, getQueue, findQueueByNumber, createQueue, updateQueue, deleteQueue,
  RING_STRATEGIES, MAX_WAIT_LIMIT,
  type PbxCreds, type PbxQueue, type PbxQueueAgent, type QueueAgentRef, type RingStrategy,
} from './yeastar.js';

type Range = { fromExt: string; toExt: string };
interface Ctx { companyId: string; pbxId: string; creds: PbxCreds; ranges: Range[] }

class HttpError { constructor(readonly code: number, readonly msg: string) {} }

/** Empresa alvo + credenciais da OpenAPI do PBX dela. */
async function context(user: PanelToken, requested: string | undefined, perm: Permission): Promise<Ctx> {
  const target = await resolveTargetCompany(user, requested, perm);
  if (!target) throw new HttpError(403, 'fora do seu escopo');
  const company = await prisma.company.findUnique({ where: { id: target.companyId }, include: { pbx: true, ranges: true } });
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

function queueOut(link: { id: string; pbxQueueId: number; queueNumber: string; name: string }, q: PbxQueue | undefined) {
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
    failDest: q.fail_dest ?? null,
    staticAgents: agentOut(q.static_agent_list),
    dynamicAgents: agentOut(q.dynamic_agent_list),
    managers: agentOut(q.manager_list),
    missing: false,
  };
}

// ---------------------------------------------------------------------------
// Validação do corpo
// ---------------------------------------------------------------------------

interface QueueInput {
  number?: string;
  name?: string;
  ringStrategy?: RingStrategy;
  maxWait?: number;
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
  if (b.maxWait !== undefined) {
    const w = Number(b.maxWait);
    if (!Number.isInteger(w) || w < 0 || w > MAX_WAIT_LIMIT) throw new HttpError(400, 'tempo máximo de espera inválido');
    out.maxWait = w;
  }
  out.staticAgents = numberList(b.staticAgents, 'Agentes fixos');
  out.dynamicAgents = numberList(b.dynamicAgents, 'Agentes dinâmicos');
  out.managers = numberList(b.managers, 'Gerentes');
  const both = (out.staticAgents ?? []).filter((n) => (out.dynamicAgents ?? []).includes(n));
  if (both.length) throw new HttpError(400, `ramal ${both[0]} não pode ser agente fixo e dinâmico ao mesmo tempo`);
  return out;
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
  const linked = new Set(
    (await prisma.queueLink.findMany({ where: { pbxId: ctx.pbxId }, select: { pbxQueueId: true } })).map((l) => l.pbxQueueId),
  );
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

export async function registerQueueRoutes(app: FastifyInstance): Promise<void> {
  // Filas da empresa, com a configuração lida do PBX, + ramais que podem ser agentes.
  app.get('/v1/panel/queues', { preHandler: requireAuth('view_queues') }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const ctx = await context(user, (req.query as any).companyId, 'view_queues');
      const links = await prisma.queueLink.findMany({ where: { companyId: ctx.companyId }, orderBy: { queueNumber: 'asc' } });
      const pbxQueues = await queryQueues(ctx.creds, links.map((l) => l.pbxQueueId));
      const byId = new Map(pbxQueues.map((q) => [Number(q.id), q]));

      // Nome alterado direto no PBX: atualiza o vínculo (só para listar/auditar).
      for (const l of links) {
        const q = byId.get(l.pbxQueueId);
        if (q && q.name !== l.name) await prisma.queueLink.update({ where: { id: l.id }, data: { name: q.name } });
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
      return {
        canManage: Boolean(manage),
        ranges: ctx.ranges.map((r) => ({ from: r.fromExt, to: r.toExt })),
        extensions: extLinks.map((l) => ({ number: l.extensionNumber, name: names.get(l.helenaUserId) ?? '' })),
        items: links.map((l) => queueOut(l, byId.get(l.pbxQueueId))),
      };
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
      return queueOut(link, q);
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
      const body: Record<string, unknown> = {
        number,
        name: input.name,
        ring_strategy: input.ringStrategy,
        fail_dest: 'end_call',
        max_wait_time: input.maxWait ?? 0,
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
      await audit(ctx.companyId, user.userId, 'queue_create', {
        number, name: input.name, ringStrategy: input.ringStrategy, maxWait: input.maxWait ?? 0,
        staticAgents: input.staticAgents ?? [], dynamicAgents: input.dynamicAgents ?? [], managers: input.managers ?? [],
      });
      return queueOut(link, (await getQueue(ctx.creds, pbxQueueId)) ?? undefined);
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
      const body: Record<string, unknown> = {};
      if (input.name !== undefined) body.name = input.name;
      if (input.ringStrategy !== undefined) body.ring_strategy = input.ringStrategy;
      if (input.maxWait !== undefined) body.max_wait_time = input.maxWait;
      if (input.staticAgents) body.static_agent_list = refs(input.staticAgents, ids, current.static_agent_list);
      if (input.dynamicAgents) body.dynamic_agent_list = refs(input.dynamicAgents, ids, current.dynamic_agent_list);
      if (input.managers) body.manager_list = refs(input.managers, ids, undefined, false);
      if (!Object.keys(body).length) throw new HttpError(400, 'nada para alterar');

      await updateQueue(ctx.creds, link.pbxQueueId, body);
      if (input.name !== undefined) await prisma.queueLink.update({ where: { id: link.id }, data: { name: input.name } });
      await audit(ctx.companyId, user.userId, 'queue_update', { number: link.queueNumber, ...input });
      return queueOut({ ...link, name: input.name ?? link.name }, (await getQueue(ctx.creds, link.pbxQueueId)) ?? undefined);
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
      const result = keepOnPbx ? 'kept' : await deleteQueue(ctx.creds, link.pbxQueueId);
      await prisma.queueLink.delete({ where: { id: link.id } });
      await audit(ctx.companyId, user.userId, keepOnPbx ? 'queue_unlink' : 'queue_delete', {
        number: link.queueNumber, name: link.name, pbxQueueId: link.pbxQueueId, pbx: result,
      });
      return { ok: true, pbx: result };
    } catch (e) { return fail(req, reply, e); }
  });
}
