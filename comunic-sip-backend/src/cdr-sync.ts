// Coleta de CDR (histórico de chamadas) pela OpenAPI do Yeastar.
// A cada CDR_SYNC_INTERVAL_S, para cada PBX com Client ID/Secret da API:
//   lê v1.0/cdr/list do mais novo para o mais antigo até passar do MARCADOR
//   (horário da chamada mais nova já lida, menos uma margem) — ou até CDR_BACKFILL_DAYS
//   na primeira vez. Não dá para parar em "achei uma conhecida": num PBX movimentado a
//   lista anda enquanto paginamos e as páginas se sobrepõem.
// Cada chamada é associada à EMPRESA (faixa de ramais do PBX, ou DID em did_route) e ao
// ATENDENTE vinculado ao ramal naquele momento. Idempotente por (pbx_id, uid).
// MINIMIZAÇÃO (LGPD): o PBX pode ser compartilhado por vários clientes; chamadas sem
// empresa cadastrada NÃO são gravadas (CDR_STORE_UNASSIGNED=true muda isso).
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from './db.js';
import { decryptSecret } from './crypto.js';
import { getToken, openapiGet, type PbxCreds } from './yeastar.js';

const INTERVAL_S = Math.max(30, Number(process.env.CDR_SYNC_INTERVAL_S ?? 120) || 120);
const BACKFILL_DAYS = Math.max(1, Number(process.env.CDR_BACKFILL_DAYS ?? 30) || 30);
// Fuso do relógio do PBX, usado só quando o CDR não traz timestamp (ex.: -03:00)
const PBX_TZ = process.env.PBX_TIMEZONE_OFFSET ?? '-03:00';
// Ordem da data no texto do CDR quando ambígua (12/11): DMY (padrão, Brasil) ou MDY
const DATE_ORDER = (process.env.PBX_DATE_ORDER ?? 'DMY').toUpperCase() === 'MDY' ? 'MDY' : 'DMY';
const PAGE_SIZE = 100;
const MAX_PAGES_BACKFILL = 2000; // 200 mil chamadas no histórico inicial
const MAX_PAGES_INCREMENTAL = 100;
const OVERLAP_MS = 15 * 60_000;  // relê 15 min antes do marcador (chamadas longas entram no CDR ao terminar)
const STORE_UNASSIGNED = (process.env.CDR_STORE_UNASSIGNED ?? 'false').toLowerCase() === 'true';

const running = new Set<string>();

/** Converte o horário do CDR em Date. Prefere timestamp (epoch s); senão interpreta o texto no fuso do PBX. */
export function parseCdrTime(item: any): Date | null {
  const ts = Number(item?.timestamp);
  if (Number.isFinite(ts) && ts > 1e9) return new Date(ts * 1000);
  const t = String(item?.time ?? '').trim();
  const m = t.match(/^(\d{1,4})[/-](\d{1,2})[/-](\d{1,4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) { const d = new Date(t); return isNaN(+d) ? null : d; }
  let [, a, b, c, hh, mi, ss] = m;
  let y: string, mo: string, d: string;
  if (a.length === 4) { y = a; mo = b; d = c; }              // YYYY/MM/DD
  else if (Number(a) > 12) { d = a; mo = b; y = c; }          // DD/MM/YYYY (sem ambiguidade)
  else if (Number(b) > 12) { mo = a; d = b; y = c; }          // MM/DD/YYYY (sem ambiguidade)
  else if (DATE_ORDER === 'MDY') { mo = a; d = b; y = c; }
  else { d = a; mo = b; y = c; }                              // DD/MM/YYYY (como o PBX da Comunic exibe)
  const iso = `${y.padStart(4, '20')}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, '0')}:${mi}:${ss ?? '00'}${PBX_TZ}`;
  const dt = new Date(iso);
  return isNaN(+dt) ? null : dt;
}

interface CompanyMap {
  ranges: { companyId: string; from: string; to: string }[];
  links: Map<string, string>; // `${companyId}|${ext}` -> helenaUserId
  dids: Map<string, string>;  // did -> companyId
}

async function loadMap(pbxId: string): Promise<CompanyMap> {
  const companies = await prisma.company.findMany({ where: { pbxId }, include: { ranges: true, links: true } });
  const dids = await prisma.didRoute.findMany({ where: { pbxId } });
  const dialerQueues = await prisma.dialerQueue.findMany({ where: { pbxId } });
  const ranges: CompanyMap['ranges'] = [];
  const links = new Map<string, string>();
  for (const c of companies) {
    for (const r of c.ranges) ranges.push({ companyId: c.id, from: r.fromExt, to: r.toExt });
    for (const l of c.links) links.set(`${c.id}|${l.extensionNumber}`, l.helenaUserId);
    // Fila do disparador: a chamada sai "pela fila", mas é do atendente dono do ramal.
    for (const q of dialerQueues.filter((d) => d.companyId === c.id)) {
      const owner = c.links.find((l) => l.extensionNumber === q.extension);
      if (owner) links.set(`${c.id}|${q.queueNumber}`, owner.helenaUserId);
    }
  }
  return { ranges, links, dids: new Map(dids.map((d) => [d.didNumber, d.companyId])) };
}

function companyOfExt(map: CompanyMap, num?: string | null): string | null {
  const n = String(num ?? '').trim();
  if (!/^\d{2,6}$/.test(n)) return null;
  const r = map.ranges.find((x) => x.from.length === n.length && n >= x.from && n <= x.to);
  return r ? r.companyId : null;
}

/** Traduz um item do CDR para a linha de `calls`, com empresa e atendente. */
export function mapCdr(pbxId: string, item: any, map: CompanyMap) {
  const type = String(item.call_type ?? '').trim();          // Inbound | Outbound | Internal
  const from = String(item.call_from_number ?? item.call_from ?? '').trim() || null;
  const to = String(item.call_to_number ?? item.call_to ?? '').trim() || null;
  const fromCo = companyOfExt(map, from), toCo = companyOfExt(map, to);

  let owner: string | null = null, other: string | null = null;
  if (type === 'Inbound') owner = toCo ? to : null;
  else if (type === 'Outbound') owner = fromCo ? from : null;
  else { owner = fromCo ? from : toCo ? to : null; other = owner === from && toCo ? to : owner === to && fromCo ? from : null; }
  if (!owner) owner = fromCo ? from : toCo ? to : null;

  const did = String(item.did_number ?? item.did ?? '').trim() || null; // o PBX manda `did`
  const companyId = companyOfExt(map, owner) ?? companyOfExt(map, other) ?? (did ? map.dids.get(did) ?? null : null);
  const userOf = (ext: string | null) => (ext ? map.links.get(`${companyOfExt(map, ext)}|${ext}`) ?? null : null);
  const clean = (s: unknown) => { const v = String(s ?? '').trim(); return v || null; };

  return {
    pbxId,
    uid: String(item.uid ?? item.id),
    callId: clean(item.call_id),
    startedAt: parseCdrTime(item),
    direction: type || null,
    status: clean(item.disposition),                          // ANSWERED | NO ANSWER | BUSY | FAILED | VOICEMAIL
    fromNumber: from, fromName: clean(item.call_from_name),
    toNumber: to, toName: clean(item.call_to_name),
    extensionNumber: owner, helenaUserId: userOf(owner),
    otherExtension: other, otherUserId: userOf(other),
    companyId,
    callDuration: Number.isFinite(Number(item.duration)) ? Number(item.duration) : null,
    ringDuration: Number.isFinite(Number(item.ring_duration)) ? Number(item.ring_duration) : null,
    talkDuration: Number.isFinite(Number(item.talk_duration)) ? Number(item.talk_duration) : null,
    trunk: clean(item.src_trunk) ?? clean(item.dst_trunk),
    did,
    recordingFile: clean(item.record_file ?? item.recording),
    raw: item,
  };
}

const REC_ID_MARGIN = 1000; // relê as últimas N gravações: a gravação pode aparecer antes do CDR ser coletado

/**
 * Liga gravações do PBX (recording/list) às chamadas já gravadas, pelo `uid` do CDR.
 * Só chamadas das empresas cadastradas existem em `calls`, então gravações de outros
 * clientes do PBX são ignoradas. O áudio não é baixado aqui.
 */
async function syncRecordings(pbx: { id: string; recCursorId: number | null }, creds: PbxCreds): Promise<number> {
  const cursor = pbx.recCursorId ?? 0;
  const backfill = !cursor;
  const stopAt = Date.now() - BACKFILL_DAYS * 86_400_000;
  const maxPages = backfill ? MAX_PAGES_BACKFILL : Math.ceil(REC_ID_MARGIN / PAGE_SIZE) + MAX_PAGES_INCREMENTAL;
  let maxId = cursor, linked = 0;
  for (let page = 1; page <= maxPages; page++) {
    const res = await openapiGet(creds, 'v1.0/recording/list', { page, page_size: PAGE_SIZE, sort_by: 'id', order_by: 'desc' });
    const items: any[] = Array.isArray(res.data) ? res.data : [];
    if (!items.length) break;
    for (const it of items) if (Number(it.id) > maxId) maxId = Number(it.id);
    const byUid = new Map(items.filter((it) => it.uid).map((it) => [String(it.uid), it]));
    const pending = await prisma.call.findMany({
      where: { pbxId: pbx.id, uid: { in: [...byUid.keys()] }, recordingId: null },
      select: { id: true, uid: true },
    });
    for (const c of pending) {
      const it = byUid.get(String(c.uid))!;
      await prisma.call.update({
        where: { id: c.id },
        data: { recordingId: Number(it.id), recordingFile: String(it.file ?? '') || null, recordingSize: Number(it.size) || null },
      });
      linked++;
    }
    const minId = Math.min(...items.map((it) => Number(it.id)));
    if (!backfill && minId <= cursor - REC_ID_MARGIN) break;
    if (backfill && items.some((it) => { const t = parseCdrTime({ time: it.time }); return t && +t < stopAt; })) break;
    if (items.length < PAGE_SIZE) break;
  }
  if (maxId > cursor) await prisma.pbx.update({ where: { id: pbx.id }, data: { recCursorId: maxId } });
  return linked;
}

// ---------------------------------------------------------------------------
// Transcrições (IA do PBX). cdr/aidownload v2.0 devolve um ARQUIVO JSON com todos os
// trechos (legs) do período — de TODOS os clientes do PBX. Guardamos só os trechos de
// chamadas que já estão em `calls` (empresas cadastradas), casando pelo uid.
// Confirmado no PBX (01/12/2026, teste-transcricao-crm.mjs, firmware 83.25):
//   - start_time/end_time em DD/MM/YYYY HH:mm:ss (horário do PBX);
//   - item: uid, leg_id, time, call_from/to, ai_transcription[{source_number, content,
//     timestamp(ms), duration}], ai_summary (HTML).
// A transcrição fica pronta minutos depois da chamada: cada coleta relê as últimas 6 h.
// ---------------------------------------------------------------------------
const AI_INTERVAL_MS = Math.max(5, Number(process.env.AI_SYNC_INTERVAL_MIN ?? 10) || 10) * 60_000;
const AI_LOOKBACK_MS = 6 * 3600_000;
const AI_ENABLED = (process.env.AI_SYNC_ENABLED ?? 'true').toLowerCase() !== 'false';
const aiLastRun = new Map<string, number>();
const TZ_MIN = (() => { const m = PBX_TZ.match(/^([+-])(\d{2}):(\d{2})$/); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : -180; })();

/** Instante -> "DD/MM/YYYY HH:mm:ss" no horário do PBX. */
function pbxTime(d: Date): string {
  const t = new Date(+d + TZ_MIN * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
}

/** Resumo do PBX (HTML) -> texto simples. Nunca exibimos o HTML que vem do PBX. */
export function htmlToText(html: string): string {
  return String(html ?? '')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/(p|li|h\d|div)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .split('\n').map((l) => l.trim()).filter((l, i, a) => l || (i > 0 && a[i - 1]))
    .join('\n').trim();
}

async function aiWindow(pbxId: string, creds: PbxCreds, from: Date, to: Date): Promise<number> {
  const res = await openapiGet(creds, 'v2.0/cdr/aidownload', { start_time: pbxTime(from), end_time: pbxTime(to) });
  const url = String(res.download_resource_url ?? '');
  if (!url) return 0;
  const file = await fetch(`${creds.baseUrl.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}?access_token=${encodeURIComponent(await getToken(creds))}`, {
    headers: { 'User-Agent': 'Comunic.SIP-backend/0.1' },
  });
  if (!file.ok) throw new Error(`aidownload: HTTP ${file.status} ao baixar o arquivo`);
  const items = (await file.json().catch(() => [])) as any[];
  if (!Array.isArray(items)) return 0;
  const useful = items.filter((it) => it?.uid && it?.leg_id && ((Array.isArray(it.ai_transcription) && it.ai_transcription.length) || String(it.ai_summary ?? '').trim()));
  if (!useful.length) return 0;

  // Só chamadas que já temos (empresas cadastradas): o arquivo traz todos os clientes do PBX.
  const calls = await prisma.call.findMany({
    where: { pbxId, uid: { in: [...new Set(useful.map((it) => String(it.uid)))] } },
    select: { id: true, uid: true },
  });
  const byUid = new Map(calls.map((c) => [c.uid!, c.id]));
  let saved = 0;
  for (const it of useful) {
    const callId = byUid.get(String(it.uid));
    if (!callId) continue;
    const segments = (Array.isArray(it.ai_transcription) ? it.ai_transcription : [])
      .map((s: any) => ({ n: String(s.source_number ?? ''), t: String(s.content ?? '').trim(), at: Number(s.timestamp) || 0, d: Number(s.duration) || 0 }))
      .filter((s: { t: string }) => s.t)
      .sort((a: { at: number }, b: { at: number }) => a.at - b.at);
    const summary = htmlToText(String(it.ai_summary ?? '')) || null;
    const data = { callId, segments, summary, legTime: parseCdrTime({ time: it.time }) };
    await prisma.callTranscript.upsert({
      where: { pbxId_legId: { pbxId, legId: String(it.leg_id) } },
      update: data,
      create: { ...data, pbxId, legId: String(it.leg_id) },
    });
    saved++;
  }
  return saved;
}

/**
 * Coleta transcrições a cada AI_SYNC_INTERVAL_MIN (padrão 10 min). Primeira vez: histórico
 * de CDR_BACKFILL_DAYS, um dia por vez (o arquivo traz todos os clientes do PBX). Depois:
 * últimas 6 h. Falha aqui não marca erro na coleta de chamadas (só registra no log).
 */
async function syncTranscripts(pbx: { id: string; aiSyncedAt: Date | null }, creds: PbxCreds, log: FastifyBaseLogger): Promise<void> {
  if (!AI_ENABLED || Date.now() - (aiLastRun.get(pbx.id) ?? 0) < AI_INTERVAL_MS) return;
  aiLastRun.set(pbx.id, Date.now());
  const now = new Date();
  try {
    let saved = 0;
    if (!pbx.aiSyncedAt) {
      for (let d = BACKFILL_DAYS; d > 0; d--) {
        const from = new Date(+now - d * 86_400_000), to = new Date(+now - (d - 1) * 86_400_000);
        saved += await aiWindow(pbx.id, creds, from, to);
      }
    } else {
      saved = await aiWindow(pbx.id, creds, new Date(Math.min(+pbx.aiSyncedAt, +now - AI_LOOKBACK_MS) - 15 * 60_000), now);
    }
    await prisma.pbx.update({ where: { id: pbx.id }, data: { aiSyncedAt: now } });
    if (saved) log.info({ pbxId: pbx.id, saved }, 'transcrições coletadas');
  } catch (e: any) {
    log.warn({ pbxId: pbx.id, err: String(e?.message ?? e).slice(0, 300) }, 'falha na coleta de transcrições');
  }
}

export async function syncPbx(pbxId: string, log: FastifyBaseLogger): Promise<number> {
  if (running.has(pbxId)) return 0;
  running.add(pbxId);
  let inserted = 0;
  try {
    const pbx = await prisma.pbx.findUnique({ where: { id: pbxId } });
    if (!pbx?.clientIdEnc || !pbx.clientSecretEnc) return 0;
    const creds: PbxCreds = { baseUrl: pbx.baseUrl, accessId: decryptSecret(pbx.clientIdEnc), accessKey: decryptSecret(pbx.clientSecretEnc) };
    const map = await loadMap(pbxId);
    const backfill = !pbx.cdrCursorAt;
    const stopAt = backfill ? Date.now() - BACKFILL_DAYS * 86_400_000 : +pbx.cdrCursorAt! - OVERLAP_MS;
    const maxPages = backfill ? MAX_PAGES_BACKFILL : MAX_PAGES_INCREMENTAL;
    let newest = pbx.cdrCursorAt ? +pbx.cdrCursorAt : 0;

    for (let page = 1; page <= maxPages; page++) {
      const res = await openapiGet(creds, 'v1.0/cdr/list', { page, page_size: PAGE_SIZE, sort_by: 'id', order_by: 'desc' });
      const items: any[] = Array.isArray(res.data) ? res.data : [];
      if (!items.length) break;
      const rows = items.map((it) => mapCdr(pbxId, it, map)).filter((r) => r.uid && r.uid !== 'undefined');
      for (const r of rows) if (r.startedAt && +r.startedAt > newest && +r.startedAt <= Date.now() + 60_000) newest = +r.startedAt;
      const keep = rows.filter((r) => (STORE_UNASSIGNED || r.companyId) && (!r.startedAt || +r.startedAt >= stopAt));
      if (keep.length) {
        const out = await prisma.call.createMany({ data: keep, skipDuplicates: true }); // sobreposição de páginas: ignora repetidas
        inserted += out.count;
      }
      // Passou do marcador nesta página (lista em ordem decrescente) -> terminou.
      if (rows.some((r) => r.startedAt && +r.startedAt < stopAt) || items.length < PAGE_SIZE) break;
    }
    if (newest) await prisma.pbx.update({ where: { id: pbxId }, data: { cdrCursorAt: new Date(newest) } });
    const recs = await syncRecordings(pbx, creds);
    if (recs) log.info({ pbxId, recs }, 'gravações vinculadas');
    await syncTranscripts(pbx, creds, log);
    await prisma.pbx.update({ where: { id: pbxId }, data: { cdrSyncedAt: new Date(), cdrSyncError: null } });
    if (inserted) log.info({ pbxId, inserted }, 'CDR sincronizado');
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    log.warn({ pbxId, err: msg }, 'falha na coleta de CDR');
    await prisma.pbx.update({ where: { id: pbxId }, data: { cdrSyncError: msg } }).catch(() => {});
  } finally {
    running.delete(pbxId);
  }
  return inserted;
}

async function syncAll(log: FastifyBaseLogger): Promise<void> {
  const pbxs = await prisma.pbx.findMany({ where: { clientIdEnc: { not: null }, clientSecretEnc: { not: null } }, select: { id: true } });
  for (const p of pbxs) await syncPbx(p.id, log);
}

export function startCdrSync(log: FastifyBaseLogger): void {
  if ((process.env.CDR_SYNC_ENABLED ?? 'true').toLowerCase() === 'false') {
    log.info('coleta de CDR desligada (CDR_SYNC_ENABLED=false)');
    return;
  }
  log.info(`coleta de CDR a cada ${INTERVAL_S}s (histórico inicial de ${BACKFILL_DAYS} dias)`);
  setTimeout(() => syncAll(log).catch(() => {}), 10_000);
  setInterval(() => syncAll(log).catch(() => {}), INTERVAL_S * 1000).unref();
}
