// Disparador de ligações: campanhas, números, comandos e relatório.
// Ver docs/disparador-de-ligacoes.md. O motor fica em dialer.ts.
//
// Acesso:
//   - run_dialer:    campanhas no PRÓPRIO ramal (quem é dono ou criou a campanha);
//   - view_dialer:   ver campanhas e relatórios de todos da empresa;
//   - manage_dialer: criar/rodar/pausar/excluir campanhas de qualquer atendente da empresa.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from './db.js';
import { requireAuth, type PanelToken } from './auth.js';
import { effectiveScope } from './rbac.js';
import { resolveTargetCompany } from './routes-panel.js';
import { listAgentsCached } from './helena-admin.js';
import { getPresence } from './presence.js';
import { helenaToken, panels, publicBase, HttpError as CrmHttpError } from './routes-crm.js';
import { LIMITS } from './rate-limit.js';
import { TZ_MIN, scopedWhere, nameMap } from './routes-calls.js';
import {
  DialerError, parseList, companyCtx, liveState, isRunning, startRunner, requestPause,
} from './dialer.js';

const MAX_TARGETS = 5000;
const STATUS_PT: Record<string, string> = {
  PENDING: 'Na fila', DIALING: 'Discando', ANSWERED: 'Atendeu', NO_ANSWER: 'Não atendeu', ERROR: 'Erro', INTERRUPTED: 'Interrompido',
};
const UNANSWERED = ['NO_ANSWER', 'ERROR', 'INTERRUPTED'];

class HttpError { constructor(readonly code: number, readonly msg: string) {} }

function fail(req: FastifyRequest, reply: FastifyReply, e: unknown) {
  if (e instanceof HttpError || e instanceof CrmHttpError) return reply.code(e.code).send({ error: e.msg });
  if (e instanceof DialerError) return reply.code(e.code).send({ error: e.message });
  req.log.error(e);
  return reply.code(500).send({ error: 'falha inesperada' });
}

async function audit(companyId: string, actor: string, action: string, payload: Record<string, unknown>) {
  await prisma.auditLog.create({ data: { companyId, actor, action, payload: payload as any } });
}

type Campaign = NonNullable<Awaited<ReturnType<typeof prisma.dialCampaign.findUnique>>>;

/** A campanha, se a pessoa puder ver (write=false) ou mexer (write=true). */
async function load(user: PanelToken, id: string, write: boolean): Promise<Campaign> {
  const c = /^[0-9a-f-]{36}$/i.test(id) ? await prisma.dialCampaign.findUnique({ where: { id } }) : null;
  if (!c) throw new HttpError(404, 'campanha não encontrada');
  const own = c.companyId === user.companyId && (c.ownerUserId === user.userId || c.createdBy === user.userId);
  if (own && (await effectiveScope(user, 'run_dialer'))) return c;
  if (await resolveTargetCompany(user, c.companyId, 'manage_dialer')) return c;
  if (!write && (await resolveTargetCompany(user, c.companyId, 'view_dialer'))) return c;
  throw new HttpError(404, 'campanha não encontrada');
}

async function counts(ids: string[]) {
  const rows = ids.length ? await prisma.dialTarget.groupBy({ by: ['campaignId', 'status'], where: { campaignId: { in: ids } }, _count: { _all: true } }) : [];
  const out = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const m = out.get(r.campaignId) ?? { total: 0 };
    m[r.status] = r._count._all; m.total += r._count._all;
    out.set(r.campaignId, m);
  }
  return out;
}

async function nameMapOf(companyId: string): Promise<Map<string, string>> {
  const co = await prisma.company.findUnique({ where: { id: companyId }, select: { helenaApiTokenEnc: true } });
  if (!co?.helenaApiTokenEnc) return new Map();
  const agents = await listAgentsCached(companyId, co.helenaApiTokenEnc).catch(() => []);
  return new Map(agents.map((a) => [a.userId, a.name ?? '']));
}

function campaignOut(c: Campaign, n: Record<string, number> | undefined, names: Map<string, string>) {
  const k = n ?? { total: 0 };
  return {
    id: c.id, name: c.name, status: c.status, running: isRunning(c.id),
    ownerUserId: c.ownerUserId, ownerName: names.get(c.ownerUserId) ?? null, extension: c.extension,
    createdBy: c.createdBy, createdByName: names.get(c.createdBy) ?? null,
    ringSeconds: c.ringSeconds, intervalSec: c.intervalSec, hourStart: c.hourStart, hourEnd: c.hourEnd, dialPrefix: c.dialPrefix,
    crm: c.crmStepId ? { panelId: c.crmPanelId, panelTitle: c.crmPanelTitle, stepId: c.crmStepId, stepTitle: c.crmStepTitle, ...((c.crmOpts ?? {}) as object) } : null,
    lastError: c.lastError, createdAt: c.createdAt, startedAt: c.startedAt, finishedAt: c.finishedAt,
    counts: {
      total: k.total ?? 0, pending: k.PENDING ?? 0, dialing: k.DIALING ?? 0, answered: k.ANSWERED ?? 0,
      noAnswer: k.NO_ANSWER ?? 0, error: k.ERROR ?? 0, interrupted: k.INTERRUPTED ?? 0,
    },
  };
}

const clampInt = (v: unknown, label: string, min: number, max: number, def: number) => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label}: de ${min} a ${max}`);
  return n;
};
const hhmm = (v: unknown, label: string) => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new HttpError(400, `${label}: use HH:MM`);
  return s;
};

/** Configurações vindas do corpo (criar ou editar). */
async function settings(companyId: string, b: any, creating: boolean) {
  const out: Record<string, unknown> = {};
  if (creating || b.name !== undefined) {
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 80) throw new HttpError(400, 'nome da campanha: de 1 a 80 caracteres');
    out.name = name;
  }
  if (creating || b.ringSeconds !== undefined) out.ringSeconds = clampInt(b.ringSeconds, 'Tempo de toque (s)', 10, 120, 30);
  if (creating || b.intervalSec !== undefined) out.intervalSec = clampInt(b.intervalSec, 'Intervalo entre ligações (s)', 0, 600, 3);
  if (creating || b.hourStart !== undefined || b.hourEnd !== undefined) {
    const hs = hhmm(b.hourStart, 'Início'), he = hhmm(b.hourEnd, 'Fim');
    if (!!hs !== !!he) throw new HttpError(400, 'informe início e fim do horário, ou nenhum dos dois');
    if (hs && he && hs >= he) throw new HttpError(400, 'o horário de início precisa ser antes do fim');
    out.hourStart = hs; out.hourEnd = he;
  }
  if (creating || b.dialPrefix !== undefined) {
    const p = String(b.dialPrefix ?? '').trim();
    if (!/^[\d*#]{0,6}$/.test(p)) throw new HttpError(400, 'prefixo: até 6 dígitos');
    out.dialPrefix = p;
  }
  if (creating || b.crm !== undefined) {
    const crm = b.crm;
    if (!crm || !crm.stepId) {
      Object.assign(out, { crmPanelId: null, crmPanelTitle: null, crmStepId: null, crmStepTitle: null, crmOpts: null });
    } else {
      const token = await helenaToken(companyId);
      const plist = await panels(companyId, token);
      const panel = plist.find((p) => p.steps.some((s) => s.id === String(crm.stepId)));
      const step = panel?.steps.find((s) => s.id === String(crm.stepId));
      if (!panel || !step) throw new HttpError(400, 'painel/etapa do CRM inválidos');
      Object.assign(out, {
        crmPanelId: panel.id, crmPanelTitle: panel.title, crmStepId: step.id, crmStepTitle: step.title,
        crmOpts: { details: true, link: true, transcript: !!crm.transcript, audio: !!crm.audio },
      });
    }
  }
  return out;
}

/** Acrescenta números à campanha (sem repetir). */
async function addTargets(campaignId: string, text: string) {
  const { items, ignored } = parseList(text);
  const existing = await prisma.dialTarget.findMany({ where: { campaignId }, select: { phone: true, position: true } });
  const have = new Set(existing.map((t) => t.phone));
  let pos = existing.reduce((m, t) => Math.max(m, t.position), 0);
  const fresh: { campaignId: string; phone: string; name: string | null; position: number }[] = [];
  let repeated = 0;
  for (const it of items) {
    if (have.has(it.phone)) { repeated++; continue; }
    have.add(it.phone);
    fresh.push({ campaignId, phone: it.phone, name: it.name || null, position: ++pos });
  }
  if (existing.length + fresh.length > MAX_TARGETS) throw new HttpError(400, `uma campanha aceita até ${MAX_TARGETS} números`);
  if (fresh.length) await prisma.dialTarget.createMany({ data: fresh, skipDuplicates: true });
  return { added: fresh.length, repeated, ignored };
}

const last8 = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '').slice(-8);
const MATCH_WINDOW_MS = 10 * 60_000;

/**
 * Chamada do histórico (CDR) de cada número atendido, no formato da tela Chamadas, para
 * ouvir, baixar, ver a transcrição e anotar no CRM. Pelo número externo e pelo horário da
 * discagem (o mais próximo, até 10 min). Só chamadas no escopo de "Ver chamadas" da pessoa;
 * as próprias ações conferem de novo as permissões delas.
 */
async function callsFor(user: PanelToken, companyId: string, rows: { id: string; phone: string; status: string; lastAt: Date | null; pbxCallId: string | null }[]) {
  const out = new Map<string, any>();
  const want = rows.filter((t) => t.status === 'ANSWERED' && t.lastAt);
  if (!want.length) return out;
  const sw = await scopedWhere(user, 'view_cdr', { companyId } as any);
  if (!sw) return out;
  const times = want.map((t) => +t.lastAt!);
  const calls = await prisma.call.findMany({
    where: { AND: [sw.where, {
      companyId, direction: { in: ['Outbound', 'Inbound'] },
      startedAt: { gte: new Date(Math.min(...times) - MATCH_WINDOW_MS), lte: new Date(Math.max(...times) + MATCH_WINDOW_MS) },
    }] },
    include: { _count: { select: { transcripts: true } } },
    orderBy: { startedAt: 'asc' }, take: 1000,
  });
  if (!calls.length) return out;
  const names = await nameMap(companyId);
  const used = new Set<string>();
  for (const t of want) {
    const ext = (c: (typeof calls)[number]) => (c.direction === 'Inbound' ? c.fromNumber : c.toNumber);
    const cand = calls.filter((c) => !used.has(c.id) && c.startedAt && last8(ext(c)) === last8(t.phone) && Math.abs(+c.startedAt - +t.lastAt!) <= MATCH_WINDOW_MS);
    const best = cand.find((c) => t.pbxCallId && c.callId === t.pbxCallId)
      ?? cand.sort((a, b) => Math.abs(+a.startedAt! - +t.lastAt!) - Math.abs(+b.startedAt! - +t.lastAt!))[0];
    if (!best) continue;
    used.add(best.id);
    out.set(t.id, {
      id: best.id, startedAt: best.startedAt, direction: best.direction, status: best.status,
      fromNumber: best.fromNumber, fromName: best.fromName, toNumber: best.toNumber, toName: best.toName,
      extension: best.extensionNumber, agent: best.helenaUserId ? names.get(best.helenaUserId) ?? null : null,
      talk: best.talkDuration, hasRecording: best.recordingId != null, hasTranscript: best._count.transcripts > 0,
    });
  }
  return out;
}

const csvCell = (v: unknown) => { const s = String(v ?? ''); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const brTime = (d: Date | null) => (d ? new Date(+d + TZ_MIN * 60_000).toISOString().replace('T', ' ').slice(0, 16).replace(/^(\d{4})-(\d{2})-(\d{2})/, '$3/$2/$1') : '');

export async function registerDialerRoutes(app: FastifyInstance): Promise<void> {
  // O que a pessoa pode, o próprio ramal, atendentes (para quem gerencia) e painéis do CRM.
  app.get('/v1/dialer/options', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const [run, view, manage] = await Promise.all([
        effectiveScope(user, 'run_dialer'), effectiveScope(user, 'view_dialer'), effectiveScope(user, 'manage_dialer'),
      ]);
      if (!run && !view && !manage) throw new HttpError(403, 'você não tem acesso ao disparador');
      const company = await prisma.company.findUnique({ where: { id: user.companyId } });
      const links = await prisma.extensionLink.findMany({ where: { companyId: user.companyId } });
      const mine = links.find((l) => l.helenaUserId === user.userId)?.extensionNumber ?? null;
      let agents: { userId: string; name: string; extension: string; status: string }[] = [];
      if (manage) {
        const names = await nameMapOf(user.companyId);
        agents = links.map((l) => ({ userId: l.helenaUserId, name: names.get(l.helenaUserId) ?? `Ramal ${l.extensionNumber}`, extension: l.extensionNumber, status: getPresence(user.companyId, l.helenaUserId).status }))
          .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
      }
      let crmPanels: { id: string; title: string; steps: { id: string; title: string }[] }[] = [];
      let crmError: string | null = null;
      if (company?.helenaApiTokenEnc) {
        try { crmPanels = (await panels(user.companyId, await helenaToken(user.companyId))).filter((p) => p.steps.length); }
        catch (e) { crmError = e instanceof CrmHttpError ? e.msg : 'falha ao ler os painéis do CRM'; }
      } else crmError = 'token da API do Comunic Chat não configurado para esta empresa';
      const [play, dl, exp] = await Promise.all([effectiveScope(user, 'view_transcript'), effectiveScope(user, 'download_recording'), effectiveScope(user, 'export_dialer')]);
      return {
        can: { run: !!run, view: !!view, manage: !!manage, transcript: !!play, audio: !!dl, export: !!exp },
        me: { userId: user.userId, extension: mine, status: getPresence(user.companyId, user.userId).status },
        agents, crm: { panels: crmPanels, error: crmError },
      };
    } catch (e) { return fail(req, reply, e); }
  });

  // Extensão: campanhas no MEU ramal que estão discando ou pausadas no meio (faixa com
  // Pausar/Continuar) e o número em curso (identificar a chamada e abrir o card).
  app.get('/v1/me/dialer', { preHandler: requireAuth() }, async (req) => {
    const user = req.user as PanelToken;
    const list = await prisma.dialCampaign.findMany({
      where: { companyId: user.companyId, ownerUserId: user.userId, status: { in: ['RUNNING', 'READY'] } },
      orderBy: { updatedAt: 'desc' }, take: 10,
    });
    const n = await counts(list.map((c) => c.id));
    const items = list
      .filter((c) => isRunning(c.id) || (c.startedAt && (n.get(c.id)?.PENDING ?? 0) > 0))
      .slice(0, 3)
      .map((c) => {
        const k = n.get(c.id) ?? { total: 0 };
        const l = liveState(c.id);
        return {
          id: c.id, name: c.name, running: l.running, pausing: l.pausing, phase: l.phase, message: l.message,
          counts: { total: k.total ?? 0, pending: k.PENDING ?? 0, answered: k.ANSWERED ?? 0 },
          current: l.current,
        };
      });
    return { items, canRun: !!(await effectiveScope(user, 'run_dialer')) };
  });

  // Campanhas que a pessoa vê (empresa inteira com view/manage; senão as próprias).
  app.get('/v1/dialer/campaigns', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const q = req.query as { companyId?: string; mine?: string };
      const all = (await resolveTargetCompany(user, q.companyId, 'view_dialer')) ?? (await resolveTargetCompany(user, q.companyId, 'manage_dialer'));
      let where: any;
      if (all && q.mine !== '1') where = { companyId: all.companyId };
      else if (await effectiveScope(user, 'run_dialer')) where = { companyId: user.companyId, OR: [{ ownerUserId: user.userId }, { createdBy: user.userId }] };
      else throw new HttpError(403, 'você não tem acesso ao disparador');
      const list = await prisma.dialCampaign.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 });
      const [n, names] = await Promise.all([counts(list.map((c) => c.id)), nameMapOf(where.companyId)]);
      return { items: list.map((c) => campaignOut(c, n.get(c.id), names)) };
    } catch (e) { return fail(req, reply, e); }
  });

  // Cria a campanha (opcionalmente já com a lista).
  app.post('/v1/dialer/campaigns', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as any;
    try {
      const owner = String(b.ownerUserId || user.userId);
      if (owner === user.userId) {
        if (!(await effectiveScope(user, 'run_dialer')) && !(await effectiveScope(user, 'manage_dialer'))) throw new HttpError(403, 'você não pode criar campanhas');
      } else if (!(await resolveTargetCompany(user, undefined, 'manage_dialer'))) {
        throw new HttpError(403, 'só quem gerencia o disparador cria campanhas para outra pessoa');
      }
      const link = await prisma.extensionLink.findUnique({ where: { companyId_helenaUserId: { companyId: user.companyId, helenaUserId: owner } } });
      if (!link) throw new HttpError(400, owner === user.userId ? 'você não tem ramal vinculado' : 'o atendente escolhido não tem ramal vinculado');
      const data = await settings(user.companyId, b, true);
      const c = await prisma.dialCampaign.create({
        data: { ...(data as any), companyId: user.companyId, ownerUserId: owner, extension: link.extensionNumber, createdBy: user.userId },
      });
      const added = b.text ? await addTargets(c.id, String(b.text)) : { added: 0, repeated: 0, ignored: 0 };
      await audit(c.companyId, user.userId, 'dialer_campaign_create', { campaignId: c.id, name: c.name, owner, extension: c.extension, targets: added.added, crmStepId: c.crmStepId });
      const names = await nameMapOf(c.companyId);
      return { ...campaignOut(c, (await counts([c.id])).get(c.id), names), added };
    } catch (e) { return fail(req, reply, e); }
  });

  app.get('/v1/dialer/campaigns/:id', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, false);
      const names = await nameMapOf(c.companyId);
      return { ...campaignOut(c, (await counts([c.id])).get(c.id), names), live: liveState(c.id), canWrite: await load(user, c.id, true).then(() => true, () => false) };
    } catch (e) { return fail(req, reply, e); }
  });

  // Edita as configurações (parada).
  app.patch('/v1/dialer/campaigns/:id', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      if (isRunning(c.id)) throw new HttpError(409, 'pause a campanha antes de alterar');
      const data = await settings(c.companyId, req.body ?? {}, false);
      const u = await prisma.dialCampaign.update({ where: { id: c.id }, data: data as any });
      await audit(c.companyId, user.userId, 'dialer_campaign_update', { campaignId: c.id, ...data });
      return campaignOut(u, (await counts([c.id])).get(c.id), await nameMapOf(c.companyId));
    } catch (e) { return fail(req, reply, e); }
  });

  app.delete('/v1/dialer/campaigns/:id', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      if (isRunning(c.id)) throw new HttpError(409, 'pause a campanha antes de excluir');
      // O histórico de ligações não se apaga: só campanha que ainda não discou nenhum número.
      if (await prisma.dialTarget.count({ where: { campaignId: c.id, attempts: { gt: 0 } } })) {
        throw new HttpError(409, 'esta campanha já tem histórico de ligações e não pode ser excluída');
      }
      await prisma.dialCampaign.delete({ where: { id: c.id } });
      await audit(c.companyId, user.userId, 'dialer_campaign_delete', { campaignId: c.id, name: c.name });
      return { ok: true };
    } catch (e) { return fail(req, reply, e); }
  });

  // Acrescenta números (colar do Excel ou conteúdo do CSV).
  app.post('/v1/dialer/campaigns/:id/targets', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      const text = String((req.body as any)?.text ?? '');
      if (text.length > 2_000_000) throw new HttpError(400, 'lista grande demais');
      const r = await addTargets(c.id, text);
      if (r.added && c.status === 'DONE') await prisma.dialCampaign.update({ where: { id: c.id }, data: { status: 'READY' } });
      await audit(c.companyId, user.userId, 'dialer_targets_add', { campaignId: c.id, ...r });
      return r;
    } catch (e) { return fail(req, reply, e); }
  });

  // Números da campanha com o resultado.
  app.get('/v1/dialer/campaigns/:id/targets', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, false);
      const q = req.query as { status?: string; q?: string; page?: string; pageSize?: string };
      const pageSize = Math.min(200, Math.max(10, Number(q.pageSize) || 50));
      const page = Math.max(1, Number(q.page) || 1);
      const where: any = { campaignId: c.id };
      if (q.status === 'UNANSWERED') where.status = { in: UNANSWERED };
      else if (q.status && STATUS_PT[q.status]) where.status = q.status;
      const term = String(q.q ?? '').trim();
      if (term) where.OR = [{ phone: { contains: term.replace(/\D/g, '') || term } }, { name: { contains: term, mode: 'insensitive' } }];
      const [total, rows] = await Promise.all([
        prisma.dialTarget.count({ where }),
        prisma.dialTarget.findMany({ where, orderBy: { position: 'asc' }, skip: (page - 1) * pageSize, take: pageSize }),
      ]);
      const calls = await callsFor(user, c.companyId, rows);
      return {
        total, page, pageSize,
        items: rows.map((t) => ({
          id: t.id, phone: t.phone, name: t.name, status: t.status, statusText: STATUS_PT[t.status] ?? t.status, detail: t.detail,
          attempts: t.attempts, lastAt: t.lastAt, talkSeconds: t.talkSeconds, cardId: t.cardId, cardKey: t.cardKey, cardError: t.cardError,
          call: calls.get(t.id) ?? null,
        })),
      };
    } catch (e) { return fail(req, reply, e); }
  });

  // Inicia/continua. Quem inicia é o "dono" das anotações no CRM (escopo e permissões dele).
  app.post('/v1/dialer/campaigns/:id/start', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      if (isRunning(c.id)) return { ok: true };
      const link = await prisma.extensionLink.findUnique({ where: { companyId_helenaUserId: { companyId: c.companyId, helenaUserId: c.ownerUserId } } });
      if (link?.extensionNumber !== c.extension) throw new HttpError(409, `o ramal ${c.extension} não está mais vinculado ao atendente desta campanha`);
      const other = await prisma.dialCampaign.findFirst({ where: { companyId: c.companyId, extension: c.extension, status: 'RUNNING', id: { not: c.id } } });
      if (other) throw new HttpError(409, `o ramal ${c.extension} já está discando a campanha "${other.name}"`);
      if (!(await prisma.dialTarget.count({ where: { campaignId: c.id, status: 'PENDING' } }))) throw new HttpError(400, 'não há números na fila desta campanha');
      await companyCtx(c.companyId); // API do PBX configurada
      const opts = (c.crmOpts ?? {}) as { transcript?: boolean; audio?: boolean };
      if (c.crmStepId) {
        await helenaToken(c.companyId);
        if (!(await effectiveScope(user, 'send_to_crm'))) throw new HttpError(403, 'criar card exige a permissão "Enviar ao CRM": peça ao gestor ou tire o card da campanha');
        if (opts.transcript && !(await effectiveScope(user, 'view_transcript'))) throw new HttpError(403, 'você não pode enviar transcrições: desligue essa opção da campanha');
        if (opts.audio && !(await effectiveScope(user, 'download_recording'))) throw new HttpError(403, 'anexar o áudio exige permissão de baixar gravações: desligue essa opção da campanha');
      }
      const { iat: _i, exp: _e, ...actor } = user as PanelToken & { iat?: number; exp?: number };
      await prisma.dialCampaign.update({
        where: { id: c.id },
        data: { status: 'RUNNING', lastError: null, finishedAt: null, startedAt: c.startedAt ?? new Date(), startedBy: { actor, baseUrl: publicBase(req) } as any },
      });
      startRunner(c.id);
      await audit(c.companyId, user.userId, 'dialer_campaign_start', { campaignId: c.id, extension: c.extension });
      return { ok: true };
    } catch (e) { return fail(req, reply, e); }
  });

  app.post('/v1/dialer/campaigns/:id/pause', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      if (!requestPause(c.id) && c.status === 'RUNNING') await prisma.dialCampaign.update({ where: { id: c.id }, data: { status: 'READY' } });
      await audit(c.companyId, user.userId, 'dialer_campaign_pause', { campaignId: c.id });
      return { ok: true };
    } catch (e) { return fail(req, reply, e); }
  });

  // Ligar de novo para quem não atendeu (não atendeu, erro, interrompido).
  app.post('/v1/dialer/campaigns/:id/retry', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      const r = await prisma.dialTarget.updateMany({ where: { campaignId: c.id, status: { in: UNANSWERED } }, data: { status: 'PENDING', detail: null } });
      if (r.count && (c.status === 'DONE' || c.status === 'ERROR')) await prisma.dialCampaign.update({ where: { id: c.id }, data: { status: 'READY', lastError: null } });
      await audit(c.companyId, user.userId, 'dialer_campaign_retry', { campaignId: c.id, count: r.count });
      return { count: r.count };
    } catch (e) { return fail(req, reply, e); }
  });

  // Nova campanha só com quem não atendeu (para cadenciar depois).
  app.post('/v1/dialer/campaigns/:id/clone-unanswered', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const c = await load(user, (req.params as any).id, true);
      const rows = await prisma.dialTarget.findMany({ where: { campaignId: c.id, status: { in: UNANSWERED } }, orderBy: { position: 'asc' } });
      if (!rows.length) throw new HttpError(400, 'todos os números desta campanha atenderam');
      const name = String((req.body as any)?.name ?? '').trim().slice(0, 80) || `${c.name} · não atendidos`.slice(0, 80);
      const n = await prisma.dialCampaign.create({
        data: {
          companyId: c.companyId, ownerUserId: c.ownerUserId, extension: c.extension, name, createdBy: user.userId,
          ringSeconds: c.ringSeconds, intervalSec: c.intervalSec, hourStart: c.hourStart, hourEnd: c.hourEnd, dialPrefix: c.dialPrefix,
          crmPanelId: c.crmPanelId, crmPanelTitle: c.crmPanelTitle, crmStepId: c.crmStepId, crmStepTitle: c.crmStepTitle, crmOpts: c.crmOpts ?? undefined,
        },
      });
      await prisma.dialTarget.createMany({ data: rows.map((t, i) => ({ campaignId: n.id, phone: t.phone, name: t.name, position: i + 1 })) });
      await audit(c.companyId, user.userId, 'dialer_campaign_create', { campaignId: n.id, name, from: c.id, targets: rows.length });
      return campaignOut(n, (await counts([n.id])).get(n.id), await nameMapOf(c.companyId));
    } catch (e) { return fail(req, reply, e); }
  });

  // Relatório em CSV (abre no Excel). ?only=unanswered = só quem não atendeu.
  app.get('/v1/dialer/campaigns/:id/export', { preHandler: requireAuth(), config: LIMITS.export }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      if (!(await effectiveScope(user, 'export_dialer'))) throw new HttpError(403, 'você não tem permissão para exportar relatórios do disparador');
      const c = await load(user, (req.params as any).id, false);
      const only = (req.query as any).only === 'unanswered';
      const rows = await prisma.dialTarget.findMany({ where: { campaignId: c.id, ...(only ? { status: { in: UNANSWERED } } : {}) }, orderBy: { position: 'asc' } });
      const lines = [['Número', 'Nome', 'Situação', 'Tentativas', 'Última tentativa', 'Conversa (s)', 'Card', 'Observação'].join(';')];
      for (const t of rows) {
        lines.push([t.phone, t.name, STATUS_PT[t.status] ?? t.status, t.attempts, brTime(t.lastAt), t.talkSeconds ?? '', t.cardKey ?? '', t.cardError ?? t.detail ?? ''].map(csvCell).join(';'));
      }
      await audit(c.companyId, user.userId, 'dialer_export', { campaignId: c.id, only: only ? 'unanswered' : 'all', rows: rows.length });
      const slug = c.name.normalize('NFD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'campanha';
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="disparador-${slug}${only ? '-nao-atendidos' : ''}.csv"`);
      return '﻿' + lines.join('\r\n');
    } catch (e) { return fail(req, reply, e); }
  });
}
