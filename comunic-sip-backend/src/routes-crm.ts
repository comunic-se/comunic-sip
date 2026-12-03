// Enviar uma chamada para um card do CRM da Helena (anotação no card).
//
// Dois caminhos:
//   - PAINEL (Chamadas → CRM): a chamada já está no CDR; anota na hora.
//   - EXTENSÃO (durante a ligação): o atendente escolhe/cria o card e escreve a observação;
//     o vínculo fica pendente (tabela crm_link) e o backend anota sozinho quando a chamada
//     entra no CDR. A transcrição da IA do PBX fica pronta minutos depois: vai numa
//     segunda anotação, assim que chega.
//
// Confirmado na Helena (01/12/2026, Claude outputs/teste-nota-card.mjs):
//   - POST /crm/v1/panel/card/{id}/note { text, fileUrls[] } — a Helena BAIXA o arquivo
//     do link e guarda uma cópia no armazenamento dela (cdn.flw.chat); `fileIds` é ignorado;
//   - o texto é guardado como veio (sem markdown/HTML): mandamos texto simples.
//
// O áudio vai por um link temporário deste backend (/v1/public/rec/<token>): vale
// 10 min, no máximo 3 downloads, só para aquela gravação. A Helena copia na hora da
// anotação e o link é apagado em seguida. O endereço do PBX nunca sai daqui.
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { prisma } from './db.js';
import { config } from './config.js';
import { requireAuth, type PanelToken } from './auth.js';
import { decryptSecret } from './crypto.js';
import { effectiveScope } from './rbac.js';
import { createContact } from './helena-admin.js';
import {
  scopedWhere, nameMap, transcriptOf, fetchFromPbx, recordingName, DIR_PT, STATUS_PT, TZ_MIN,
} from './routes-calls.js';

export class HttpError { constructor(readonly code: number, readonly msg: string) {} }

// ---------------------------------------------------------------------------
// Helena
// ---------------------------------------------------------------------------

export async function helenaToken(companyId: string | null): Promise<string> {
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
export function panels(companyId: string, token: string): Promise<Panel[]> {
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

/** Contato, cards dele e painéis/etapas (para criar card novo). */
async function crmLookup(companyId: string, token: string, phone: string | null) {
  const [plist, contact] = await Promise.all([panels(companyId, token), phone ? findContact(token, phone) : Promise.resolve(null)]);
  const cards = contact ? await contactCards(token, contact.id, plist) : [];
  return { phone, contact, cards, panels: plist.filter((p) => p.steps.length) };
}

/**
 * Card escolhido (confere na Helena) ou card novo numa etapa, já com o contato do número.
 * `contactName`: sem contato com esse número, cria o contato junto (só no card novo).
 */
export async function resolveCard(
  companyId: string, token: string, phone: string | null,
  b: { cardId?: string; newCard?: { stepId?: string; title?: string; contactName?: string } },
): Promise<{ cardId: string; cardKey: string | null; cardTitle: string | null; created: boolean }> {
  let cardId = String(b.cardId ?? '').trim();
  let created = false;
  if (!cardId) {
    const stepId = String(b.newCard?.stepId ?? '');
    const title = String(b.newCard?.title ?? '').trim().slice(0, 200);
    if (!stepId || !title) throw new HttpError(400, 'escolha um card ou informe etapa e título do card novo');
    const plist = await panels(companyId, token);
    if (!plist.some((p) => p.steps.some((s) => s.id === stepId))) throw new HttpError(400, 'etapa inválida');
    let contact = phone ? await findContact(token, phone) : null;
    const contactName = String(b.newCard?.contactName ?? '').trim().slice(0, 120);
    if (!contact && phone && contactName) {
      const c = await createContact(token, { name: contactName, phoneNumber: phone }).catch(() => null);
      if (c?.id) contact = { id: String(c.id), name: contactName };
    }
    const r = await H(token, 'POST', '/crm/v2/panel/card', { stepId, title, ...(contact ? { contactIds: [contact.id] } : {}) });
    if (r.status !== 200 && r.status !== 201) helenaFail('criar o card', r);
    cardId = String(r.j?.id ?? '');
    if (!cardId) throw new HttpError(502, 'o Comunic Chat não devolveu o card criado');
    created = true;
  } else if (!/^[0-9a-f-]{36}$/i.test(cardId)) throw new HttpError(400, 'card inválido');
  const card = await H(token, 'GET', `/crm/v2/panel/card/${cardId}`);
  if (card.status !== 200) helenaFail('o card', card);
  return { cardId, cardKey: card.j?.key != null ? String(card.j.key) : null, cardTitle: card.j?.title != null ? String(card.j.title) : null, created };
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
export function publicBase(req: FastifyRequest): string {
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

const loadCallRow = (id: string) => prisma.call.findUnique({ where: { id }, include: { transcripts: { orderBy: { legTime: 'asc' } } } });
type CallRow = NonNullable<Awaited<ReturnType<typeof loadCallRow>>>;

type NoteOpts = { details?: boolean; transcript?: boolean; audio?: boolean; link?: boolean; note?: string | null };

/** Linhas do resumo + transcrição (vazio se a chamada não tem). */
function transcriptLines(call: CallRow, names: Map<string, string>): string[] {
  const tr = transcriptOf(call, names);
  const lines: string[] = [];
  if (tr.summary) lines.push('', 'Resumo da IA', tr.summary);
  if (tr.segments.length) {
    let body = tr.segments.map((s) => `[${s.offset != null ? mmss(s.offset) : '—'}] ${s.speaker}: ${s.text}`).join('\n');
    if (body.length > MAX_TRANSCRIPT_CHARS) body = body.slice(0, MAX_TRANSCRIPT_CHARS) + '\n[…transcrição cortada; veja completa no painel]';
    lines.push('', 'Transcrição', body);
  }
  return lines;
}

/** Texto simples da anotação (a Helena mostra como veio). */
function noteText(call: CallRow, o: NoteOpts, names: Map<string, string>, senderId: string, base: string, via: string): string {
  const sender = names.get(senderId) || 'Comunic.SIP';
  const agent = call.helenaUserId ? names.get(call.helenaUserId) : null;
  const party = (num: string | null, name: string | null) => (name && num && name !== num ? `${name} (${num})` : num || name || '—');
  const lines: string[] = [];
  const dir = DIR_PT[call.direction ?? ''] ?? 'Chamada';
  lines.push(`Ligação ${dir.toLowerCase()} · ${localTime(call.startedAt)}`);
  if (o.details !== false) {
    lines.push(`De: ${party(call.fromNumber, call.fromName)}`);
    lines.push(`Para: ${party(call.toNumber, call.toName)}`);
    if (agent) lines.push(`Atendente: ${agent}${call.extensionNumber ? ` (ramal ${call.extensionNumber})` : ''}`);
    lines.push(`Status: ${STATUS_PT[call.status ?? ''] ?? call.status ?? '—'}${call.status === 'ANSWERED' ? ` · conversa de ${fmtDur(call.talkDuration)}` : ''}`);
  }
  const note = String(o.note ?? '').trim().slice(0, 2000);
  if (note) lines.push('', `Observação: ${note}`);
  if (o.transcript) lines.push(...transcriptLines(call, names));
  if (o.link) lines.push('', `Abrir no painel: ${base}/painel#chamada=${call.id}`);
  lines.push('', `Enviado por ${sender} ${via}`);
  return lines.join('\n');
}

/** Cria a anotação; com áudio, gera o link temporário que a Helena copia na hora. */
async function postNote(token: string, cardId: string, text: string, audioOf: CallRow | null, base: string): Promise<{ audioOk: boolean }> {
  let recToken: string | null = null;
  try {
    const fileUrls: string[] = [];
    if (audioOf) {
      recToken = newRecLink(audioOf.id);
      fileUrls.push(`${base}/v1/public/rec/${recToken}/${recordingName(audioOf).name}`);
    }
    const r = await H(token, 'POST', `/crm/v1/panel/card/${cardId}/note`, { text, ...(fileUrls.length ? { fileUrls } : {}) });
    if (r.status !== 200 && r.status !== 201) helenaFail('a anotação', r);
    return { audioOk: !audioOf || (Array.isArray(r.j?.files) && r.j.files.length > 0) };
  } finally {
    if (recToken) recLinks.delete(recToken);
  }
}

/** O que esta pessoa pode fazer com esta chamada (enviar, transcrição, áudio). */
async function callAccess(user: PanelToken, call: CallRow) {
  const inScope = async (perm: 'send_to_crm' | 'play_recording' | 'view_transcript' | 'download_recording') => {
    const sw = await scopedWhere(user, perm, { companyId: call.companyId ?? '*' });
    return Boolean(sw && (await prisma.call.count({ where: { AND: [sw.where, { id: call.id }] } })));
  };
  const send = await inScope('send_to_crm');
  // Transcrição = conteúdo da conversa (quem ouve gravações); áudio = exportar (quem baixa).
  const transcript = call.transcripts.length > 0 && (await inScope('view_transcript'));
  const audio = call.recordingId != null && Boolean(await effectiveScope(user, 'download_recording')) && (await inScope('download_recording'));
  return { send, transcript, audio };
}

// ---------------------------------------------------------------------------
// Vínculos feitos na extensão durante a ligação
// ---------------------------------------------------------------------------

const SKEW_MS = 90_000;                      // relógios PBX x servidor x momento em que a extensão viu
const MATCH_LOOKBACK_MS = 6 * 3600_000;      // a chamada começou até 6 h antes de ser vista (fila longa)
const LINK_EXPIRE_MS = 24 * 3600_000;        // não apareceu no CDR em 24 h: desiste
const AUDIO_WAIT_MS = 10 * 60_000;           // gravação aparece logo depois do CDR
const EDIT_QUIET_MS = 45_000;                // não anota enquanto a observação está sendo editada
const TRANSCRIPT_WAIT_MS = Math.max(10, Number(process.env.CRM_TRANSCRIPT_WAIT_MIN ?? 180) || 180) * 60_000;
const VIA_EXT = 'pela extensão Comunic.SIP';
const VIA_PANEL = 'pelo Comunic.SIP';

type LinkRow = NonNullable<Awaited<ReturnType<typeof prisma.crmLink.findUnique>>>;
type LinkOpts = { details?: boolean; transcript?: boolean; audio?: boolean; link?: boolean };

const last8 = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '').slice(-8);

/** A chamada do vínculo: mesmo número externo e em andamento entre "vista" e "vinculada/encerrada". */
async function matchCall(link: LinkRow): Promise<{ call: CallRow; mine: boolean } | null> {
  const t1 = +link.seenAt, t2 = +(link.endedAt ?? link.createdAt);
  const want = last8(link.phone);
  if (want.length < 8) return null;
  const rows = await prisma.call.findMany({
    where: {
      companyId: link.companyId,
      startedAt: { gte: new Date(t1 - MATCH_LOOKBACK_MS), lte: new Date(t1 + SKEW_MS) },
      OR: [{ direction: 'Inbound', fromNumber: { endsWith: want } }, { direction: 'Outbound', toNumber: { endsWith: want } }],
    },
    orderBy: { startedAt: 'desc' }, take: 50,
    include: { transcripts: { orderBy: { legTime: 'asc' } } },
  });
  // Ainda em curso quando foi vinculada (ou quando a extensão viu terminar): descarta a ligação anterior do mesmo número.
  const fits = rows.filter((c) => last8(externalNumber(c)) === want && c.startedAt && +c.startedAt + (c.callDuration ?? 0) * 1000 >= t2 - SKEW_MS);
  const isMine = (c: CallRow) => c.helenaUserId === link.userId || c.otherUserId === link.userId
    || (!!link.extension && (c.extensionNumber === link.extension || c.otherExtension === link.extension));
  const mine = fits.find(isMine);
  if (mine) return { call: mine, mine: true };
  return fits[0] ? { call: fits[0], mine: false } : null;
}

/** Permissões no processamento: chamada do próprio atendente vale pelo vínculo; senão, pelo escopo. */
async function linkAccess(actor: PanelToken, call: CallRow, mine: boolean) {
  if (!mine) return callAccess(actor, call);
  const [send, play, dl] = await Promise.all([
    effectiveScope(actor, 'send_to_crm'), effectiveScope(actor, 'view_transcript'), effectiveScope(actor, 'download_recording'),
  ]);
  return { send: !!send, transcript: !!play && call.transcripts.length > 0, audio: !!dl && call.recordingId != null };
}

const expectsTranscript = (c: CallRow) => c.status === 'ANSWERED' && (c.talkDuration ?? 0) > 0;

async function processLink(link: LinkRow, log: FastifyBaseLogger): Promise<void> {
  const now = Date.now();
  const opts = (link.opts ?? {}) as LinkOpts;
  const actor = link.actor as unknown as PanelToken;

  if (link.status === 'PENDING') {
    // Mexeu há pouco (observação sendo escrita depois de desligar): espera parar.
    if (now - +link.updatedAt < EDIT_QUIET_MS) return;
    const m = await matchCall(link);
    if (!m) {
      if (now - +link.createdAt > LINK_EXPIRE_MS) {
        await prisma.crmLink.update({ where: { id: link.id }, data: { status: 'EXPIRED', error: 'a chamada não apareceu no histórico do PBX' } });
      }
      return;
    }
    const { call, mine } = m;
    const acc = await linkAccess(actor, call, mine);
    if (!acc.send) {
      await prisma.crmLink.update({ where: { id: link.id }, data: { status: 'FAILED', callId: call.id, error: 'a chamada encontrada está fora do seu escopo' } });
      return;
    }
    const callEnd = +call.startedAt! + (call.callDuration ?? 0) * 1000;
    const wantAudio = !!opts.audio && acc.audio;
    // Pediu áudio e a ligação foi atendida, mas a gravação ainda não foi ligada à chamada: espera um pouco.
    if (opts.audio && !wantAudio && call.status === 'ANSWERED' && call.recordingId == null && now - callEnd < AUDIO_WAIT_MS) return;
    const transcriptNow = !!opts.transcript && acc.transcript;
    const token = await helenaToken(link.companyId);
    const names = await nameMap(link.companyId);
    const text = noteText(call, { ...opts, transcript: transcriptNow, note: link.note }, names, link.userId, link.baseUrl, VIA_EXT);
    const { audioOk } = await postNote(token, link.cardId, text, wantAudio ? call : null, link.baseUrl);
    const waitTranscript = !!opts.transcript && !transcriptNow && expectsTranscript(call);
    await prisma.crmLink.update({
      where: { id: link.id },
      data: { status: waitTranscript ? 'NOTED' : 'DONE', callId: call.id, notedAt: new Date(), error: audioOk ? null : 'o áudio não foi anexado (o Comunic Chat não conseguiu baixar)' },
    });
    await prisma.auditLog.create({
      data: {
        companyId: link.companyId, actor: link.userId, action: 'crm_note',
        payload: { via: 'extension', linkId: link.id, callId: call.id, cardId: link.cardId, cardKey: link.cardKey, createdCard: link.createdCard, transcript: transcriptNow, audio: wantAudio, audioOk, link: !!opts.link },
      },
    });
    log.info({ linkId: link.id, callId: call.id, cardKey: link.cardKey }, 'CRM: chamada anotada no card (vínculo da extensão)');
    return;
  }

  if (link.status === 'NOTED' && link.callId) {
    const call = await loadCallRow(link.callId);
    if (!call) { await prisma.crmLink.update({ where: { id: link.id }, data: { status: 'DONE' } }); return; }
    if (!call.transcripts.length) {
      if (now - +(link.notedAt ?? link.createdAt) > TRANSCRIPT_WAIT_MS) {
        await prisma.crmLink.update({ where: { id: link.id }, data: { status: 'DONE', error: 'a transcrição não ficou pronta a tempo' } });
      }
      return;
    }
    const mine = call.helenaUserId === link.userId || call.otherUserId === link.userId
      || (!!link.extension && (call.extensionNumber === link.extension || call.otherExtension === link.extension));
    const acc = await linkAccess(actor, call, mine);
    if (!acc.transcript) { await prisma.crmLink.update({ where: { id: link.id }, data: { status: 'DONE' } }); return; }
    const token = await helenaToken(link.companyId);
    const names = await nameMap(link.companyId);
    const dir = DIR_PT[call.direction ?? ''] ?? 'Chamada';
    const sender = names.get(link.userId) || 'Comunic.SIP';
    const text = [`Resumo e transcrição · ligação ${dir.toLowerCase()} · ${localTime(call.startedAt)}`, ...transcriptLines(call, names), '', `Enviado por ${sender} ${VIA_EXT}`].join('\n');
    await postNote(token, link.cardId, text, null, link.baseUrl);
    await prisma.crmLink.update({ where: { id: link.id }, data: { status: 'DONE', error: null } });
    await prisma.auditLog.create({
      data: { companyId: link.companyId, actor: link.userId, action: 'crm_note', payload: { via: 'extension', linkId: link.id, callId: call.id, cardId: link.cardId, cardKey: link.cardKey, transcriptOnly: true } },
    });
  }
}

let processing = false;
async function processLinks(log: FastifyBaseLogger): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    const links = await prisma.crmLink.findMany({ where: { status: { in: ['PENDING', 'NOTED'] } }, orderBy: { createdAt: 'asc' }, take: 200 });
    for (const link of links) {
      try {
        await processLink(link, log);
      } catch (e: any) {
        const msg = e instanceof HttpError ? e.msg : String(e?.message ?? e).slice(0, 300);
        log.warn({ linkId: link.id, err: msg }, 'CRM: falha ao anotar vínculo da extensão');
        const old = Date.now() - +link.createdAt > LINK_EXPIRE_MS;
        await prisma.crmLink.update({ where: { id: link.id }, data: { error: msg, ...(old ? { status: 'FAILED' } : {}) } }).catch(() => {});
      }
    }
  } finally {
    processing = false;
  }
}

/** Anota os vínculos pendentes a cada minuto (o CDR é coletado a cada 2 min). */
export function startCrmLinks(log: FastifyBaseLogger): void {
  setInterval(() => processLinks(log).catch(() => {}), 60_000).unref();
}

const LINK_STATUS_PT: Record<string, string> = {
  PENDING: 'esperando a ligação terminar', NOTED: 'anotado · esperando a transcrição', DONE: 'anotado no card',
  EXPIRED: 'a ligação não apareceu no histórico', FAILED: 'falhou', CANCELED: 'desvinculado',
};
const linkView = (l: LinkRow) => ({
  id: l.id, status: l.status, statusText: LINK_STATUS_PT[l.status] ?? l.status, error: l.error,
  cardId: l.cardId, cardKey: l.cardKey, cardTitle: l.cardTitle, createdCard: l.createdCard,
  note: l.note ?? '', opts: l.opts,
});

export async function registerCrmRoutes(app: FastifyInstance): Promise<void> {
  /** A chamada, no escopo de send_to_crm (e a permissão de cada parte do conteúdo). */
  async function loadCall(user: PanelToken, id: string) {
    const call = await loadCallRow(id);
    if (!call) throw new HttpError(404, 'chamada não encontrada');
    const acc = await callAccess(user, call);
    if (!acc.send) throw new HttpError(403, 'fora do seu escopo');
    return { call, canTranscript: acc.transcript, canAudio: acc.audio };
  }

  const fail = (req: FastifyRequest, reply: any, e: unknown) => {
    if (e instanceof HttpError) return reply.code(e.code).send({ error: e.msg });
    req.log.error(e);
    return reply.code(500).send({ error: 'falha inesperada' });
  };

  // ---------------- Painel: chamada já no CDR ----------------

  // Contato da chamada, cards dele e painéis/etapas (para criar card novo).
  app.get('/v1/panel/calls/:id/crm', { preHandler: requireAuth('send_to_crm') }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const { call, canTranscript, canAudio } = await loadCall(user, String((req.params as any).id));
      const token = await helenaToken(call.companyId);
      return { ...(await crmLookup(call.companyId!, token, externalNumber(call))), can: { transcript: canTranscript, audio: canAudio } };
    } catch (e) { return fail(req, reply, e); }
  });

  // Cria a anotação no card (existente ou novo) com o que a pessoa escolheu.
  app.post('/v1/panel/calls/:id/crm', { preHandler: requireAuth('send_to_crm') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as {
      cardId?: string; newCard?: { stepId?: string; title?: string };
      details?: boolean; transcript?: boolean; audio?: boolean; link?: boolean; note?: string;
    };
    try {
      const { call, canTranscript, canAudio } = await loadCall(user, String((req.params as any).id));
      if (b.transcript && !canTranscript) throw new HttpError(403, 'você não pode enviar a transcrição desta chamada');
      if (b.audio && !canAudio) throw new HttpError(403, 'para anexar o áudio é preciso ter permissão de baixar gravações');
      const token = await helenaToken(call.companyId);
      const card = await resolveCard(call.companyId!, token, externalNumber(call), b);
      const base = publicBase(req);
      const names = await nameMap(call.companyId);
      const text = noteText(call, b, names, user.userId, base, VIA_PANEL);
      const { audioOk } = await postNote(token, card.cardId, text, b.audio ? call : null, base);
      await prisma.auditLog.create({
        data: {
          companyId: call.companyId, actor: user.userId, action: 'crm_note',
          payload: { callId: call.id, cardId: card.cardId, cardKey: card.cardKey, createdCard: card.created, transcript: !!b.transcript, audio: !!b.audio, audioOk, link: !!b.link },
        },
      });
      return { ok: true, cardId: card.cardId, cardKey: card.cardKey, cardTitle: card.cardTitle, createdCard: card.created, audioOk };
    } catch (e) { return fail(req, reply, e); }
  });

  // ---------------- Extensão: durante a ligação ----------------

  // O que o atendente pode fazer (o botão CRM só aparece com send_to_crm).
  app.get('/v1/me/crm', { preHandler: requireAuth() }, async (req) => {
    const user = req.user as PanelToken;
    const [send, play, dl] = await Promise.all([
      effectiveScope(user, 'send_to_crm'), effectiveScope(user, 'view_transcript'), effectiveScope(user, 'download_recording'),
    ]);
    return { send: !!send, transcript: !!play, audio: !!dl };
  });

  // Contato do número da ligação, cards dele e painéis/etapas.
  app.get('/v1/me/crm/lookup', { preHandler: requireAuth('send_to_crm'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = req.user as PanelToken;
    try {
      const phone = String((req.query as any).phone ?? '').replace(/\D/g, '');
      if (phone.length < 8) throw new HttpError(400, 'número externo inválido (ligação interna?)');
      const token = await helenaToken(user.companyId);
      return await crmLookup(user.companyId, token, phone);
    } catch (e) { return fail(req, reply, e); }
  });

  // Vincula a ligação a um card (existente ou novo, criado agora). A anotação entra quando ela terminar.
  app.post('/v1/me/crm/links', { preHandler: requireAuth('send_to_crm'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as {
      phone?: string; direction?: string; elapsedS?: number; endedAgoS?: number | null;
      cardId?: string; newCard?: { stepId?: string; title?: string; contactName?: string };
      note?: string; details?: boolean; transcript?: boolean; audio?: boolean; link?: boolean;
    };
    try {
      const phone = String(b.phone ?? '').replace(/\D/g, '');
      if (phone.length < 8) throw new HttpError(400, 'número externo inválido (ligação interna?)');
      const clamp = (v: unknown, max: number) => Math.min(max, Math.max(0, Math.floor(Number(v) || 0)));
      const elapsedS = clamp(b.elapsedS, 6 * 3600);
      const ended = b.endedAgoS != null;
      const endedAgoS = ended ? clamp(b.endedAgoS, elapsedS) : 0;
      if (ended && endedAgoS > 3600) throw new HttpError(400, 'a ligação terminou há muito tempo: envie pelo painel (Chamadas)');
      if (b.transcript && !(await effectiveScope(user, 'view_transcript'))) throw new HttpError(403, 'você não pode enviar transcrições');
      if (b.audio && !(await effectiveScope(user, 'download_recording'))) throw new HttpError(403, 'para anexar o áudio é preciso ter permissão de baixar gravações');

      const token = await helenaToken(user.companyId);
      const card = await resolveCard(user.companyId, token, phone, b);
      const ext = await prisma.extensionLink.findUnique({
        where: { companyId_helenaUserId: { companyId: user.companyId, helenaUserId: user.userId } }, select: { extensionNumber: true },
      });
      const now = Date.now();
      const { iat: _i, exp: _e, ...actor } = user as PanelToken & { iat?: number; exp?: number };
      const link = await prisma.crmLink.create({
        data: {
          companyId: user.companyId, userId: user.userId, actor: actor as any, extension: ext?.extensionNumber ?? null,
          phone, direction: b.direction === 'inbound' || b.direction === 'outbound' ? b.direction : null,
          seenAt: new Date(now - elapsedS * 1000), endedAt: ended ? new Date(now - endedAgoS * 1000) : null,
          cardId: card.cardId, cardKey: card.cardKey, cardTitle: card.cardTitle, createdCard: card.created,
          note: String(b.note ?? '').trim().slice(0, 2000) || null,
          opts: { details: b.details !== false, transcript: !!b.transcript, audio: !!b.audio, link: b.link !== false },
          baseUrl: publicBase(req),
        },
      });
      await prisma.auditLog.create({
        data: { companyId: user.companyId, actor: user.userId, action: 'crm_link', payload: { linkId: link.id, cardId: card.cardId, cardKey: card.cardKey, createdCard: card.created } },
      });
      return linkView(link);
    } catch (e) { return fail(req, reply, e); }
  });

  /** Vínculo do próprio atendente. */
  async function ownLink(user: PanelToken, id: string): Promise<LinkRow> {
    const l = /^[0-9a-f-]{36}$/i.test(id) ? await prisma.crmLink.findUnique({ where: { id } }) : null;
    if (!l || l.userId !== user.userId || l.companyId !== user.companyId) throw new HttpError(404, 'vínculo não encontrado');
    return l;
  }

  app.get('/v1/me/crm/links/:id', { preHandler: requireAuth() }, async (req, reply) => {
    try { return linkView(await ownLink(req.user as PanelToken, String((req.params as any).id))); } catch (e) { return fail(req, reply, e); }
  });

  // Enquanto não anotou: muda a observação/o que enviar e avisa que a ligação terminou.
  app.patch('/v1/me/crm/links/:id', { preHandler: requireAuth('send_to_crm') }, async (req, reply) => {
    const user = req.user as PanelToken;
    const b = (req.body ?? {}) as { note?: string; transcript?: boolean; audio?: boolean; endedAgoS?: number };
    try {
      const l = await ownLink(user, String((req.params as any).id));
      if (l.status !== 'PENDING') throw new HttpError(409, 'a anotação já foi feita no card');
      if (b.transcript && !(await effectiveScope(user, 'view_transcript'))) throw new HttpError(403, 'você não pode enviar transcrições');
      if (b.audio && !(await effectiveScope(user, 'download_recording'))) throw new HttpError(403, 'para anexar o áudio é preciso ter permissão de baixar gravações');
      const opts = { ...(l.opts as LinkOpts), ...(b.transcript !== undefined ? { transcript: !!b.transcript } : {}), ...(b.audio !== undefined ? { audio: !!b.audio } : {}) };
      const endedAt = b.endedAgoS != null && !l.endedAt ? new Date(Date.now() - Math.min(3600, Math.max(0, Number(b.endedAgoS) || 0)) * 1000) : undefined;
      const upd = await prisma.crmLink.update({
        where: { id: l.id },
        data: { opts, ...(b.note !== undefined ? { note: String(b.note).trim().slice(0, 2000) || null } : {}), ...(endedAt ? { endedAt } : {}) },
      });
      return linkView(upd);
    } catch (e) { return fail(req, reply, e); }
  });

  // Desvincular (só antes de anotar). Card criado continua no CRM.
  app.delete('/v1/me/crm/links/:id', { preHandler: requireAuth() }, async (req, reply) => {
    try {
      const l = await ownLink(req.user as PanelToken, String((req.params as any).id));
      if (l.status !== 'PENDING') throw new HttpError(409, 'a anotação já foi feita no card');
      return linkView(await prisma.crmLink.update({ where: { id: l.id }, data: { status: 'CANCELED' } }));
    } catch (e) { return fail(req, reply, e); }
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
