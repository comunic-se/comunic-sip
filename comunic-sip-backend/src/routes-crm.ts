// Enviar uma chamada para um card do CRM da Helena (anotação no card).
//
// Confirmado na Helena (01/12/2026, Claude outputs/teste-nota-card.mjs):
//   - POST /crm/v1/panel/card/{id}/note { text, fileUrls[] } — a Helena BAIXA o arquivo
//     do link e guarda uma cópia no armazenamento dela (cdn.flw.chat); `fileIds` é ignorado;
//   - o texto é guardado como veio (sem markdown/HTML): mandamos texto simples.
//
// O áudio vai por um link temporário deste backend (/v1/public/rec/<token>): vale
// 10 min, no máximo 3 downloads, só para aquela gravação. A Helena copia na hora da
// anotação e o link é apagado em seguida. O endereço do PBX nunca sai daqui.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { prisma } from './db.js';
import { config } from './config.js';
import { requireAuth, type PanelToken } from './auth.js';
import { decryptSecret } from './crypto.js';
import { effectiveScope } from './rbac.js';
import {
  scopedWhere, nameMap, transcriptOf, fetchFromPbx, recordingName, DIR_PT, STATUS_PT, TZ_MIN,
} from './routes-calls.js';

class HttpError { constructor(readonly code: number, readonly msg: string) {} }

// ---------------------------------------------------------------------------
// Helena
// ---------------------------------------------------------------------------

async function helenaToken(companyId: string | null): Promise<string> {
  if (!companyId) throw new HttpError(400, 'chamada sem empresa');
  const c = await prisma.company.findUnique({ where: { id: companyId }, select: { helenaApiTokenEnc: true } });
  if (!c?.helenaApiTokenEnc) throw new HttpError(400, 'token da API do Comunic Chat não configurado para esta empresa');
  return decryptSecret(c.helenaApiTokenEnc);
}

async function H(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; j: any }> {
  const r = await fetch(`${config.helenaBase}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let j: any = null;
  try { j = t ? JSON.parse(t) : null; } catch { j = { error: t.slice(0, 200) }; }
  return { status: r.status, j };
}

function helenaFail(what: string, r: { status: number; j: any }): never {
  const msg = r.j?.message || r.j?.error || r.j?.title || `HTTP ${r.status}`;
  throw new HttpError(502, `Comunic Chat recusou ${what}: ${msg}`);
}

/** Painéis com etapas (cache de 5 min por empresa). */
type Panel = { id: string; title: string; steps: { id: string; title: string }[] };
const panelCache = new Map<string, { at: number; data: Promise<Panel[]> }>();
function panels(companyId: string, token: string): Promise<Panel[]> {
  const hit = panelCache.get(companyId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.data;
  const data = H(token, 'GET', '/crm/v2/panel?PageSize=100&IncludeDetails=Steps').then((r): Panel[] => {
    if (r.status !== 200) helenaFail('a lista de painéis', r);
    return (r.j?.items ?? []).map((p: any) => ({
      id: String(p.id), title: String(p.title ?? ''),
      steps: (p.steps ?? []).map((s: any) => ({ id: String(s.id), title: String(s.title ?? '') })),
    }));
  });
  data.catch(() => panelCache.delete(companyId));
  panelCache.set(companyId, { at: Date.now(), data });
  return data;
}

/** Número externo da chamada (quem ligou na recebida, para quem ligou na efetuada). */
function externalNumber(c: { direction: string | null; fromNumber: string | null; toNumber: string | null }): string | null {
  const n = c.direction === 'Inbound' ? c.fromNumber : c.direction === 'Outbound' ? c.toNumber : null;
  const d = String(n ?? '').replace(/\D/g, '');
  return d.length >= 8 ? d : null;
}

/** Variações do telefone para achar o contato (com/sem 55, sem zeros à esquerda). */
function phoneVariants(d: string): string[] {
  const s = d.replace(/^0+/, '');
  const out = new Set<string>();
  if (s.startsWith('55') && s.length >= 12) { out.add(s); out.add(s.slice(2)); }
  else { out.add(`55${s}`); out.add(s); }
  return [...out];
}

async function findContact(token: string, phone: string): Promise<{ id: string; name: string } | null> {
  for (const v of phoneVariants(phone)) {
    const r = await H(token, 'GET', `/core/v1/contact/phonenumber/${encodeURIComponent(v)}`);
    if (r.status === 200 && r.j?.id) return { id: String(r.j.id), name: String(r.j.name ?? '') };
  }
  return null;
}

/** Cards do contato em todos os painéis (até 4 painéis consultados ao mesmo tempo). */
async function contactCards(token: string, contactId: string, list: { id: string; title: string }[]) {
  const out: { id: string; key: string; title: string; panelId: string; panelTitle: string; stepTitle: string; status: string }[] = [];
  for (let i = 0; i < list.length; i += 4) {
    const chunk = await Promise.all(list.slice(i, i + 4).map((p) =>
      H(token, 'GET', `/crm/v2/panel/card?PanelId=${p.id}&ContactId=${contactId}&PageSize=50&IncludeDetails=StepTitle`)
        .then((r) => (r.status === 200 ? (r.j?.items ?? []) : []).map((c: any) => ({
          id: String(c.id), key: String(c.key ?? ''), title: String(c.title ?? ''),
          panelId: p.id, panelTitle: p.title, stepTitle: String(c.stepTitle ?? ''), status: String(c.status ?? ''),
        })))));
    out.push(...chunk.flat());
  }
  const rank = (s: string) => (s === 'OPEN' ? 0 : s === 'ARCHIVED' ? 2 : 1);
  return out.filter((c) => c.status !== 'ARCHIVED').sort((a, b) => rank(a.status) - rank(b.status));
}

// ---------------------------------------------------------------------------
// Link temporário do áudio
// ---------------------------------------------------------------------------

const REC_TTL_MS = 10 * 60_000;
const REC_MAX_USES = 3;
const recLinks = new Map<string, { callId: string; exp: number; uses: number }>();

function newRecLink(callId: string): string {
  for (const [k, v] of recLinks) if (v.exp < Date.now()) recLinks.delete(k);
  const token = randomBytes(32).toString('base64url');
  recLinks.set(token, { callId, exp: Date.now() + REC_TTL_MS, uses: 0 });
  return token;
}

/** Endereço público do backend: PUBLIC_URL ou o próprio pedido (atrás do proxy). */
function publicBase(req: FastifyRequest): string {
  const env = (process.env.PUBLIC_URL ?? '').replace(/\/+$/, '');
  return env || `${req.protocol}://${req.headers.host}`;
}

// ---------------------------------------------------------------------------
// Texto da anotação
// ---------------------------------------------------------------------------

const fmtDur = (s: number | null) => { const v = Math.max(0, s ?? 0); return v >= 60 ? `${Math.floor(v / 60)}min ${String(v % 60).padStart(2, '0')}s` : `${v}s`; };
const localTime = (d: Date | null) => (d ? new Date(+d + TZ_MIN * 60_000).toISOString().replace('T', ' ').slice(0, 16).replace(/^(\d{4})-(\d{2})-(\d{2})/, '$3/$2/$1') : '—');
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const MAX_TRANSCRIPT_CHARS = 20_000;

export async function registerCrmRoutes(app: FastifyInstance): Promise<void> {
  /** A chamada, no escopo de send_to_crm (e a permissão de cada parte do conteúdo). */
  async function loadCall(user: PanelToken, id: string) {
    const call = await prisma.call.findUnique({ where: { id }, include: { transcripts: { orderBy: { legTime: 'asc' } } } });
    if (!call) throw new HttpError(404, 'chamada não encontrada');
    const inScope = async (perm: 'send_to_crm' | 'play_recording' | 'download_recording') => {
      const sw = await scopedWhere(user, perm, { companyId: call.companyId ?? '*' });
      return Boolean(sw && (await prisma.call.count({ where: { AND: [sw.where, { id }] } })));
    };
    if (!(await inScope('send_to_crm'))) throw new HttpError(403, 'fora do seu escopo');
    // Transcrição = conteúdo da conversa (quem ouve gravações); áudio = exportar (quem baixa).
    const canTranscript = call.transcripts.length > 0 && (await inScope('play_recording'));
    const canAudio = call.recordingId != null && Boolean(await effectiveScope(user, 'download_recording')) && (await inScope('download_recording'));
    return { call, canTranscript, canAudio };
  }

  const fail = (req: FastifyRequest, reply: any, e: unknown) => {
    if (e instanceof HttpError) return reply.code(e.code).send({ error: e.msg });
    req.log.error(e);
    return reply.code(500).send({ error: 'falha inesperada' });
  };

  // Contato da chamada, cards dele e painéis/etapas (para criar card novo).
  app.get('/v1/panel/calls/:id/crm', { preHandler: requireAuth('send_to_crm') }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const { call, canTranscript, canAudio } = await loadCall(user, String((req.params as any).id));
      const token = await helenaToken(call.companyId);
      const phone = externalNumber(call);
      const [plist, contact] = await Promise.all([panels(call.companyId!, token), phone ? findContact(token, phone) : Promise.resolve(null)]);
      const cards = contact ? await contactCards(token, contact.id, plist) : [];
      return {
        phone, contact, cards,
        panels: plist.filter((p) => p.steps.length),
        can: { transcript: canTranscript, audio: canAudio },
      };
    } catch (e) { return fail(req, reply, e); }
  });

  // Cria a anotação no card (existente ou novo) com o que a pessoa escolheu.
  app.post('/v1/panel/calls/:id/crm', { preHandler: requireAuth('send_to_crm') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as {
      cardId?: string; newCard?: { stepId?: string; title?: string };
      details?: boolean; transcript?: boolean; audio?: boolean; link?: boolean; note?: string;
    };
    let recToken: string | null = null;
    try {
      const id = String((req.params as any).id);
      const { call, canTranscript, canAudio } = await loadCall(user, id);
      if (b.transcript && !canTranscript) throw new HttpError(403, 'você não pode enviar a transcrição desta chamada');
      if (b.audio && !canAudio) throw new HttpError(403, 'para anexar o áudio é preciso ter permissão de baixar gravações');
      const token = await helenaToken(call.companyId);

      // Card: existente (confere na Helena) ou novo numa etapa (com o contato, se achar).
      let cardId = String(b.cardId ?? '').trim();
      let created = false;
      if (!cardId) {
        const stepId = String(b.newCard?.stepId ?? '');
        const title = String(b.newCard?.title ?? '').trim().slice(0, 200);
        if (!stepId || !title) throw new HttpError(400, 'escolha um card ou informe etapa e título do card novo');
        const plist = await panels(call.companyId!, token);
        if (!plist.some((p) => p.steps.some((s) => s.id === stepId))) throw new HttpError(400, 'etapa inválida');
        const phone = externalNumber(call);
        const contact = phone ? await findContact(token, phone) : null;
        const r = await H(token, 'POST', '/crm/v2/panel/card', { stepId, title, ...(contact ? { contactIds: [contact.id] } : {}) });
        if (r.status !== 200 && r.status !== 201) helenaFail('criar o card', r);
        cardId = String(r.j?.id ?? '');
        if (!cardId) throw new HttpError(502, 'o Comunic Chat não devolveu o card criado');
        created = true;
      } else if (!/^[0-9a-f-]{36}$/i.test(cardId)) throw new HttpError(400, 'card inválido');
      const card = await H(token, 'GET', `/crm/v2/panel/card/${cardId}`);
      if (card.status !== 200) helenaFail('o card', card);

      // Texto (simples: a Helena mostra como veio)
      const names = await nameMap(call.companyId);
      const sender = names.get(user.userId) || 'Comunic.SIP';
      const agent = call.helenaUserId ? names.get(call.helenaUserId) : null;
      const party = (num: string | null, name: string | null) => (name && num && name !== num ? `${name} (${num})` : num || name || '—');
      const lines: string[] = [];
      const dir = DIR_PT[call.direction ?? ''] ?? 'Chamada';
      lines.push(`Ligação ${dir.toLowerCase()} · ${localTime(call.startedAt)}`);
      if (b.details !== false) {
        lines.push(`De: ${party(call.fromNumber, call.fromName)}`);
        lines.push(`Para: ${party(call.toNumber, call.toName)}`);
        if (agent) lines.push(`Atendente: ${agent}${call.extensionNumber ? ` (ramal ${call.extensionNumber})` : ''}`);
        lines.push(`Status: ${STATUS_PT[call.status ?? ''] ?? call.status ?? '—'}${call.status === 'ANSWERED' ? ` · conversa de ${fmtDur(call.talkDuration)}` : ''}`);
      }
      const note = String(b.note ?? '').trim().slice(0, 2000);
      if (note) lines.push('', `Observação: ${note}`);
      if (b.transcript) {
        const tr = transcriptOf(call, names);
        if (tr.summary) lines.push('', 'Resumo da IA', tr.summary);
        if (tr.segments.length) {
          let body = tr.segments.map((s) => `[${s.offset != null ? mmss(s.offset) : '—'}] ${s.speaker}: ${s.text}`).join('\n');
          if (body.length > MAX_TRANSCRIPT_CHARS) body = body.slice(0, MAX_TRANSCRIPT_CHARS) + '\n[…transcrição cortada; veja completa no painel]';
          lines.push('', 'Transcrição', body);
        }
      }
      if (b.link) lines.push('', `Abrir no painel: ${publicBase(req)}/painel#chamada=${call.id}`);
      lines.push('', `Enviado por ${sender} pelo Comunic.SIP`);

      // Áudio: link temporário que a Helena baixa e copia na hora da anotação.
      const fileUrls: string[] = [];
      if (b.audio) {
        recToken = newRecLink(call.id);
        fileUrls.push(`${publicBase(req)}/v1/public/rec/${recToken}/${recordingName(call).name}`);
      }

      const r = await H(token, 'POST', `/crm/v1/panel/card/${cardId}/note`, { text: lines.join('\n'), ...(fileUrls.length ? { fileUrls } : {}) });
      if (r.status !== 200 && r.status !== 201) helenaFail('a anotação', r);
      const audioOk = !b.audio || (Array.isArray(r.j?.files) && r.j.files.length > 0);

      await prisma.auditLog.create({
        data: {
          companyId: call.companyId, actor: user.userId, action: 'crm_note',
          payload: { callId: call.id, cardId, cardKey: card.j?.key ?? null, createdCard: created, transcript: !!b.transcript, audio: !!b.audio, audioOk, link: !!b.link },
        },
      });
      return { ok: true, cardId, cardKey: card.j?.key ?? null, cardTitle: card.j?.title ?? null, createdCard: created, audioOk };
    } catch (e) { return fail(req, reply, e); }
    finally { if (recToken) recLinks.delete(recToken); }
  });

  // Áudio por link temporário (sem login): só para a Helena copiar o anexo.
  app.get('/v1/public/rec/:token/:name', async (req, reply) => {
    const { token } = req.params as { token: string };
    const link = recLinks.get(token);
    if (!link || link.exp < Date.now() || link.uses >= REC_MAX_USES) return reply.code(404).send({ error: 'link expirado' });
    link.uses++;
    const call = await prisma.call.findUnique({ where: { id: link.callId } });
    if (!call) return reply.code(404).send({ error: 'link expirado' });
    try {
      const upstream = await fetchFromPbx(call);
      const { name, ext } = recordingName(call);
      reply.header('Content-Type', upstream.headers.get('content-type') ?? (ext === 'mp3' ? 'audio/mpeg' : 'audio/wav'));
      const len = upstream.headers.get('content-length');
      if (len) reply.header('Content-Length', len);
      reply.header('Cache-Control', 'no-store');
      reply.header('Content-Disposition', `attachment; filename="${name}"`);
      return reply.send(Readable.fromWeb(upstream.body as any));
    } catch (e: any) {
      req.log.warn({ err: String(e?.message ?? e), callId: call.id }, 'link temporário: falha ao buscar gravação');
      return reply.code(502).send({ error: 'gravação indisponível' });
    }
  });
}
