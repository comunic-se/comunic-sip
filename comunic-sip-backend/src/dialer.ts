// Disparador de ligações: motor que disca as campanhas, um número por vez por ramal.
// Ver docs/disparador-de-ligacoes.md.
//
// Mesma lógica do Comunic Shot (Python, usado em produção no PBX da Comunic):
//   - origem = fila "Disparador <ramal>" que só tem o ramal como agente; o PBX liga para o
//     número externo e, quando ele atende, entrega na fila, que toca o ramal;
//   - espera o ramal ficar livre e o horário da campanha; call/query a cada 1 s;
//   - tempo de toque esgotado -> desliga e marca "não atendeu"; 3 erros seguidos param;
//   - pausar nunca corta uma conversa.
// Novidades: só disca com o ramal CONECTADO (presença da extensão), cria o card no CRM
// para quem atendeu e deixa um vínculo de CRM para anotar dados/áudio/transcrição.
//
// O estado durável fica no banco (dial_campaign / dial_target); o estado ao vivo (fase,
// número atual, log) fica em memória. Ao reiniciar, campanhas RUNNING voltam sozinhas e o
// número que estava sendo discado vira INTERRUPTED (não religa sozinho).
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from './db.js';
import { decryptSecret } from './crypto.js';
import { getPresence } from './presence.js';
import { TZ_MIN } from './routes-calls.js';
import { helenaToken, resolveCard, HttpError as CrmHttpError } from './routes-crm.js';
import {
  PbxApiError, ERR_DUPLICATE, callDial, callQuery, callHangup, createQueue, getQueue,
  findQueueByNumber, findExtensionsByNumber, queueAgentStatus, type PbxCreds, type PbxActiveCall, type PbxCallMember,
} from './yeastar.js';

export class DialerError extends Error {
  constructor(readonly code: number, msg: string) { super(msg); }
}

const POLL_MS = 1000;            // consulta da chamada em curso
const WAIT_MS = 2000;            // consulta enquanto espera ramal/horário
const APPEAR_GRACE_MS = 5000;    // tempo para a chamada aparecer no call/query
const MAX_CALL_MS = 4 * 3600_000;
const MAX_ERRORS_IN_ROW = 3;
const FREE_CHECKS = 2;           // ramal livre em 2 consultas seguidas antes de discar
const GONE_CHECKS = 3;           // após atender: chamada sumida e ramal livre em 3 consultas = fim da conversa
const ANSWERED = new Set(['ANSWER', 'ANSWERED']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Lista de números (colar do Excel / CSV)
// ---------------------------------------------------------------------------

/** DDD + número (sem 55) para telefone brasileiro; senão só dígitos (0800, internacional). */
export function normalizePhone(text: string): string | null {
  const raw = String(text ?? '');
  if (/[/:]/.test(raw)) return null;                                  // datas e horários
  if (/\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/?\d{4}-?\d{2}/.test(raw)) return null; // CPF/CNPJ
  let d = raw.replace(/\D/g, '');
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  // 0 + DDD + número vira DDD + número; 0800/0300/0500/0303/0900 ficam como estão
  if (d.length === 11 && d.startsWith('0') && !/^0[35890]0/.test(d)) d = d.slice(1);
  if (d.length < 8 || d.length > 15) return null;
  return d;
}

/**
 * Linhas coladas do Excel (tab), CSV com ; ou , e número sozinho. Número e nome em
 * qualquer ordem; cabeçalho e linhas sem telefone são ignorados (igual ao Comunic Shot).
 */
export function parseList(text: string): { items: { phone: string; name: string }[]; ignored: number } {
  const items: { phone: string; name: string }[] = [];
  let ignored = 0;
  const hasLetter = (p: string) => /[A-Za-zÀ-ÿ]/.test(p);
  for (const line of String(text ?? '').replace(/^﻿/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = (line.includes('\t') ? line.split('\t') : line.includes(';') ? line.split(';') : line.includes(',') ? line.split(',') : [line])
      .map((p) => p.trim().replace(/^"|"$/g, '').trim());
    const idx = parts.findIndex((p) => p.replace(/\D/g, '').length >= 8 && !hasLetter(p) && !/[/:]/.test(p));
    if (idx < 0) { if (/\d/.test(line) && !hasLetter(line)) ignored++; continue; }
    const phone = normalizePhone(parts[idx]);
    if (!phone) { ignored++; continue; }
    const name = parts.find((p, i) => i !== idx && p && hasLetter(p)) ?? '';
    items.push({ phone, name: name.slice(0, 120) });
  }
  return { items, ignored };
}

// ---------------------------------------------------------------------------
// Contexto: PBX da empresa e fila do disparador do ramal
// ---------------------------------------------------------------------------

interface Ctx { companyId: string; pbxId: string; creds: PbxCreds; ranges: { fromExt: string; toExt: string }[] }

export async function companyCtx(companyId: string): Promise<Ctx> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, include: { pbx: true, ranges: true } });
  if (!company) throw new DialerError(404, 'empresa não encontrada');
  const pbx = company.pbx;
  if (!pbx.clientIdEnc || !pbx.clientSecretEnc) {
    throw new DialerError(400, 'API do PBX não configurada (Client ID/Secret no cadastro do PBX)');
  }
  return {
    companyId: company.id, pbxId: pbx.id, ranges: company.ranges,
    creds: { baseUrl: pbx.baseUrl.replace(/\/+$/, ''), accessId: decryptSecret(pbx.clientIdEnc), accessKey: decryptSecret(pbx.clientSecretEnc) },
  };
}

/** Números livres do bloco, do fim para o começo (o começo costuma ser dos ramais). */
async function freeNumbers(ctx: Ctx): Promise<string[]> {
  const used = new Set<string>();
  const [links, queues, dq] = await Promise.all([
    prisma.extensionLink.findMany({ where: { companyId: ctx.companyId }, select: { extensionNumber: true } }),
    prisma.queueLink.findMany({ where: { pbxId: ctx.pbxId }, select: { queueNumber: true } }),
    prisma.dialerQueue.findMany({ where: { pbxId: ctx.pbxId }, select: { queueNumber: true } }),
  ]);
  links.forEach((l) => used.add(l.extensionNumber));
  queues.forEach((q) => used.add(q.queueNumber));
  dq.forEach((q) => used.add(q.queueNumber));
  const out: string[] = [];
  for (const r of ctx.ranges) {
    const len = r.fromExt.length;
    for (let n = Number(r.toExt); n >= Number(r.fromExt) && out.length < 200; n--) {
      const s = String(n).padStart(len, '0');
      if (!used.has(s)) out.push(s);
    }
  }
  return out;
}

/**
 * Fila do disparador do ramal: a que já existe (conferida no PBX) ou uma nova num
 * número livre do bloco. Número ocupado no PBX por outro objeto (grupo, URA...) -> tenta o próximo.
 */
export async function ensureDialerQueue(ctx: Ctx, extension: string): Promise<{ number: string; pbxQueueId: number }> {
  const existing = await prisma.dialerQueue.findUnique({ where: { pbxId_extension: { pbxId: ctx.pbxId, extension } } });
  if (existing) {
    const q = await getQueue(ctx.creds, existing.pbxQueueId).catch(() => undefined);
    if (q && String(q.number) === existing.queueNumber) return { number: existing.queueNumber, pbxQueueId: existing.pbxQueueId };
    if (q === null) await prisma.dialerQueue.delete({ where: { id: existing.id } }); // apagada direto no PBX: recria
    else if (q === undefined) throw new DialerError(502, 'não consegui conferir a fila do disparador no PBX');
  }
  const ext = (await findExtensionsByNumber(ctx.creds, [extension])).get(extension);
  if (!ext) throw new DialerError(400, `ramal ${extension} não existe no PBX`);
  const name = `Disparador ${extension}`;
  const body = (number: string) => ({
    number, name, ring_strategy: 'ring_all', max_wait_time: 60,
    fail_dest: 'end_call', fail_dest_prefix: '', fail_dest_value: '',
    static_agent_list: [{ value: String(ext.id), type: 'extension' }],
    dynamic_agent_list: [], manager_list: [],
  });
  let tries = 0;
  for (const number of await freeNumbers(ctx)) {
    if (++tries > 15) break;
    let pbxQueueId: number;
    try {
      pbxQueueId = await createQueue(ctx.creds, body(number));
    } catch (e) {
      if (e instanceof PbxApiError && e.errcode === ERR_DUPLICATE) continue; // número usado por grupo/URA/fluxo
      if (e instanceof PbxApiError && e.uncertain) {
        const found = await findQueueByNumber(ctx.creds, number).catch(() => null);
        if (!found || found.name !== name) throw new DialerError(502, 'o PBX não respondeu ao criar a fila do disparador; tente de novo');
        pbxQueueId = Number(found.id);
      } else throw e;
    }
    await prisma.dialerQueue.create({ data: { companyId: ctx.companyId, pbxId: ctx.pbxId, extension, pbxQueueId, queueNumber: number } });
    await prisma.auditLog.create({ data: { companyId: ctx.companyId, actor: 'dialer', action: 'dialer_queue_create', payload: { extension, number, pbxQueueId } } });
    return { number, pbxQueueId };
  }
  throw new DialerError(409, 'não há número livre no bloco da empresa para a fila do disparador');
}

// ---------------------------------------------------------------------------
// Estado ao vivo
// ---------------------------------------------------------------------------

export type Phase = 'idle' | 'connecting' | 'waiting_presence' | 'waiting_busy' | 'out_of_hours'
  | 'dialing' | 'ringing' | 'talking' | 'interval' | 'done' | 'error' | 'paused';

interface Live {
  phase: Phase;
  message: string;
  since: number;
  /** Número em curso. linkId/card: vínculo de CRM criado quando o cliente atende (a extensão usa para a observação). */
  current: {
    targetId: string; phone: string; name: string | null; startedAt: number;
    cardKey?: string | null; cardTitle?: string | null; linkId?: string | null;
  } | null;
  log: { at: number; text: string; kind: 'info' | 'ok' | 'warn' | 'error' }[];
}

interface Runner { pause: boolean; done: Promise<void> }

const runners = new Map<string, Runner>();
const lives = new Map<string, Live>();

function live(id: string): Live {
  let l = lives.get(id);
  if (!l) { l = { phase: 'idle', message: '', since: Date.now(), current: null, log: [] }; lives.set(id, l); }
  return l;
}
function setPhase(id: string, phase: Phase, message: string) {
  const l = live(id);
  if (l.phase !== phase) l.since = Date.now();
  l.phase = phase; l.message = message;
}
function logLine(id: string, text: string, kind: Live['log'][number]['kind'] = 'info') {
  const l = live(id);
  l.log.unshift({ at: Date.now(), text, kind });
  l.log.length = Math.min(l.log.length, 40);
}

export function liveState(id: string) {
  const l = lives.get(id);
  const running = runners.has(id);
  if (!l) return { running, phase: running ? 'connecting' : 'idle', message: '', seconds: 0, current: null, log: [], pausing: false };
  return {
    running, pausing: running && !!runners.get(id)?.pause,
    phase: l.phase, message: l.message, seconds: Math.floor((Date.now() - l.since) / 1000),
    current: l.current, log: l.log.slice(0, 20),
  };
}

export const isRunning = (id: string) => runners.has(id);

// ---------------------------------------------------------------------------
// Chamada
// ---------------------------------------------------------------------------

const legs = (c: PbxActiveCall | null | undefined): [string, PbxCallMember][] =>
  (c?.members ?? []).flatMap((m) => Object.entries(m ?? {}).map(([t, d]) => [t, d ?? {}] as [string, PbxCallMember]));
const active = (c: PbxActiveCall | null | undefined) => legs(c).some(([, d]) => d.member_status !== 'BYE');
/**
 * O PRÓPRIO ramal está nesta chamada? Só a perna dele conta: uma ligação que passou pelo
 * ramal e foi transferida/puxada por outro continua ativa no call/query do ramal, mas a
 * perna dele fica BYE (visto no PBX em 02/12/2026: 4004 BYE, 4003 ANSWER).
 */
const extOnCall = (c: PbxActiveCall | null | undefined, ext: string) =>
  legs(c).some(([t, d]) => t === 'extension' && String(d.number ?? '') === ext && d.member_status !== 'BYE');
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

/** Perna externa da chamada (a do cliente). `strict`: só se o destino bater (últimos 8 dígitos). */
function externalLeg(c: PbxActiveCall | null | undefined, dest: string, strict = false): PbxCallMember | null {
  const want = digits(dest).slice(-8);
  const ext = legs(c).filter(([t]) => t === 'outbound').map(([, d]) => d);
  const hit = ext.find((d) => want && digits(d.to).endsWith(want));
  return hit ?? (strict ? null : ext[0] ?? null);
}

async function locate(creds: PbxCreds, callId: string | null, dest: string): Promise<PbxActiveCall | null> {
  if (callId) {
    const c = (await callQuery(creds, { call_id: callId }))[0];
    if (c) return c;
  }
  return (await callQuery(creds, { type: 'outbound' })).find((c) => externalLeg(c, dest, true)) ?? null;
}

async function hangupAll(creds: PbxCreds, c: PbxActiveCall | null) {
  for (const [, d] of legs(c)) {
    if (d.channel_id && d.member_status !== 'BYE') await callHangup(creds, d.channel_id).catch(() => undefined);
  }
}

type DialResult =
  | { status: 'ANSWERED'; talk: number; answeredAt: Date; callId: string | null }
  | { status: 'NO_ANSWER' | 'ERROR'; detail: string; callId: string | null }
  | { status: 'PENDING' };

// ---------------------------------------------------------------------------
// Laço da campanha
// ---------------------------------------------------------------------------

type Campaign = NonNullable<Awaited<ReturnType<typeof prisma.dialCampaign.findUnique>>>;
type Target = NonNullable<Awaited<ReturnType<typeof prisma.dialTarget.findUnique>>>;

/** "HH:MM" agora no fuso do PBX. */
function pbxClock(): string {
  return new Date(Date.now() + TZ_MIN * 60_000).toISOString().slice(11, 16);
}
export function inHours(c: { hourStart: string | null; hourEnd: string | null }): boolean {
  if (!c.hourStart || !c.hourEnd) return true;
  const now = pbxClock();
  return c.hourStart <= now && now <= c.hourEnd;
}

const nextTarget = (campaignId: string) =>
  prisma.dialTarget.findFirst({ where: { campaignId, status: 'PENDING' }, orderBy: { position: 'asc' } });

async function setStatus(id: string, data: Partial<Pick<Campaign, 'status' | 'lastError' | 'finishedAt'>>) {
  await prisma.dialCampaign.update({ where: { id }, data }).catch(() => undefined);
}

/**
 * Estado do atendente pela fila do disparador (queue/agent_status): 'busy' = em ligação,
 * tocando ou em espera; 'idle' = livre; null = o PBX não informou.
 */
async function agentState(creds: PbxCreds, queueId: number, extension: string): Promise<'idle' | 'busy' | null> {
  try {
    const a = (await queueAgentStatus(creds, queueId)).find((x) => String(x.number) === extension);
    const st = Number(a?.call_status);
    if ([2, 3, 4, 5].includes(st)) return 'busy';
    return st === 1 ? 'idle' : null;
  } catch { return null; }
}

/**
 * Ramal ocupado por QUALQUER sinal: chamada ativa no call/query do ramal ou agente não
 * livre na fila. 'unknown' = o PBX não respondeu nenhum dos dois.
 */
async function extState(creds: PbxCreds, queueId: number, extension: string): Promise<{ state: 'busy' | 'free' | 'unknown'; why: string }> {
  const [calls, state] = await Promise.all([
    callQuery(creds, { extension }).then((l) => l.some((c) => extOnCall(c, extension))).catch(() => null),
    agentState(creds, queueId, extension),
  ]);
  if (calls === true) return { state: 'busy', why: 'o PBX mostra uma ligação ativa no ramal' };
  if (state === 'busy') return { state: 'busy', why: 'a fila do disparador mostra o atendente ocupado' };
  if (calls === null && state === null) return { state: 'unknown', why: 'o PBX não respondeu à consulta do ramal' };
  return { state: 'free', why: '' };
}

/** Espera horário, ramal conectado e ramal livre (confirmado 2 vezes seguidas). false = pausaram/cancelaram. */
async function waitReady(r: Runner, c: Campaign, creds: PbxCreds, queueId: number): Promise<boolean> {
  let freeChecks = 0;
  let st: Awaited<ReturnType<typeof extState>>;
  while (!r.pause) {
    const fresh = await prisma.dialCampaign.findUnique({ where: { id: c.id }, select: { status: true, hourStart: true, hourEnd: true } });
    if (!fresh || fresh.status !== 'RUNNING') return false;
    const link = await prisma.extensionLink.findUnique({
      where: { companyId_helenaUserId: { companyId: c.companyId, helenaUserId: c.ownerUserId } }, select: { extensionNumber: true },
    });
    if (link?.extensionNumber !== c.extension) throw new DialerError(409, `o ramal ${c.extension} não está mais vinculado a este atendente`);
    if (!inHours(fresh)) {
      freeChecks = 0;
      setPhase(c.id, 'out_of_hours', `Fora do horário. A discagem volta às ${fresh.hourStart}.`);
    } else if (getPresence(c.companyId, c.ownerUserId).status !== 'online') {
      freeChecks = 0;
      setPhase(c.id, 'waiting_presence', `Esperando o ramal ${c.extension} conectar (extensão aberta com o Comunic Chat).`);
    } else if ((st = await extState(creds, queueId, c.extension)).state !== 'free') { // na dúvida, espera
      freeChecks = 0;
      setPhase(c.id, 'waiting_busy', st.state === 'busy'
        ? `O ramal ${c.extension} está em ligação (${st.why}). A próxima sai quando ele desligar.`
        : `Esperando: ${st.why}. Tento de novo em instantes.`);
    } else if (++freeChecks >= FREE_CHECKS) {
      return true;
    }
    await sleep(freeChecks ? POLL_MS : WAIT_MS);
  }
  return false;
}

async function dialOne(r: Runner, c: Campaign, creds: PbxCreds, queue: { number: string; pbxQueueId: number }, t: Target,
  onAnswered: () => void): Promise<DialResult> {
  const dest = `${c.dialPrefix ?? ''}${t.phone}`;
  const started = Date.now();
  setPhase(c.id, 'dialing', 'Discando…');
  let callId: string | null = null;
  try {
    callId = await callDial(creds, queue.number, dest, c.extension);
  } catch (e) {
    // Sem resposta (rede): a chamada pode ter saído; segue procurando por ela.
    if (!(e instanceof PbxApiError) || !e.uncertain) {
      const msg = e instanceof PbxApiError ? `${e.errmsg} (código ${e.errcode})` : String((e as Error)?.message ?? e);
      return { status: 'ERROR', detail: `o PBX recusou a discagem: ${msg}`, callId: null };
    }
  }
  setPhase(c.id, 'ringing', 'Chamando o cliente…');
  let answeredAt: number | null = null, seen = false, lastSeen = started, lastActive = started, goneChecks = 0;
  const answered = () => {
    if (answeredAt !== null) return;
    answeredAt = Date.now();
    setPhase(c.id, 'talking', `Cliente atendeu e foi passado para o ramal ${c.extension}.`);
    onAnswered();
  };
  while (Date.now() - started < MAX_CALL_MS) {
    await sleep(POLL_MS);
    const call = await locate(creds, callId, dest).catch(() => null);
    if (call && active(call)) {
      seen = true; lastSeen = lastActive = Date.now(); goneChecks = 0;
      callId = call.call_id ?? callId;
      const st = String(externalLeg(call, dest)?.member_status ?? '');
      // Atendeu: a perna do cliente diz ANSWER, ou a fila já está tocando/falando com o
      // atendente (ele estava livre antes da discagem, então é esta chamada).
      if (answeredAt === null && (ANSWERED.has(st) || (await agentState(creds, queue.pbxQueueId, c.extension)) === 'busy')) answered();
      if (answeredAt === null) {
        if (r.pause) { await hangupAll(creds, call); return { status: 'PENDING' }; }
        if (Date.now() - started > c.ringSeconds * 1000) {
          await hangupAll(creds, call);
          await sleep(1000);
          return { status: 'NO_ANSWER', detail: 'Ninguém atendeu', callId };
        }
      }
      continue;
    }
    // A chamada sumiu do call/query. Ao passar para a fila/ramal o PBX pode trocar a
    // identificação dela: antes de concluir, confere se o atendente ainda está ocupado.
    // O atendente estava livre antes da discagem: ocupado agora = esta chamada chegou nele.
    const now = (await extState(creds, queue.pbxQueueId, c.extension)).state;
    if (now === 'busy') { answered(); callId = null; lastActive = Date.now(); goneChecks = 0; continue; }
    if (now === 'unknown' && (answeredAt !== null || Date.now() - started < c.ringSeconds * 1000)) continue; // sem resposta do PBX: não conclui
    if (!seen && Date.now() - lastSeen < APPEAR_GRACE_MS) continue;
    if (answeredAt !== null) {
      if (++goneChecks < GONE_CHECKS) continue; // livre em consultas seguidas: aí sim acabou
      return { status: 'ANSWERED', talk: Math.round((lastActive - answeredAt) / 1000), answeredAt: new Date(answeredAt), callId };
    }
    if (!seen) return { status: 'ERROR', detail: 'a ligação não chegou a ser feita (confira a permissão de saída, a rota e o prefixo)', callId };
    return { status: 'NO_ANSWER', detail: 'Ocupado ou recusou', callId };
  }
  return { status: 'ERROR', detail: 'ligação longa demais: o disparador parou de acompanhar', callId };
}

type CardLink = { cardId: string; cardKey: string | null; cardTitle: string | null; linkId: string | null };

/**
 * Cliente atendeu: cria (ou acha) o contato, o card na etapa da campanha e o vínculo de CRM
 * PENDENTE. A extensão mostra o card e grava a observação nesse vínculo durante a ligação;
 * o processo de vínculos (routes-crm) anota no card dados, áudio e transcrição quando a
 * ligação entra no CDR.
 */
async function createCardLink(c: Campaign, t: Target, dialStart: Date, log: FastifyBaseLogger): Promise<CardLink> {
  const token = await helenaToken(c.companyId);
  const title = `${t.name || t.phone} · ${c.name}`.slice(0, 200);
  const card = await resolveCard(c.companyId, token, t.phone, {
    newCard: { stepId: c.crmStepId!, title, contactName: t.name || t.phone },
  });
  let linkId: string | null = null;
  const sb = (c.startedBy ?? {}) as { actor?: Record<string, unknown>; baseUrl?: string };
  if (sb.actor && sb.baseUrl) {
    const opts = (c.crmOpts ?? {}) as { details?: boolean; transcript?: boolean; audio?: boolean; link?: boolean };
    try {
      const link = await prisma.crmLink.create({
        data: {
          companyId: c.companyId, userId: c.ownerUserId, actor: sb.actor as any, extension: c.extension,
          phone: t.phone, direction: 'outbound', seenAt: dialStart, endedAt: null,
          cardId: card.cardId, cardKey: card.cardKey, cardTitle: card.cardTitle ?? title, createdCard: true,
          note: `Campanha "${c.name}" (disparador de ligações).`,
          opts: { details: opts.details !== false, transcript: !!opts.transcript, audio: !!opts.audio, link: opts.link !== false },
          baseUrl: sb.baseUrl,
        },
      });
      linkId = link.id;
    } catch (e) {
      log.warn({ campaignId: c.id, err: String((e as Error)?.message ?? e) }, 'disparador: falha ao criar vínculo de CRM');
    }
  }
  return { cardId: card.cardId, cardKey: card.cardKey, cardTitle: card.cardTitle ?? title, linkId };
}

/** Ligação encerrada: marca o fim no vínculo (acerta a busca no CDR). */
async function endLink(linkId: string | null) {
  if (!linkId) return;
  await prisma.crmLink.updateMany({ where: { id: linkId, status: 'PENDING' }, data: { endedAt: new Date() } }).catch(() => undefined);
}

const errText = (e: unknown) =>
  e instanceof CrmHttpError ? e.msg : e instanceof DialerError ? e.message
    : e instanceof PbxApiError ? `${e.errmsg} (código ${e.errcode ?? 'sem resposta'})` : String((e as Error)?.message ?? e);

async function run(id: string, r: Runner, log: FastifyBaseLogger): Promise<void> {
  let errorsInRow = 0;
  try {
    setPhase(id, 'connecting', 'Conectando ao PBX…');
    const first = await prisma.dialCampaign.findUnique({ where: { id } });
    if (!first) return;
    const ctx = await companyCtx(first.companyId);
    const queue = await ensureDialerQueue(ctx, first.extension);
    logLine(id, `Discagem iniciada no ramal ${first.extension} (fila ${queue.number}).`, 'ok');

    while (!r.pause) {
      const c = await prisma.dialCampaign.findUnique({ where: { id } });
      if (!c || c.status !== 'RUNNING') break;
      if (!(await nextTarget(id))) {
        await setStatus(id, { status: 'DONE', finishedAt: new Date() });
        setPhase(id, 'done', 'Todos os números da lista já foram discados.');
        logLine(id, 'Lista concluída.', 'ok');
        return;
      }
      if (!(await waitReady(r, c, ctx.creds, queue.pbxQueueId))) break;
      const t = await nextTarget(id);
      if (!t) continue;

      await prisma.dialTarget.update({ where: { id: t.id }, data: { status: 'DIALING', attempts: { increment: 1 }, lastAt: new Date(), detail: null } });
      const dialStart = new Date();
      live(id).current = { targetId: t.id, phone: t.phone, name: t.name, startedAt: +dialStart };
      const pending: { card?: Promise<CardLink | { error: string }> } = {};
      const res = await dialOne(r, c, ctx.creds, queue, t, () => {
        if (!c.crmStepId) return;
        pending.card = createCardLink(c, t, dialStart, log)
          .then((v) => {
            const cur = live(id).current;
            if (cur?.targetId === t.id) Object.assign(cur, { cardKey: v.cardKey, cardTitle: v.cardTitle, linkId: v.linkId });
            return v;
          })
          .catch((e) => ({ error: errText(e) }));
      });
      live(id).current = null;
      const who = t.name || t.phone;

      if (res.status === 'PENDING') {
        await prisma.dialTarget.update({ where: { id: t.id }, data: { status: 'PENDING', attempts: { decrement: 1 } } });
        logLine(id, `${who}: chamada cancelada pela pausa (continua na fila).`, 'warn');
        break;
      }
      if (res.status === 'ANSWERED') {
        const cr = pending.card ? await pending.card : null;
        const ok = cr && 'cardId' in cr ? cr : null;
        await prisma.dialTarget.update({
          where: { id: t.id },
          data: {
            status: 'ANSWERED', answeredAt: res.answeredAt, talkSeconds: res.talk, pbxCallId: res.callId,
            cardId: ok?.cardId ?? null, cardKey: ok?.cardKey ?? null, cardError: cr && 'error' in cr ? cr.error.slice(0, 300) : null,
          },
        });
        if (ok) await endLink(ok.linkId);
        const tempo = res.talk >= 60 ? `${Math.floor(res.talk / 60)}min ${res.talk % 60}s` : `${res.talk}s`;
        logLine(id, `${who}: atendeu — conversa de ${tempo}${ok ? ` · card ${ok.cardKey ?? 'criado'}` : ''}.`, 'ok');
        if (cr && 'error' in cr) logLine(id, `${who}: card não criado — ${cr.error}`, 'error');
        errorsInRow = 0;
      } else {
        await prisma.dialTarget.update({ where: { id: t.id }, data: { status: res.status, detail: res.detail.slice(0, 300), pbxCallId: res.callId } });
        logLine(id, `${who}: ${res.detail}.`, res.status === 'ERROR' ? 'error' : 'warn');
        errorsInRow = res.status === 'ERROR' ? errorsInRow + 1 : 0;
        if (errorsInRow >= MAX_ERRORS_IN_ROW) {
          throw new DialerError(502, `o PBX recusou ${MAX_ERRORS_IN_ROW} discagens seguidas. Confira a permissão de saída do ramal, a rota e o prefixo. Último erro: ${res.detail}`);
        }
      }

      const wait = Math.max(0, c.intervalSec) * 1000;
      const until = Date.now() + wait;
      while (wait && Date.now() < until && !r.pause && (await nextTarget(id))) {
        setPhase(id, 'interval', `Próxima ligação em ${Math.ceil((until - Date.now()) / 1000)} s…`);
        await sleep(500);
      }
    }
  } catch (e) {
    const msg = errText(e);
    log.warn({ campaignId: id, err: msg }, 'disparador: campanha parou com erro');
    await setStatus(id, { status: 'ERROR', lastError: msg.slice(0, 500) });
    setPhase(id, 'error', msg);
    logLine(id, msg, 'error');
  } finally {
    live(id).current = null;
    runners.delete(id);
    const c = await prisma.dialCampaign.findUnique({ where: { id }, select: { status: true } }).catch(() => null);
    if (c?.status === 'RUNNING') {
      await setStatus(id, { status: 'READY' });
      setPhase(id, 'paused', 'Discagem pausada. Clique em Continuar quando quiser seguir.');
      logLine(id, 'Discagem pausada.');
    }
  }
}

// ---------------------------------------------------------------------------
// Comandos
// ---------------------------------------------------------------------------

let LOG: FastifyBaseLogger | null = null;

export function startRunner(id: string): void {
  if (runners.has(id) || !LOG) return;
  const r: Runner = { pause: false, done: Promise.resolve() };
  runners.set(id, r);
  lives.set(id, { phase: 'connecting', message: 'Conectando ao PBX…', since: Date.now(), current: null, log: live(id).log });
  r.done = run(id, r, LOG);
}

export function requestPause(id: string): boolean {
  const r = runners.get(id);
  if (!r) return false;
  r.pause = true;
  live(id).message = 'Pausando… (uma conversa em andamento não é interrompida)';
  return true;
}

/** Ao subir: retoma campanhas RUNNING; quem estava sendo discado vira INTERRUPTED. */
export async function startDialer(log: FastifyBaseLogger): Promise<void> {
  LOG = log;
  // Nenhum laço roda ainda: qualquer número "Discando" ficou de uma execução anterior.
  await prisma.dialTarget.updateMany({
    where: { status: 'DIALING' },
    data: { status: 'INTERRUPTED', detail: 'o servidor reiniciou durante a ligação' },
  });
  const running = await prisma.dialCampaign.findMany({ where: { status: 'RUNNING' }, select: { id: true } });
  if (!running.length) return;
  for (const c of running) startRunner(c.id);
  log.info({ campaigns: running.length }, 'disparador: campanhas retomadas');
}

