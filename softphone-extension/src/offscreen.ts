// Offscreen document: aqui roda o ys-webrtc-sdk-core (registro do ramal,
// áudio e eventos de chamada). O service worker fala com este arquivo por mensagens.
//
// OBS: a assinatura exata do pacote 1.1.0 (nome do export `init`, formato dos
// eventos) está descrita em docs/notas-tecnicas e deve ser confirmada contra o
// demo oficial. O fluxo abaixo segue essas notas.
import { init } from 'ys-webrtc-sdk-core';
import type { AnyMessage, CallAction, CallState, HistoryItem, RegSnapshot, RegStatus, SdkConfig } from './shared/messages';
import { DEFAULT_AUDIO, RINGTONES, type AudioSettings } from './shared/audio';

// Operador devolvido pelo SDK: { phone, pbx, destroy }
let operator: any = null;
let currentSession: any = null;
// Estado da transferência assistida (consulta): cliente em espera + perna de consulta.
let transferState:
  | { customer: any; customerCallId: string; target: string; consultSession: any; consultCallId: string | null }
  | null = null;

// --- Ajustes de áudio (Ajustes → Áudio no popup) ---
// O offscreen não acessa chrome.storage: pede ao background ao iniciar e recebe
// AUDIO_SETTINGS a cada mudança.
let audio: AudioSettings = { ...DEFAULT_AUDIO };

/** Confere se o dispositivo ainda existe (fone desconectado → volta ao padrão). */
async function deviceExists(id: string, kind: MediaDeviceKind): Promise<boolean> {
  if (!id) return false;
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    return list.some((d) => d.kind === kind && d.deviceId === id);
  } catch { return false; }
}

/** Direciona um <audio> ou AudioContext para a saída escolhida (ou a padrão). */
async function routeTo(target: any, id: string): Promise<void> {
  if (typeof target?.setSinkId !== 'function') return;
  const sink = (await deviceExists(id, 'audiooutput')) ? id : '';
  try { await target.setSinkId(sink); } catch (e) { console.warn('[Comunic.SIP] setSinkId falhou', e); }
}

/** Microfone para o SDK: o escolhido, se ainda estiver conectado. */
async function applyMic(): Promise<void> {
  const phone = operator?.phone;
  if (!phone) return;
  phone.deviceIds = (await deviceExists(audio.micId, 'audioinput')) ? { microphoneId: audio.micId } : {};
}

async function applyAudio(a: AudioSettings): Promise<void> {
  audio = { ...DEFAULT_AUDIO, ...a };
  await applyMic();
  const el = document.getElementById('remote-audio');
  if (el) await routeTo(el, audio.speakerId); // troca na hora, mesmo em chamada
  if (ringCtx) await routeTo(ringCtx, audio.ringId);
  if (ringGainNode) ringGainNode.gain.value = audio.ringEnabled ? toneGain(audio.ringVolume) : 0; // volume muda na hora
}

chrome.runtime.sendMessage({ target: 'background', type: 'GET_AUDIO' })
  .then((a) => { if (a) applyAudio(a as AudioSettings); })
  .catch(() => { /* background acordando; segue com o padrão */ });

// --- Toque de chamada recebida (WebAudio + arquivo de toque em loop) ---
// O toque é um arquivo curto (um ciclo: toca + pausa) repetido em loop até atender,
// recusar ou a chamada cair. Toca no dispositivo de toque escolhido (setSinkId).
let ringCtx: AudioContext | null = null;
let ringSrc: AudioBufferSourceNode | null = null;
let ringGainNode: GainNode | null = null;
let ringing = false;
const toneCache = new Map<string, AudioBuffer>();

async function loadTone(ctx: AudioContext, id: string): Promise<AudioBuffer> {
  const key = RINGTONES.some((t) => t.id === id) ? id : DEFAULT_AUDIO.ringTone;
  const hit = toneCache.get(key);
  if (hit) return hit;
  const res = await fetch(chrome.runtime.getURL(`ringtones/${key}.mp3`));
  const buf = await ctx.decodeAudioData(await res.arrayBuffer());
  toneCache.set(key, buf);
  return buf;
}

/** Volume 0–100 → ganho (curva quadrática, mais natural ao ouvido). */
function toneGain(volume: number): number {
  const v = Math.max(0, Math.min(100, volume)) / 100;
  return v * v;
}

// Cada ciclo (toque + pausa) é um BufferSource novo, encadeado pelo onended (evento do
// relógio de áudio, que não sofre o atraso de timers em segundo plano). A cada ciclo o
// toque confere se o áudio está rodando e religa se o Chrome/Windows o suspendeu.
// Para só quando atende, recusa, a chamada cai ou é encerrada (stopRing).
let ringCycle = 0;

function onRingCtxState(): void {
  const ctx = ringCtx;
  if (!ctx) return;
  console.log('[Comunic.SIP] toque: áudio', ctx.state, ringing ? '(tocando)' : '');
  if (ringing && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => { /* */ });
}

async function playRingCycle(): Promise<void> {
  const ctx = ringCtx;
  if (!ringing || !ctx) return;
  if (ctx.state !== 'running') await ctx.resume().catch(() => { /* */ });
  const buf = await loadTone(ctx, audio.ringTone);
  if (!ringing) return; // atendeu/recusou enquanto carregava
  ringCycle++;
  if (ringCycle === 1 || ringCycle % 5 === 0) console.log('[Comunic.SIP] toque: ciclo', ringCycle, '· áudio', ctx.state);
  if (!ringGainNode) {
    ringGainNode = ctx.createGain();
    ringGainNode.connect(ctx.destination);
  }
  ringGainNode.gain.value = toneGain(audio.ringVolume);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ringGainNode);
  src.onended = () => {
    if (ringSrc === src) ringSrc = null;
    src.disconnect();
    if (ringing) void playRingCycle();
  };
  ringSrc = src;
  src.start();
}

async function startRing(): Promise<void> {
  if (ringing || !audio.ringEnabled) return; // já tocando, ou toque desligado
  ringing = true;
  ringCycle = 0;
  try {
    if (!ringCtx || ringCtx.state === 'closed') {
      ringCtx = new AudioContext({ latencyHint: 'playback' });
      ringCtx.addEventListener('statechange', onRingCtxState);
    }
    await routeTo(ringCtx, audio.ringId);
    await playRingCycle();
  } catch (e) {
    console.warn('[Comunic.SIP] toque falhou', e);
  }
}

function stopRing(): void {
  if (ringing) console.log('[Comunic.SIP] toque: parou após', ringCycle, 'ciclo(s)');
  ringing = false;
  if (ringSrc) {
    const src = ringSrc;
    ringSrc = null;
    src.onended = null;
    try { src.stop(); } catch { /* já parado */ }
    src.disconnect();
  }
  ringGainNode?.disconnect();
  ringGainNode = null;
}

/** Duas notas curtas — só para o teste do alto-falante em Ajustes. */
function chime(ctx: AudioContext, peak: number): void {
  const t0 = ctx.currentTime;
  [{ f: 880, t: 0 }, { f: 660, t: 0.18 }].forEach(({ f, t }) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = f;
    gain.gain.setValueAtTime(0, t0 + t);
    gain.gain.linearRampToValueAtTime(Math.max(peak, 0.0002), t0 + t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + t + 0.35);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0 + t);
    osc.stop(t0 + t + 0.4);
  });
}

/** Teste disparado em Ajustes: um ciclo do toque escolhido, ou um bipe no alto-falante. */
async function testSound(kind: 'ring' | 'speaker', a: AudioSettings): Promise<void> {
  await applyAudio(a);
  const ctx = new AudioContext();
  await routeTo(ctx, kind === 'ring' ? audio.ringId : audio.speakerId);
  if (ctx.state === 'suspended') await ctx.resume().catch(() => { /* */ });
  if (kind === 'speaker') {
    chime(ctx, 0.12);
    setTimeout(() => chime(ctx, 0.12), 900);
    setTimeout(() => ctx.close().catch(() => { /* */ }), 2200);
    return;
  }
  try {
    const buf = await loadTone(ctx, audio.ringTone);
    const g = ctx.createGain();
    g.gain.value = toneGain(audio.ringVolume);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(g).connect(ctx.destination);
    src.start();
    const playMs = Math.min(buf.duration, 4.5) * 1000;
    setTimeout(() => { try { src.stop(); } catch { /* */ } ctx.close().catch(() => { /* */ }); }, playMs);
  } catch (e) {
    console.warn('[Comunic.SIP] teste do toque falhou', e);
    ctx.close().catch(() => { /* */ });
  }
}

let regStatus: RegStatus = 'idle';
let regDetail: string | undefined;
function sendStatus(status: RegStatus, detail?: string): void {
  regStatus = status;
  regDetail = detail;
  chrome.runtime
    .sendMessage({ target: 'background', type: 'STATUS', status, detail })
    .catch(() => { /* sem receptor */ });
}

function sendCallEvent(event: string, call?: Record<string, unknown>): void {
  chrome.runtime
    .sendMessage({ target: 'background', type: 'CALL_EVENT', event, call })
    .catch(() => { /* sem receptor */ });
}

/** Converte session.status (CallStatus do SDK) no nosso CallState. */
function snapshotState(session: any, active: boolean): CallState {
  const s = session?.status ?? {};
  return {
    active,
    callId: s.callId,
    number: s.number,
    name: s.name,
    direction: s.communicationType,
    callStatus: s.callStatus,
    isRing: s.isRing,
    isMute: s.isMute,
    isHold: s.isHold,
    callStartTime: s.callStartTime,
    transferring: !!transferState,
    transferTarget: transferState?.target,
  };
}

// ---------- Renovação da assinatura ----------
// A assinatura do SDK expira (backend: SIGN_TTL_SECONDS). O background manda a
// nova antes do vencimento; reiniciar o SDK derruba a chamada, então só
// aplicamos quando não há chamada nem consulta em andamento.
let pendingRenew: SdkConfig | null = null;

function isBusy(): boolean {
  return Boolean(currentSession || transferState);
}

function renew(config: SdkConfig): void {
  if (isBusy()) {
    console.log('[Comunic.SIP] assinatura renovada; aplico ao fim da chamada');
    pendingRenew = config;
    return;
  }
  pendingRenew = null;
  initSdk(config);
}

function applyPendingRenew(): void {
  if (!pendingRenew || isBusy()) return;
  const cfg = pendingRenew;
  pendingRenew = null;
  console.log('[Comunic.SIP] aplicando assinatura renovada');
  initSdk(cfg);
}

function sendCallState(session: any, active: boolean): void {
  chrome.runtime
    .sendMessage({ target: 'background', type: 'CALL_STATE', state: snapshotState(session, active) })
    .catch(() => { /* sem receptor */ });
}

function sendNoCall(): void {
  // Chamada acabou: se havia assinatura renovada esperando, aplica agora.
  setTimeout(applyPendingRenew, 1500);
  chrome.runtime
    .sendMessage({ target: 'background', type: 'CALL_STATE', state: { active: false } })
    .catch(() => { /* sem receptor */ });
}

function attachRemoteAudio(stream: MediaStream): void {
  let el = document.getElementById('remote-audio') as HTMLAudioElement | null;
  if (!el) {
    el = document.createElement('audio');
    el.id = 'remote-audio';
    el.autoplay = true;
    document.body.appendChild(el);
  }
  el.srcObject = stream;
  el.muted = false;
  el.volume = 1;
  routeTo(el, audio.speakerId); // alto-falante escolhido em Ajustes
  // Força a reprodução: em documento offscreen o autoplay às vezes não dispara sozinho.
  el.play().then(
    () => console.log('[Comunic.SIP] áudio remoto tocando', stream.getAudioTracks()),
    (e) => console.error('[Comunic.SIP] falha ao tocar áudio remoto:', e),
  );
}

// Observa o estado da sessão (calling → ringing → connecting → talking) e
// repassa pro popup. É daqui que sai o "tocou / ocupado / falhou".
function wireSession(session: any): void {
  if (!session?.on) return;

  // O áudio remoto vem do getter session.remoteStream. Ele fica disponível
  // quando a faixa remota é adicionada — por isso tocamos em vários gatilhos.
  const playRemote = () => {
    const rs = session.remoteStream as MediaStream | undefined;
    if (rs?.getAudioTracks) {
      console.log('[Comunic.SIP] anexando remoteStream', rs.getAudioTracks());
      attachRemoteAudio(rs);
    }
  };

  session.on('statusChange', (now: any, prev: any) => {
    const callStatus = now?.callStatus ?? String(now);
    console.log('[Comunic.SIP] statusChange', callStatus, '(antes:', prev?.callStatus ?? prev, ')');
    sendCallState(session, true);
    if (callStatus === 'talking') { playRemote(); stopRing(); }
  });
  // staticStatusChange também muda mudo/espera/nome — reflete no popup.
  session.on('staticStatusChange', () => sendCallState(session, true));

  // Eventos da Session (não do phone!) que entregam o áudio remoto.
  session.on('streamAdded', () => { console.log('[Comunic.SIP] session streamAdded'); playRemote(); });
  session.on('updateRemoteStream', () => { console.log('[Comunic.SIP] session updateRemoteStream'); playRemote(); });
  session.on('accepted', () => { console.log('[Comunic.SIP] session accepted'); playRemote(); });
  session.on('confirmed', () => { console.log('[Comunic.SIP] session confirmed'); playRemote(); });
}

async function initSdk(config: SdkConfig): Promise<void> {
  if (!config.pbxURL.startsWith('https://')) {
    sendStatus('failed', 'A URL do PBX precisa ser HTTPS.');
    return;
  }

  // Encerra uma sessão anterior, se houver.
  if (operator) {
    try { operator.destroy?.(); } catch { /* ignore */ }
    operator = null;
    currentSession = null;
  }

  sendStatus('connecting');

  try {
    operator = await init({
      username: config.extension,
      secret: config.signature,
      pbxURL: config.pbxURL,
      ...((await deviceExists(audio.micId, 'audioinput')) ? { deviceIds: { microphoneId: audio.micId } } : {}),
    });

    console.log('[Comunic.SIP] init resolvido. operator keys:', Object.keys(operator ?? {}));

    // Exposto só pra depuração no console do offscreen: __comunic.phone, .pbx
    (globalThis as any).__comunic = operator;

    const { phone } = operator;
    console.log('[Comunic.SIP] phone props:', phone && Object.keys(phone));
    console.log('[Comunic.SIP] phone.isRegistered (inicial):', phone?.isRegistered);

    phone.on('isRegisteredChange', (registered: boolean) => {
      console.log('[Comunic.SIP] isRegisteredChange =>', registered);
      sendStatus(registered ? 'registered' : 'connecting');
    });
    phone.on('registrationFailed', (cause: unknown) => {
      console.log('[Comunic.SIP] registrationFailed =>', cause);
      sendStatus('failed', 'Registro SIP falhou: ' + String(cause));
    });
    phone.on('incoming', ({ callId, session }: any) => {
      console.log('[Comunic.SIP] evento incoming', callId);
      currentSession = session;
      wireSession(session);
      startRing();
      sendCallState(session, true);
    });
    phone.on('newRTCSession', ({ callId, session }: any) => {
      console.log('[Comunic.SIP] evento newRTCSession', callId, 'status:', session?.status);
      currentSession = session;
      wireSession(session);
    });
    phone.on('startSession', ({ callId, session }: any) => {
      console.log('[Comunic.SIP] evento startSession', callId, 'status:', session?.status);
      currentSession = session;
      wireSession(session);
      // Se estamos consultando, esta perna com isTransfer é a consulta.
      if (transferState && session?.status?.isTransfer) {
        transferState.consultSession = session;
        transferState.consultCallId = session?.status?.callId ?? callId ?? null;
        console.log('[Comunic.SIP] perna de consulta:', transferState.consultCallId);
      }
      sendCallState(session, true);
    });
    phone.on('deleteSession', ({ callId, cause }: any) => {
      console.log('[Comunic.SIP] evento deleteSession', callId, 'causa:', cause);
      stopRing();
      currentSession = null;
      if (transferState) {
        const ts = transferState;
        if (callId && ts.consultCallId && callId === ts.consultCallId) {
          // A consulta terminou (destino desligou ou cancelamos): volta ao cliente.
          transferState = null;
          ts.customer?.unhold?.();
          currentSession = ts.customer;
          if (ts.customer) { sendCallState(ts.customer, true); return; }
        } else if (callId && callId === ts.customerCallId) {
          // O cliente saiu durante a consulta.
          transferState = null;
        }
      }
      if (!currentSession && !transferState) sendNoCall();
    });
    // Obs: 'streamAdded' é evento da Session, tratado em wireSession() — não do phone.

    // ESSENCIAL: o SDK não registra sozinho no init. Só depois de assinar os
    // eventos é que se inicia o registro do SIP UA com phone.start().
    console.log('[Comunic.SIP] chamando phone.start() para registrar o SIP UA…');
    await phone.start();

    // NÃO reportamos "registered" otimista: o status só vira "Disponível"
    // quando o registro SIP real acontecer (isRegisteredChange => true).
    if (phone?.isRegistered) {
      sendStatus('registered');
    } else {
      sendStatus('connecting', 'Aguardando registro SIP…');
    }
  } catch (err: any) {
    sendStatus('failed', err?.message ?? String(err));
  }
}

function resolvePhone(): any {
  // Dependendo do build do SDK, init devolve { phone, pbx } ou o próprio phone.
  return operator?.phone ?? operator;
}

async function ensureMic(): Promise<boolean> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // Só confirmamos a permissão; o SDK abre o seu próprio stream na chamada.
    stream.getTracks().forEach((t) => t.stop());
    await applyMic(); // microfone escolhido (ou o padrão, se foi desconectado)
    return true;
  } catch {
    // No offscreen não dá pra exibir o prompt: pedimos ao background abrir a janela.
    chrome.runtime.sendMessage({ target: 'background', type: 'REQUEST_MIC' }).catch(() => { /* */ });
    sendCallEvent('error', { state: 'Permita o microfone na janela que abriu e ligue de novo.' });
    return false;
  }
}

async function doCall(number: string): Promise<void> {
  if (!operator) {
    sendStatus('failed', 'SDK não iniciado. Conecte o ramal primeiro.');
    return;
  }
  const phone = resolvePhone();
  const keys = Object.keys(operator ?? {});
  console.log('[Comunic.SIP] doCall', number, '| operator keys:', keys, '| phone.call?', typeof phone?.call);

  if (typeof phone?.call !== 'function') {
    sendCallEvent('error', { state: `phone.call ausente — operator keys: ${keys.join(', ')}` });
    return;
  }
  if (!(await ensureMic())) return;

  try {
    const maybeSession = await phone.call(number);
    console.log('[Comunic.SIP] phone.call retornou:', maybeSession);
    if (maybeSession?.on) {
      currentSession = maybeSession;
      wireSession(maybeSession);
    }
    sendCallEvent('dialing', { number, direction: 'outbound' });
  } catch (e: any) {
    console.error('[Comunic.SIP] erro no phone.call', e);
    sendCallEvent('error', { state: String(e?.message ?? e) });
  }
}

async function doAction(action: CallAction, digit?: string, arg?: string): Promise<void> {
  const s = currentSession;
  if (!s) {
    console.warn('[Comunic.SIP] ação sem sessão ativa:', action);
    return;
  }
  console.log('[Comunic.SIP] ação na chamada:', action, digit ?? arg ?? '');
  switch (action) {
    case 'answer':
      stopRing();
      if (!(await ensureMic())) return;
      await s.answer?.();
      break;
    case 'reject': stopRing(); s.reject?.(); break;
    case 'hangup': s.hangup?.(); break;
    case 'mute': s.mute?.(); sendCallState(s, true); break;
    case 'unmute': s.unmute?.(); sendCallState(s, true); break;
    case 'hold': s.hold?.(); sendCallState(s, true); break;
    case 'unhold': s.unhold?.(); sendCallState(s, true); break;
    case 'dtmf': if (digit) s.dtmf?.(digit); break;
    case 'blindTransfer': if (arg) s.blindTransfer?.(arg); break;
  }
}

// --- Transferência assistida (consulta) ---
async function startConsult(target: string): Promise<void> {
  const customer = currentSession;
  const customerCallId = customer?.status?.callId;
  if (!customer || !customerCallId || !target) {
    console.warn('[Comunic.SIP] consulta sem chamada ativa');
    return;
  }
  transferState = { customer, customerCallId, target, consultSession: null, consultCallId: null };
  try {
    // phone.call(destino, {}, callIdDoCliente) cria a perna de consulta e segura o cliente.
    await operator.phone.call(target, {}, customerCallId);
  } catch (e) {
    console.error('[Comunic.SIP] consulta falhou', e);
    transferState = null;
    customer.unhold?.();
    currentSession = customer;
    sendCallState(customer, true);
  }
}

function completeTransfer(): void {
  const ts = transferState;
  if (!ts?.consultCallId) {
    console.warn('[Comunic.SIP] não há consulta para concluir');
    return;
  }
  transferState = null; // evita o deleteSession tentar retomar o cliente
  operator.phone.attendedTransfer(ts.consultCallId, ts.target);
}

function cancelConsult(): void {
  // Desliga a consulta; o deleteSession retoma o cliente da espera.
  const ts = transferState;
  (ts?.consultSession ?? currentSession)?.hangup?.();
}

async function getHistory(): Promise<HistoryItem[]> {
  const pbx = operator?.pbx;
  if (!pbx?.cdrQuery) return [];
  try {
    const res = await pbx.cdrQuery({ page: 1, size: 50, status: 0, sortBy: 'time', orderBy: 'desc' });
    const list: any[] = res?.personal_cdr_list ?? res?.data?.personal_cdr_list ?? [];
    return list.map((it: any) => ({
      number: it.number ?? it.extension?.ext_num ?? '',
      name: it.extension?.caller_id_name || it.name || undefined,
      timestamp: Number(it.timestamp ?? it.time ?? 0),
      direction: it.status === 2 ? 'missed' : it.status === 1 ? 'inbound' : 'outbound',
      disposition: it.disposition,
      talkDuration: Number(it.talk_duration ?? 0),
    }));
  } catch (e) {
    console.error('[Comunic.SIP] cdrQuery falhou', e);
    return [];
  }
}

chrome.runtime.onMessage.addListener((raw: AnyMessage, _sender, sendResponse) => {
  if (raw.target !== 'offscreen') return;
  if (raw.type === 'GET_REG') {
    // O background perde a memória quando o Chrome o suspende: daqui vem o estado real.
    const snap: RegSnapshot = {
      status: regStatus, detail: regDetail, busy: isBusy(),
      callState: currentSession ? snapshotState(currentSession, true) : { active: false },
    };
    sendResponse(snap);
    return undefined;
  }
  if (raw.type === 'GET_HISTORY') {
    getHistory().then(sendResponse);
    return true; // resposta assíncrona
  }
  switch (raw.type) {
    case 'INIT': pendingRenew = null; initSdk(raw.config); break;
    case 'AUDIO_SETTINGS': applyAudio(raw.audio); break;
    case 'TEST_SOUND': testSound(raw.kind, raw.audio); break;
    case 'RENEW': renew(raw.config); break;
    case 'CALL': doCall(raw.number); break;
    case 'CALL_ACTION':
      if (raw.action === 'consult') startConsult(raw.arg ?? '');
      else if (raw.action === 'completeTransfer') completeTransfer();
      else if (raw.action === 'cancelTransfer') cancelConsult();
      else doAction(raw.action, raw.digit, raw.arg);
      break;
  }
  return undefined;
});
