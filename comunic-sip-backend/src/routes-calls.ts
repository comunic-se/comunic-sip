// Chamadas (CDR), gravações e Dashboard do painel. Tudo filtrado pelo escopo do usuário:
//   all      -> todas (inclusive chamadas sem empresa identificada)
//   partner  -> empresas do parceiro
//   company  -> a própria empresa
//   department -> chamadas dos atendentes dos meus setores
//   (grupos visíveis ajustados por pessoa substituem o padrão de company/department/self)
//   self     -> só as minhas (dono ou outra ponta de chamada interna)
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from './db.js';
import { requireAuth, type PanelToken } from './auth.js';
import { effectiveScope, visibleGroups, type Permission } from './rbac.js';
import { listAgentsCached } from './helena-admin.js';
import { syncPbx } from './cdr-sync.js';
import { decryptSecret } from './crypto.js';
import { getToken, openapiGet, type PbxCreds } from './yeastar.js';
import { Readable } from 'node:stream';
import { LIMITS } from './rate-limit.js';
import { ZipWriter } from './zip.js';

const TZ = process.env.PBX_TIMEZONE_OFFSET ?? '-03:00';
export const TZ_MIN = (() => { const m = TZ.match(/^([+-])(\d{2}):(\d{2})$/); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : -180; })();
const MAX_ROWS = 50_000;

type Q = {
  from?: string; to?: string; type?: string; status?: string; q?: string; userId?: string; companyId?: string;
  /** setor (departmentId do Comunic Chat) */ group?: string; /** '1' = só com gravação */ rec?: string;
  /** '1' = só com transcrição */ tr?: string;
  page?: string; pageSize?: string;
};

/** Data local (YYYY-MM-DD) no fuso do PBX -> instante. */
function day(d: string | undefined, end: boolean): Date | null {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  return new Date(`${d}T${end ? '23:59:59.999' : '00:00:00.000'}${TZ}`);
}
/** Instante -> data/hora local do PBX. */
function local(dt: Date): { day: string; hour: number } {
  const t = new Date(+dt + TZ_MIN * 60_000);
  return { day: t.toISOString().slice(0, 10), hour: t.getUTCHours() };
}

/** Monta o filtro do Prisma conforme o escopo + filtros da tela. null = sem acesso. */
export async function scopedWhere(user: PanelToken, perm: Permission, q: Q): Promise<{ where: any; companyId: string | null } | null> {
  const scope = await effectiveScope(user, perm);
  if (!scope) return null;
  const and: any[] = [];
  let companyId: string | null = user.companyId;

  if (scope === 'all') {
    companyId = q.companyId || user.companyId;
    if (q.companyId !== '*') and.push({ companyId });
    else companyId = null; // master pode pedir tudo (inclusive sem empresa)
  } else if (scope === 'partner') {
    const target = q.companyId || user.companyId;
    const c = await prisma.company.findUnique({ where: { id: target } });
    if (!c || c.partnerId !== user.partnerId) return null;
    companyId = target;
    and.push({ companyId });
  } else {
    if (q.companyId && q.companyId !== user.companyId) return null;
    and.push({ companyId: user.companyId });
    const vis = await visibleGroups(user, scope);
    if (vis === 'self') {
      and.push({ OR: [{ helenaUserId: user.userId }, { otherUserId: user.userId }] });
    } else if (Array.isArray(vis)) {
      const ids = await agentsIn(user.companyId, vis);
      ids.push(user.userId); // os próprios dados sempre
      and.push({ OR: [{ helenaUserId: { in: ids } }, { otherUserId: { in: ids } }] });
    }
  }

  // Filtro da tela: um setor específico (dentro do que a pessoa já pode ver).
  if (q.group) {
    const ids = await agentsIn(companyId ?? user.companyId, [q.group]);
    and.push({ OR: [{ helenaUserId: { in: ids } }, { otherUserId: { in: ids } }] });
  }
  if (q.rec === '1') and.push({ recordingId: { not: null } });
  if (q.tr === '1') and.push({ transcripts: { some: {} } });

  const from = day(q.from, false), to = day(q.to, true);
  if (from || to) and.push({ startedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
  if (q.type && ['Inbound', 'Outbound', 'Internal'].includes(q.type)) and.push({ direction: q.type });
  if (q.status === 'answered') and.push({ status: 'ANSWERED' });
  if (q.status === 'missed') and.push({ status: { not: 'ANSWERED' } });
  if (q.userId) and.push({ OR: [{ helenaUserId: q.userId }, { otherUserId: q.userId }] });
  const text = (q.q ?? '').trim();
  if (text) {
    const like = { contains: text, mode: 'insensitive' as const };
    and.push({ OR: [{ fromNumber: like }, { toNumber: like }, { fromName: like }, { toName: like }] });
  }
  return { where: { AND: and }, companyId };
}

/** Atendentes (userId) que pertencem a algum destes setores. */
async function agentsIn(companyId: string, deptIds: string[]): Promise<string[]> {
  if (!deptIds.length) return [];
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  const agents = company?.helenaApiTokenEnc ? await listAgentsCached(company.id, company.helenaApiTokenEnc).catch(() => []) : [];
  return agents.filter((a) => a.departments.some((d) => deptIds.includes(d.departmentId))).map((a) => a.userId);
}

export async function nameMap(companyId: string | null): Promise<Map<string, string>> {
  if (!companyId) return new Map();
  const c = await prisma.company.findUnique({ where: { id: companyId } });
  if (!c?.helenaApiTokenEnc) return new Map();
  const agents = await listAgentsCached(c.id, c.helenaApiTokenEnc).catch(() => []);
  return new Map(agents.map((a) => [a.userId, a.name ?? '']));
}

export const DIR_PT: Record<string, string> = { Inbound: 'Recebida', Outbound: 'Efetuada', Internal: 'Interna' };
export const STATUS_PT: Record<string, string> = { ANSWERED: 'Atendida', 'NO ANSWER': 'Não atendida', BUSY: 'Ocupado', FAILED: 'Falhou', VOICEMAIL: 'Correio de voz' };

export async function registerCallRoutes(app: FastifyInstance): Promise<void> {
  // ---- Lista de chamadas ----
  app.get('/v1/panel/calls', { preHandler: requireAuth('view_cdr') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const q = req.query as Q;
    const sw = await scopedWhere(user, 'view_cdr', q);
    if (!sw) return reply.code(403).send({ error: 'fora do seu escopo' });
    const pageSize = Math.min(100, Math.max(10, Number(q.pageSize) || 50));
    const page = Math.max(1, Number(q.page) || 1);
    const [total, rows, names, canPlay, canDownload, canTranscript, canZip] = await Promise.all([
      prisma.call.count({ where: sw.where }),
      prisma.call.findMany({
        where: sw.where, orderBy: { startedAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize,
        include: { _count: { select: { transcripts: true } } },
      }),
      nameMap(sw.companyId),
      effectiveScope(user, 'play_recording'),
      effectiveScope(user, 'download_recording'),
      effectiveScope(user, 'view_transcript'),
      effectiveScope(user, 'download_zip'),
    ]);
    return {
      total, page, pageSize,
      canPlay: Boolean(canPlay), canDownload: Boolean(canDownload), canTranscript: Boolean(canTranscript), canZip: Boolean(canZip),
      items: rows.map((c) => ({
        id: c.id, startedAt: c.startedAt, direction: c.direction, status: c.status,
        fromNumber: c.fromNumber, fromName: c.fromName, toNumber: c.toNumber, toName: c.toName,
        extension: c.extensionNumber, agent: c.helenaUserId ? names.get(c.helenaUserId) ?? null : null,
        talk: c.talkDuration, ring: c.ringDuration, did: c.did, trunk: c.trunk,
        hasRecording: c.recordingId != null, recordingSize: c.recordingSize,
        hasTranscript: c._count.transcripts > 0,
      })),
    };
  });

  // ---- Uma chamada (link "abrir no painel" enviado ao CRM) ----
  app.get('/v1/panel/calls/:id', { preHandler: requireAuth('view_cdr') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const id = String((req.params as any).id);
    const c = await prisma.call.findUnique({ where: { id }, include: { _count: { select: { transcripts: true } } } });
    if (!c) return reply.code(404).send({ error: 'chamada não encontrada' });
    const sw = await scopedWhere(user, 'view_cdr', { companyId: c.companyId ?? '*' });
    if (!sw || !(await prisma.call.count({ where: { AND: [sw.where, { id }] } }))) return reply.code(403).send({ error: 'fora do seu escopo' });
    const names = await nameMap(c.companyId);
    return {
      id: c.id, startedAt: c.startedAt, direction: c.direction, status: c.status,
      fromNumber: c.fromNumber, fromName: c.fromName, toNumber: c.toNumber, toName: c.toName,
      extension: c.extensionNumber, agent: c.helenaUserId ? names.get(c.helenaUserId) ?? null : null,
      talk: c.talkDuration, ring: c.ringDuration, hasRecording: c.recordingId != null, hasTranscript: c._count.transcripts > 0,
    };
  });

  // ---- Transcrição e resumo (IA do PBX) ----
  // Mesmo cuidado da gravação: é o conteúdo da conversa, então exige ouvir gravações
  // (play_recording) e a chamada no escopo dessa permissão.
  app.get('/v1/panel/calls/:id/transcript', { preHandler: requireAuth('view_transcript') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const id = String((req.params as any).id);
    const call = await prisma.call.findUnique({ where: { id }, include: { transcripts: { orderBy: { legTime: 'asc' } } } });
    if (!call || !call.transcripts.length) return reply.code(404).send({ error: 'esta chamada não tem transcrição' });
    const sw = await scopedWhere(user, 'view_transcript', { companyId: call.companyId ?? '*' });
    if (!sw || !(await prisma.call.count({ where: { AND: [sw.where, { id }] } }))) {
      return reply.code(403).send({ error: 'fora do seu escopo' });
    }
    await auditTranscript(user, call.companyId, id);
    return transcriptOf(call, await nameMap(call.companyId));
  });

  // ---- Gravações: áudio (proxy autenticado; ?download=1 baixa) ----
  // O endereço do PBX e o token nunca chegam ao navegador. Nada é guardado em disco.
  app.get('/v1/panel/calls/:id/recording', { preHandler: requireAuth('play_recording') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const id = String((req.params as any).id);
    const download = String((req.query as any).download ?? '') === '1';
    if (download && !(await effectiveScope(user, 'download_recording'))) {
      return reply.code(403).send({ error: 'você não tem permissão para baixar gravações' });
    }
    const call = await prisma.call.findUnique({ where: { id } });
    if (!call || call.recordingId == null || !call.pbxId) return reply.code(404).send({ error: 'gravação não encontrada' });

    // A pessoa precisa enxergar esta chamada no escopo de play_recording.
    const sw = await scopedWhere(user, 'play_recording', { companyId: call.companyId ?? '*' });
    if (!sw || !(await prisma.call.count({ where: { AND: [sw.where, { id }] } }))) {
      return reply.code(403).send({ error: 'fora do seu escopo' });
    }
    let upstream: Response;
    try {
      upstream = await fetchFromPbx(call);
    } catch (e: any) {
      if (e?.code === 400) return reply.code(400).send({ error: e.msg });
      req.log.warn({ err: String(e?.message ?? e), callId: id }, 'falha ao buscar gravação no PBX');
      return reply.code(502).send({ error: 'não consegui obter a gravação no PBX' });
    }

    await auditRecording(user, call.companyId, id, download);
    const { name, ext } = recordingName(call);
    reply.header('Content-Type', upstream.headers.get('content-type') ?? (ext === 'mp3' ? 'audio/mpeg' : 'audio/wav'));
    const len = upstream.headers.get('content-length');
    if (len) reply.header('Content-Length', len);
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${name}"`);
    return reply.send(Readable.fromWeb(upstream.body as any));
  });

  // ---- Gravações selecionadas em ZIP ----
  // Exige baixar gravações; cada chamada é conferida no escopo de download_recording.
  // As gravações vêm do PBX uma a uma e vão direto para o ZIP (nada fica em disco).
  // Se alguma falhar, o ZIP sai com as demais e um LEIA-ME.txt dizendo quais faltaram.
  app.post('/v1/panel/recordings/zip', { preHandler: requireAuth('download_zip'), config: LIMITS.export }, async (req, reply) => {
    const user = req.user as PanelToken;
    const ids = Array.isArray((req.body as any)?.ids) ? [...new Set(((req.body as any).ids as unknown[]).map(String))] : [];
    if (!ids.length) return reply.code(400).send({ error: 'selecione ao menos uma gravação' });
    if (ids.length > ZIP_MAX_FILES) return reply.code(400).send({ error: `selecione no máximo ${ZIP_MAX_FILES} gravações por vez` });

    const calls = await prisma.call.findMany({ where: { id: { in: ids }, recordingId: { not: null } } });
    const allowed: typeof calls = [];
    for (const c of calls) {
      const sw = await scopedWhere(user, 'download_recording', { companyId: c.companyId ?? '*' });
      if (sw && (await prisma.call.count({ where: { AND: [sw.where, { id: c.id }] } }))) allowed.push(c);
    }
    if (!allowed.length) return reply.code(403).send({ error: 'nenhuma das gravações está no seu escopo' });
    const total = allowed.reduce((s, c) => s + (c.recordingSize ?? 0), 0);
    if (total > ZIP_MAX_BYTES) return reply.code(400).send({ error: 'seleção grande demais (máx. 1 GB); divida em partes' });

    allowed.sort((a, b) => +(a.startedAt ?? 0) - +(b.startedAt ?? 0));
    await prisma.auditLog.create({
      data: { companyId: allowed[0].companyId, actor: user.userId, action: 'recording_download_zip', payload: { callIds: allowed.map((c) => c.id) } },
    });

    const zip = new ZipWriter();
    const stamp = new Date(Date.now() + TZ_MIN * 60_000).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    reply.header('Content-Type', 'application/zip');
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Disposition', `attachment; filename="gravacoes-${stamp}.zip"`);
    reply.send(zip.stream);

    const failed: string[] = [];
    for (const c of allowed) {
      try {
        const res = await fetchFromPbx(c);
        const data = new Uint8Array(await res.arrayBuffer());
        await zip.add(recordingName(c).name, data, c.startedAt ? new Date(+c.startedAt + TZ_MIN * 60_000 + new Date().getTimezoneOffset() * 60_000) : new Date());
      } catch (e: any) {
        req.log.warn({ err: String(e?.message ?? e ?? ''), callId: c.id }, 'zip: falha ao buscar gravação');
        failed.push(recordingName(c).name);
      }
    }
    if (failed.length) {
      const txt = 'Estas gravações não puderam ser obtidas no PBX e ficaram de fora:\r\n\r\n' + failed.join('\r\n') + '\r\n';
      await zip.add('LEIA-ME.txt', Buffer.from(txt, 'utf8'));
    }
    await zip.finish();
    return reply;
  });

  // ---- Exportar (CSV) ----
  app.get('/v1/panel/calls/export', { preHandler: requireAuth('export_cdr'), config: LIMITS.export }, async (req, reply) => {
    const user = req.user as PanelToken;
    const q = req.query as Q;
    // Exportar exige também enxergar as chamadas no mesmo escopo.
    const sw = await scopedWhere(user, 'view_cdr', q);
    if (!sw) return reply.code(403).send({ error: 'fora do seu escopo' });
    const rows = await prisma.call.findMany({ where: sw.where, orderBy: { startedAt: 'desc' }, take: MAX_ROWS });
    const names = await nameMap(sw.companyId);
    const cell = (v: unknown) => { const s = v == null ? '' : String(v); return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ['Data/hora', 'Tipo', 'Status', 'De', 'Nome de', 'Para', 'Nome para', 'Ramal', 'Atendente', 'Conversa (s)', 'Espera (s)', 'DID', 'Tronco'];
    const lines = rows.map((c) => [
      c.startedAt ? new Date(+c.startedAt + TZ_MIN * 60_000).toISOString().replace('T', ' ').slice(0, 19) : '',
      DIR_PT[c.direction ?? ''] ?? c.direction, STATUS_PT[c.status ?? ''] ?? c.status,
      c.fromNumber, c.fromName, c.toNumber, c.toName, c.extensionNumber,
      c.helenaUserId ? names.get(c.helenaUserId) ?? '' : '', c.talkDuration, c.ringDuration, c.did, c.trunk,
    ].map(cell).join(';'));
    await prisma.auditLog.create({
      data: { companyId: sw.companyId, actor: user.userId, action: 'cdr_export', payload: { filters: q as any, rows: rows.length } },
    });
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="chamadas-${new Date().toISOString().slice(0, 10)}.csv"`);
    return '﻿' + [head.join(';'), ...lines].join('\r\n'); // BOM: Excel abre acentos certo
  });

  // ---- Dashboard ----
  app.get('/v1/panel/dashboard', { preHandler: requireAuth('view_dashboard') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const q = req.query as Q;
    const sw = await scopedWhere(user, 'view_dashboard', { ...q, type: undefined, status: undefined, q: undefined });
    if (!sw) return reply.code(403).send({ error: 'fora do seu escopo' });
    const rows = await prisma.call.findMany({
      where: sw.where, take: MAX_ROWS,
      select: { startedAt: true, direction: true, status: true, talkDuration: true, ringDuration: true, helenaUserId: true },
    });
    const names = await nameMap(sw.companyId);

    const inbound = rows.filter((r) => r.direction === 'Inbound');
    const answeredIn = inbound.filter((r) => r.status === 'ANSWERED');
    const answeredAll = rows.filter((r) => r.status === 'ANSWERED');
    const sum = (a: (number | null)[]) => a.reduce<number>((s, v) => s + (v ?? 0), 0);
    const avg = (a: (number | null)[]) => (a.length ? Math.round(sum(a) / a.length) : 0);

    const byDay = new Map<string, { day: string; inbound: number; outbound: number; internal: number; missed: number }>();
    const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, total: 0, missed: 0 }));
    const byUser = new Map<string, { userId: string; name: string; total: number; answered: number; missed: number; talk: number }>();
    for (const r of rows) {
      if (!r.startedAt) continue;
      const { day: d, hour } = local(r.startedAt);
      const missed = r.direction === 'Inbound' && r.status !== 'ANSWERED';
      const e = byDay.get(d) ?? { day: d, inbound: 0, outbound: 0, internal: 0, missed: 0 };
      if (r.direction === 'Inbound') e.inbound++; else if (r.direction === 'Outbound') e.outbound++; else e.internal++;
      if (missed) e.missed++;
      byDay.set(d, e);
      byHour[hour].total++; if (missed) byHour[hour].missed++;
      if (r.helenaUserId) {
        const u = byUser.get(r.helenaUserId) ?? { userId: r.helenaUserId, name: names.get(r.helenaUserId) || 'Sem nome', total: 0, answered: 0, missed: 0, talk: 0 };
        u.total++; if (r.status === 'ANSWERED') u.answered++; if (missed) u.missed++; u.talk += r.talkDuration ?? 0;
        byUser.set(r.helenaUserId, u);
      }
    }
    const last = await prisma.pbx.findFirst({ where: sw.companyId ? { companies: { some: { id: sw.companyId } } } : {}, select: { cdrSyncedAt: true, clientIdEnc: true } });
    return {
      truncated: rows.length >= MAX_ROWS,
      syncedAt: last?.cdrSyncedAt ?? null,
      apiConfigured: Boolean(last?.clientIdEnc),
      kpis: {
        total: rows.length,
        inbound: inbound.length,
        outbound: rows.filter((r) => r.direction === 'Outbound').length,
        internal: rows.filter((r) => r.direction === 'Internal').length,
        answeredInbound: answeredIn.length,
        missedInbound: inbound.length - answeredIn.length,
        answerRate: inbound.length ? Math.round((answeredIn.length / inbound.length) * 1000) / 10 : null,
        avgTalk: avg(answeredAll.map((r) => r.talkDuration)),
        avgWait: avg(answeredIn.map((r) => r.ringDuration)),
        totalTalk: sum(answeredAll.map((r) => r.talkDuration)),
      },
      byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      byHour,
      // Tabela "Por atendente" só com a permissão própria.
      byUser: (await effectiveScope(user, 'view_dashboard_agents')) ? [...byUser.values()].sort((a, b) => b.total - a.total) : [],
      canAgents: Boolean(await effectiveScope(user, 'view_dashboard_agents')),
    };
  });

  // ---- Sincronizar agora (master) ----
  app.post('/v1/panel/pbx/:id/sync', { preHandler: requireAuth('manage_pbx'), config: LIMITS.sync }, async (req: FastifyRequest, reply) => {
    const user = req.user as PanelToken;
    const id = String((req.params as any).id);
    const pbx = await prisma.pbx.findUnique({ where: { id } });
    if (!pbx) return reply.code(404).send({ error: 'PBX não encontrado' });
    if (!pbx.clientIdEnc) return reply.code(400).send({ error: 'configure o Client ID/Secret da API deste PBX' });
    const inserted = await syncPbx(id, req.log);
    const after = await prisma.pbx.findUnique({ where: { id }, select: { cdrSyncedAt: true, cdrSyncError: true } });
    await prisma.auditLog.create({ data: { actor: user.userId, action: 'cdr_sync_manual', payload: { pbxId: id, inserted } } });
    if (after?.cdrSyncError) return reply.code(502).send({ error: after.cdrSyncError });
    return { ok: true, inserted, syncedAt: after?.cdrSyncedAt };
  });
}

// URL de download do PBX vale 30 min: guarda por 25 para não pedir a cada play/seek.
const dlCache = new Map<number, { url: string; exp: number }>();
async function downloadUrl(creds: PbxCreds, recordingId: number): Promise<string> {
  const hit = dlCache.get(recordingId);
  if (hit && hit.exp > Date.now()) return hit.url;
  const res = await openapiGet(creds, 'v1.0/recording/download', { id: recordingId });
  const url = String(res.download_resource_url ?? '');
  if (!url.startsWith('/')) throw new Error('PBX não devolveu a URL da gravação');
  dlCache.set(recordingId, { url, exp: Date.now() + 25 * 60_000 });
  return url;
}

// Auditoria: todo download; "ouvir" no máximo 1 registro por pessoa/chamada a cada 10 min.
const heard = new Map<string, number>();
async function auditRecording(user: PanelToken, companyId: string | null, callId: string, download: boolean): Promise<void> {
  const key = `${user.userId}|${callId}`;
  if (!download && (heard.get(key) ?? 0) > Date.now() - 10 * 60_000) return;
  if (!download) heard.set(key, Date.now());
  await prisma.auditLog.create({
    data: { companyId, actor: user.userId, action: download ? 'recording_download' : 'recording_play', payload: { callId } },
  });
}

// Auditoria da transcrição: no máximo 1 registro por pessoa/chamada a cada 10 min.
const read = new Map<string, number>();
async function auditTranscript(user: PanelToken, companyId: string | null, callId: string): Promise<void> {
  const key = `${user.userId}|${callId}`;
  if ((read.get(key) ?? 0) > Date.now() - 10 * 60_000) return;
  read.set(key, Date.now());
  await prisma.auditLog.create({ data: { companyId, actor: user.userId, action: 'transcript_view', payload: { callId } } });
}

type Segment = { n: string; t: string; at: number; d: number };

/**
 * Transcrição pronta para exibir: quem falou vira "Ramal 4001 · Nome" (ramal da chamada)
 * ou "Cliente" (o outro número). Tempos relativos ao início da conversa.
 */
export function transcriptOf(
  call: { fromNumber: string | null; toNumber: string | null; extensionNumber: string | null; otherExtension: string | null; helenaUserId: string | null; otherUserId: string | null; transcripts: { legId: string; segments: unknown; summary: string | null }[] },
  names: Map<string, string>,
) {
  const extName = new Map<string, string>();
  if (call.extensionNumber) extName.set(call.extensionNumber, call.helenaUserId ? names.get(call.helenaUserId) ?? '' : '');
  if (call.otherExtension) extName.set(call.otherExtension, call.otherUserId ? names.get(call.otherUserId) ?? '' : '');
  const who = (n: string) => {
    if (extName.has(n)) { const nm = extName.get(n); return { speaker: nm ? `${n} · ${nm}` : `Ramal ${n}`, agent: true }; }
    return { speaker: 'Cliente', agent: false };
  };
  const all = call.transcripts.flatMap((t) => (Array.isArray(t.segments) ? (t.segments as Segment[]) : []));
  const t0 = all.reduce((m, s) => (s.at && s.at < m ? s.at : m), Infinity);
  return {
    summary: call.transcripts.map((t) => t.summary).filter(Boolean).join('\n\n') || null,
    segments: all
      .sort((a, b) => a.at - b.at)
      .map((s) => ({ ...who(s.n), number: s.n, text: s.t, offset: Number.isFinite(t0) && s.at ? Math.round((s.at - t0) / 1000) : null, duration: s.d })),
  };
}

const ZIP_MAX_FILES = 200;
const ZIP_MAX_BYTES = 1024 * 1024 * 1024; // 1 GB

type CallRow = { pbxId: string | null; recordingId: number | null; recordingFile: string | null; startedAt: Date | null; fromNumber: string | null; toNumber: string | null };

/** Nome do arquivo: gravacao-AAAAMMDDHHMM-<de>-<para>.<ext> (hora local do PBX). */
export function recordingName(call: CallRow): { name: string; ext: string } {
  const ext = (call.recordingFile?.match(/\.(wav|mp3)$/i)?.[1] ?? 'wav').toLowerCase();
  const when = call.startedAt ? new Date(+call.startedAt + TZ_MIN * 60_000).toISOString().slice(0, 16).replace(/[-:T]/g, '') : 'sem-data';
  return { ext, name: `gravacao-${when}-${(call.fromNumber ?? '').replace(/\D/g, '')}-${(call.toNumber ?? '').replace(/\D/g, '')}.${ext}` };
}

/** Busca o áudio no PBX (proxy). Lança { code: 400 } se a API do PBX não estiver configurada. */
export async function fetchFromPbx(call: CallRow): Promise<Response> {
  if (call.recordingId == null || !call.pbxId) throw new Error('chamada sem gravação');
  const pbx = await prisma.pbx.findUnique({ where: { id: call.pbxId } });
  if (!pbx?.clientIdEnc || !pbx.clientSecretEnc) throw { code: 400, msg: 'API do PBX não configurada' };
  const creds: PbxCreds = { baseUrl: pbx.baseUrl, accessId: decryptSecret(pbx.clientIdEnc), accessKey: decryptSecret(pbx.clientSecretEnc) };
  const url = await downloadUrl(creds, call.recordingId);
  const res = await fetch(`${pbx.baseUrl}${url}?access_token=${encodeURIComponent(await getToken(creds))}`, { headers: { 'User-Agent': 'Comunic.SIP-backend/0.1' } });
  if (!res.ok || !res.body) { dlCache.delete(call.recordingId); throw new Error(`HTTP ${res.status}`); }
  return res;
}
