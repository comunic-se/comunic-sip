// Service worker: orquestra. Cria/garante o offscreen, repassa mensagens
// entre popup e offscreen e guarda o último status de registro e da chamada.
import type { AnyMessage, CallState, Contact, ManualPresence, PresenceState, RegSnapshot, StatusSnapshot, SdkConfig } from './shared/messages';
import { DEFAULT_PRESENCE } from './shared/presence';
import { toDialable, toPbxNumber, formatBR } from './shared/phone';
import { BACKEND_URL } from './shared/config';
import { DEFAULT_AUDIO, type AudioSettings } from './shared/audio';

const NOTIF_ID = 'comunic-call';
const MISSED_ID = 'comunic-missed';
let lastStatus: StatusSnapshot = { status: 'idle' };
let lastCallState: CallState = { active: false };
// Qual ação cada botão da notificação dispara (depende do estado da chamada).
let notifButtons: ('answer' | 'reject' | 'hangup')[] = [];
// Rastreio da chamada atual para detectar "perdida".
let curInbound = false;
let curTalked = false;
let curPeer = '';

function trackCall(state: CallState): void {
  if (state.active) {
    if (state.direction === 'inbound') curInbound = true;
    if (state.callStatus === 'talking') curTalked = true;
    curPeer = state.name || state.number || 'Desconhecido';
  } else {
    // Chamada encerrou: se era recebida e nunca foi atendida → perdida.
    if (curInbound && !curTalked) {
      chrome.notifications.create(MISSED_ID, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icon-128.png'),
        title: 'Chamada perdida',
        message: curPeer,
        priority: 1,
      });
    }
    curInbound = false;
    curTalked = false;
    curPeer = '';
  }
}

// ---------- Chamada na tela ----------
// Click-to-call e chamada recebida abrem a interface da extensão já na tela da chamada:
//  1. já aberta (popup ou janela da extensão)? só foca e mostra a chamada — nunca duplica;
//  2. Chrome em primeiro plano: chrome.action.openPopup() (Chrome/Edge 127+);
//  3. senão (minimizado, sem foco, navegador antigo): janela própria da extensão.
// Na chamada recebida a notificação do Chrome com Atender/Recusar aparece sempre, junto.

const POPUP_URL = chrome.runtime.getURL('popup.html');
const CALL_WINDOW_URL = `${POPUP_URL}#/chamada`;
const DETACHED_URL = `${POPUP_URL}#/solta`;
// Tamanho externo da janela da extensão (popup 300×468 + moldura do sistema).
const WIN_W = 316;
const WIN_H = 508;
type WinBounds = { left?: number; top?: number; width?: number; height?: number };

/** Janela própria da extensão no último lugar/tamanho em que a pessoa a deixou. */
async function createUiWindow(url: string): Promise<void> {
  const { winBounds } = (await chrome.storage.local.get('winBounds')) as { winBounds?: WinBounds };
  const w = await chrome.windows.create({
    type: 'popup', url, focused: true,
    width: winBounds?.width ?? WIN_W, height: winBounds?.height ?? WIN_H,
    ...(winBounds?.left != null && winBounds?.top != null ? { left: winBounds.left, top: winBounds.top } : {}),
  }).catch((e) => { console.log('[Comunic.SIP][ui] não abriu a janela:', e); return undefined; });
  if (w?.id != null) await chrome.storage.session.set({ uiWindowId: w.id });
}

// Lembra onde a janela da extensão ficou (arrastou/redimensionou).
chrome.windows.onBoundsChanged.addListener(async (w) => {
  const { uiWindowId } = await chrome.storage.session.get('uiWindowId');
  if (w.id == null || w.id !== uiWindowId) return;
  await chrome.storage.local.set({ winBounds: { left: w.left, top: w.top, width: w.width, height: w.height } });
});

/** Botão "janela solta" do popup: foca a janela da extensão se já existe; senão abre. */
async function popOut(): Promise<void> {
  const win = (await uiContexts()).find((c) => c.contextType === ('TAB' as chrome.runtime.ContextType) && c.windowId >= 0);
  if (win) { await chrome.windows.update(win.windowId, { focused: true, state: 'normal' }).catch(() => {}); return; }
  await createUiWindow(DETACHED_URL);
}

/** Janela normal do Chrome que está em uso (null se o Chrome não está em primeiro plano). */
async function focusedChromeWindow(): Promise<chrome.windows.Window | null> {
  const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  return w && w.focused && w.state !== 'minimized' ? w : null;
}

/** Popups e janelas da extensão abertos agora (chrome.runtime.getContexts, Chrome 116+). */
async function uiContexts(): Promise<chrome.runtime.ExtensionContext[]> {
  const ctxs = await chrome.runtime
    .getContexts({ contextTypes: ['POPUP' as chrome.runtime.ContextType, 'TAB' as chrome.runtime.ContextType] })
    .catch(() => [] as chrome.runtime.ExtensionContext[]);
  return ctxs.filter((c) => c.documentUrl?.startsWith(POPUP_URL));
}

let openingUi = false;

/** Mostra a interface na tela da chamada. `windowId`: janela de onde veio o pedido (click-to-call). */
async function openCallUi(windowId?: number): Promise<void> {
  if (openingUi) return;
  openingUi = true;
  try {
    const open = await uiContexts();
    if (open.length) {
      const win = open.find((c) => c.contextType === ('TAB' as chrome.runtime.ContextType) && c.windowId >= 0);
      if (win) await chrome.windows.update(win.windowId, { focused: true, state: 'normal' }).catch(() => {});
      broadcastToPopup({ target: 'popup', type: 'SHOW_CALL' });
      return;
    }
    const front = await focusedChromeWindow();
    if (front?.id != null) {
      try {
        await chrome.action.openPopup({ windowId: windowId ?? front.id });
        return;
      } catch (e) {
        console.log('[Comunic.SIP][ui] openPopup falhou, abrindo janela:', e);
      }
    }
    await createUiWindow(CALL_WINDOW_URL);
  } finally {
    openingUi = false;
  }
}

let shownForCall: string | null = null; // chamada para a qual a interface já foi aberta

const isRinging = (s: CallState) => !!(s.active && s.direction === 'inbound' && (s.callStatus === 'ringing' || s.isRing));

async function updateCallNotification(state: CallState): Promise<void> {
  if (!state.active) {
    notifButtons = [];
    shownForCall = null;
    chrome.notifications.clear(NOTIF_ID);
    return;
  }
  const who = state.name || state.number || 'Desconhecido';
  const icon = chrome.runtime.getURL('icon-128.png');

  if (isRinging(state)) {
    const key = state.callId || state.number || who;
    if (shownForCall !== key) {
      shownForCall = key;
      void openCallUi();
    }
    notifButtons = ['answer', 'reject'];
    // Mesmo id: atualizar (ex.: nome achado nos contatos) substitui a notificação, sem duplicar.
    chrome.notifications.create(NOTIF_ID, {
      type: 'basic',
      iconUrl: icon,
      title: who,
      message: state.name && state.number ? `${state.number} · Chamada recebida` : 'Chamada recebida',
      contextMessage: 'Comunic.Chat',
      priority: 2,
      requireInteraction: true,
      // Sem o "plim" do sistema: quem toca é a extensão (som de telefone, em loop).
      silent: true,
      buttons: [{ title: 'Atender' }, { title: 'Recusar' }],
    });
    return;
  }

  // Em andamento: só avisa se nem o Chrome nem a janela da extensão estão à vista.
  const visible = (await focusedChromeWindow()) || (await uiContexts()).length > 0;
  if (visible) { notifButtons = []; chrome.notifications.clear(NOTIF_ID); return; }
  const label = state.callStatus === 'talking' ? 'Em conversa' : 'Chamando…';
  notifButtons = ['hangup'];
  chrome.notifications.create(NOTIF_ID, {
    type: 'basic',
    iconUrl: icon,
    title: who,
    message: label,
    contextMessage: 'Comunic.Chat',
    priority: 1,
    requireInteraction: true,
    silent: true,
    buttons: [{ title: 'Desligar' }],
  });
}

chrome.notifications.onButtonClicked.addListener((id, index) => {
  if (id !== NOTIF_ID) return;
  const action = notifButtons[index];
  notifButtons = [];
  chrome.notifications.clear(NOTIF_ID);
  if (action) chrome.runtime.sendMessage({ target: 'offscreen', type: 'CALL_ACTION', action }).catch(() => {});
  void openCallUi();
});
// Clique no corpo da notificação: só mostra a interface (a chamada continua tocando).
chrome.notifications.onClicked.addListener((id) => {
  if (id !== NOTIF_ID) return;
  chrome.notifications.clear(NOTIF_ID);
  void openCallUi();
});

// ---------- Nome de quem liga (contatos do Comunic Chat) ----------
// O PBX só manda o caller ID. Na chamada recebida sem nome, procura o número nos
// contatos (via backend) uma vez por chamada e aplica o nome em todo CALL_STATE dela.
const callNames = new Map<string, string | null>(); // chave da chamada -> nome (null = buscando / não achou)
const callKey = (s: CallState) => s.callId || s.number || '';
const lastDigits = (s: string | undefined, n = 8) => (s ?? '').replace(/\D/g, '').slice(-n);

function withContactName(state: CallState): CallState {
  if (!state.active) return state;
  const name = callNames.get(callKey(state));
  return name ? { ...state, name } : state;
}

async function lookupCaller(state: CallState): Promise<void> {
  const key = callKey(state);
  const num = state.number ?? '';
  if (!key || callNames.has(key) || state.direction !== 'inbound') return;
  if (state.name && state.name !== num) return; // o PBX já mandou um nome
  if (num.replace(/\D/g, '').length < 8) return; // ramal interno: o PBX já identifica
  callNames.set(key, null);
  const r = (await searchContacts(lastDigits(num)).catch(() => null)) as { items?: Contact[] } | null;
  const hit = r?.items?.find((c) => c.name && lastDigits(c.phoneNumber) === lastDigits(num));
  if (!hit) return;
  callNames.set(key, hit.name);
  // Ainda é a mesma chamada? Republica o estado já com o nome.
  if (lastCallState.active && callKey(lastCallState) === key) publishCallState(lastCallState);
}

// ---------- Início da chamada (vínculo com o CRM) ----------
// O backend acha a ligação no CDR pelo número e pelo horário: guardamos quando ela
// começou a aparecer aqui (sobrevive à suspensão do service worker via storage.session).
let callSeen: { key: string; at: number } | null = null;

function withSeenAt(state: CallState): CallState {
  if (!state.active) return state;
  const key = callKey(state);
  if (!callSeen || callSeen.key !== key) {
    callSeen = { key, at: Date.now() };
    chrome.storage.session.set({ callSeen }).catch(() => {});
  }
  // Se o worker reiniciou no meio da chamada, o início real pode ser o do cronômetro.
  const at = state.callStartTime ? Math.min(callSeen.at, state.callStartTime) : callSeen.at;
  return { ...state, seenAt: at };
}
chrome.storage.session.get('callSeen').then(({ callSeen: s }) => { if (s && !callSeen) callSeen = s; }).catch(() => {});

/** Ligação terminou: se foi vinculada a um card, avisa o backend do fim (acerta a busca no CDR). */
async function crmCallEnded(key: string): Promise<void> {
  const { crmLink } = await chrome.storage.session.get('crmLink');
  if (!crmLink || crmLink.callKey !== key || crmLink.status !== 'PENDING') return;
  await backendContacts(`/v1/me/crm/links/${encodeURIComponent(crmLink.id)}`, { method: 'PATCH', body: JSON.stringify({ endedAgoS: 0 }) }).catch(() => null);
}

/** Estado novo da chamada (vindo do offscreen): nome do contato, badge, notificação e popup. */
function publishCallState(raw: CallState): void {
  const state = withSeenAt(withContactName(raw));
  if (!state.active && callSeen) {
    void crmCallEnded(callSeen.key);
    callSeen = null;
    chrome.storage.session.remove('callSeen').catch(() => {});
  }
  const busyChanged = lastCallState.active !== state.active;
  lastCallState = state;
  // Ocupado (vermelho) é automático: avisa o backend quando a ligação começa e termina.
  if (busyChanged && lastStatus.status === 'registered') void reportPresence('online', true);
  trackCall(state);
  notifyIncoming(state);
  void updateCallNotification(state);
  broadcastToPopup({ target: 'popup', type: 'CALL_STATE', state });
  if (!state.active) callNames.clear();
  else if (isRinging(state)) void lookupCaller(state);
}

async function ensureOffscreen(): Promise<void> {
  const has = await chrome.offscreen.hasDocument?.();
  if (has) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['WEB_RTC' as chrome.offscreen.Reason],
    justification: 'Manter o registro SIP e o áudio da chamada via WebRTC.',
  });
}

function sendToOffscreen(msg: Extract<AnyMessage, { target: 'offscreen' }>): void {
  chrome.runtime.sendMessage(msg).catch(() => { /* offscreen pode não estar pronto */ });
}

function broadcastToPopup(msg: Extract<AnyMessage, { target: 'popup' }>): void {
  chrome.runtime.sendMessage(msg).catch(() => { /* popup pode estar fechado */ });
}

// ---------- Ajustes de áudio ----------
// Ficam em chrome.storage.local (o offscreen não acessa storage): o offscreen pede
// com GET_AUDIO ao iniciar, e cada mudança feita no popup é repassada a ele.
async function loadAudio(): Promise<AudioSettings> {
  const { audio } = await chrome.storage.local.get('audio');
  return { ...DEFAULT_AUDIO, ...(audio ?? {}) };
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.audio) return;
  chrome.offscreen.hasDocument?.().then((has) => {
    if (has) loadAudio().then((audio) => sendToOffscreen({ target: 'offscreen', type: 'AUDIO_SETTINGS', audio }));
  });
});

// ---------- Login integrado ----------
// Observa as requisições do Comunic Chat para a API da Helena e captura o Bearer
// do usuário. Esse token é enviado uma vez ao backend, que valida a identidade,
// localiza o ramal vinculado e devolve a assinatura — o ramal registra sozinho.
let lastHelenaAuth = '';

// ---------- Assinatura do SDK com validade ----------
// O backend devolve signExpiresAt (epoch em segundos). Renovamos 15 min antes
// de vencer via chrome.alarms (sobrevive à suspensão do service worker).
const RENEW_ALARM = 'comunic-renew-sign';
const RENEW_MARGIN_S = 15 * 60;

type AuthResponse = { extension: string; pbxUrl: string; sign: string; signExpiresAt?: number; token?: string };

/** Chama /v1/auth/extension e guarda config, validade e JWT. */
async function authExtension(base: string, helenaToken: string): Promise<{ ok: true; config: SdkConfig } | { ok: false; status: number; text: string }> {
  const res = await fetch(`${base}/v1/auth/extension`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ helenaToken }),
  });
  if (!res.ok) return { ok: false, status: res.status, text: await res.text() };
  const data = (await res.json()) as AuthResponse;
  if (data.token) await chrome.storage.session.set({ panelJwt: data.token });
  const config: SdkConfig = { pbxURL: data.pbxUrl, extension: data.extension, signature: data.sign };
  await chrome.storage.local.set({ ...config, signExpiresAt: data.signExpiresAt ?? 0 });
  scheduleRenewal(data.signExpiresAt ?? 0);
  return { ok: true, config };
}

function scheduleRenewal(expiresAt: number): void {
  chrome.alarms.clear(RENEW_ALARM).catch(() => {});
  if (!expiresAt) return; // backend antigo / assinatura sem validade
  const whenMs = Math.max(Date.now() + 60_000, (expiresAt - RENEW_MARGIN_S) * 1000);
  chrome.alarms.create(RENEW_ALARM, { when: whenMs });
  console.log('[Comunic.SIP][sign] renovação agendada para', new Date(whenMs).toLocaleString());
}

/** true se a assinatura salva vence nos próximos 15 min (ou já venceu). */
async function signatureExpiringSoon(): Promise<boolean> {
  const { signExpiresAt } = await chrome.storage.local.get('signExpiresAt');
  if (!signExpiresAt) return false;
  return Number(signExpiresAt) - RENEW_MARGIN_S <= Date.now() / 1000;
}

// ---------- Sessão do Comunic Chat (token da Helena) ----------
// O token de acesso vale ~1 h; a página o renova sozinha. Recebemos o vigente de
// três fontes: o monitor de sessão nas abas (content script), o pedido direto à
// aba quando o guardado venceu e as requisições observadas (webRequest).
const COMUNIC_PAGES = ['https://*.wts.chat/*', 'https://*.flw.chat/*'];

function jwtExp(token: string): number | undefined {
  try {
    const json = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof json.exp === 'number' ? json.exp : undefined;
  } catch {
    return undefined;
  }
}

async function storeHelenaToken(token: string, expiresAt?: number): Promise<boolean> {
  const { helenaToken } = await chrome.storage.session.get('helenaToken');
  if (helenaToken === token) return false;
  await chrome.storage.session.set({ helenaToken: token, helenaTokenExp: expiresAt ?? jwtExp(token) ?? 0 });
  return true;
}

/** Pede o token atual às abas abertas do Comunic Chat. */
async function tokenFromTabs(): Promise<string | null> {
  const tabs = await chrome.tabs.query({ url: COMUNIC_PAGES }).catch(() => [] as chrome.tabs.Tab[]);
  let best: { token: string; expiresAt?: number } | null = null;
  for (const t of tabs) {
    if (t.id == null) continue;
    const r = (await chrome.tabs.sendMessage(t.id, { target: 'content', type: 'GET_HELENA_SESSION' }).catch(() => null)) as
      { token?: string; expiresAt?: number } | null;
    if (r?.token && (!best || (r.expiresAt ?? 0) > (best.expiresAt ?? 0))) best = { token: r.token, expiresAt: r.expiresAt };
  }
  if (!best) return null;
  await storeHelenaToken(best.token, best.expiresAt);
  return best.token;
}

/** Token vigente: o guardado, se ainda vale por mais de 1 min; senão, o da aba aberta. */
async function freshHelenaToken(): Promise<string | null> {
  const { helenaToken, helenaTokenExp } = await chrome.storage.session.get(['helenaToken', 'helenaTokenExp']);
  const exp = Number(helenaTokenExp) || 0;
  if (helenaToken && (!exp || exp - 60 > Date.now() / 1000)) return String(helenaToken);
  return (await tokenFromTabs()) ?? (helenaToken ? String(helenaToken) : null);
}

// ---------- Watchdog do ramal ----------
// Enquanto houver sessão do Comunic Chat, o ramal tem que estar registrado.
// Roda a cada minuto (alarme), quando chega token novo, quando o registro falha
// e quando a assinatura está para vencer. Não reinicia o SDK se já está tudo bem
// nem durante uma chamada.
const CONNECTING_GRACE_MS = 90_000; // dá tempo ao SDK de reconectar sozinho
// Entre tentativas: 30 s, dobrando a cada falha seguida até 10 min (o backend
// limita o login a 20/min por sessão; falha em série não pode martelar).
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
let connectingSince = 0;
let lastAttemptAt = 0;
let failStreak = 0;
const retryDelay = () => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failStreak);
let ensuring = false;

/** Estado real, perguntado a quem mantém o registro (o offscreen). */
async function regSnapshot(): Promise<RegSnapshot> {
  const has = await chrome.offscreen.hasDocument?.();
  if (!has) return { status: 'idle', busy: false };
  const r = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'GET_REG' }).catch(() => null)) as RegSnapshot | null;
  return r ?? { status: 'idle', busy: false };
}

async function ensureConnected(reason: string, force = false): Promise<void> {
  if (ensuring) return;
  // Saiu do ramal pelo menu de status: fica desconectado até entrar de novo.
  if ((await loadPresence()).loggedOut) return;
  ensuring = true;
  try {
    const reg = await regSnapshot();
    if (reg.busy) return; // nunca derruba chamada; a renovação pendente é aplicada ao fim dela
    const expiring = await signatureExpiringSoon();
    if (reg.status === 'registered' && !expiring && !force) { connectingSince = 0; failStreak = 0; return; }
    if (reg.status === 'connecting' && !expiring && !force) {
      if (!connectingSince) connectingSince = Date.now();
      if (Date.now() - connectingSince < CONNECTING_GRACE_MS) return;
    }
    if (!force && Date.now() - lastAttemptAt < retryDelay()) return;

    let token = await freshHelenaToken();
    if (!token) return; // sem Comunic Chat aberto/logado: nada a fazer até ele abrir
    lastAttemptAt = Date.now();
    failStreak++; // zera quando o ramal registra
    console.log('[Comunic.SIP][watchdog] reconectando —', reason, '· status', reg.status, expiring ? '· assinatura vencendo' : '');

    let r = await authExtension(BACKEND_URL, token);
    if (!r.ok && r.status === 401) {
      // Token da Helena vencido: pega o atual na aba e tenta de novo.
      await chrome.storage.session.remove(['helenaToken', 'helenaTokenExp']);
      token = await tokenFromTabs();
      if (token) r = await authExtension(BACKEND_URL, token);
    }
    if (!r.ok) {
      console.log('[Comunic.SIP][watchdog] backend recusou:', r.status, r.text);
      if (r.status === 404) {
        // Sem ramal vinculado: não fica registrado no ramal antigo; tenta de novo a cada minuto
        // (quando o administrador vincular um ramal, conecta sozinho).
        failStreak = 1;
        await disconnectUnlinked();
        return;
      }
      if (reg.status !== 'registered') {
        lastStatus = { status: 'failed', detail: r.status === 401 ? 'Sessão do Comunic Chat expirada — atualize a página' : `Backend ${r.status}` };
        broadcastToPopup({ target: 'popup', type: 'STATUS', ...lastStatus });
      }
      return;
    }
    connectingSince = 0;
    await ensureOffscreen();
    sendToOffscreen({ target: 'offscreen', type: 'RENEW', config: r.config });
  } catch (e) {
    console.log('[Comunic.SIP][watchdog] falhou:', e);
  } finally {
    ensuring = false;
  }
}

async function renewSignature(): Promise<void> {
  await ensureConnected('renovação da assinatura', true);
  // Se não deu (sem sessão/sem rede), o watchdog de 1 min tenta de novo.
}

// ---------- Click-to-call (qualquer site e menu de clique direito) ----------
/** Disca se o número for válido, o ramal estiver registrado e não houver chamada em andamento. */
async function clickToCall(input: string): Promise<{ ok: boolean; error?: string }> {
  const number = toDialable(input);
  if (!number) return { ok: false, error: 'Isso não parece um telefone válido.' };
  const has = await chrome.offscreen.hasDocument?.();
  const reg = has
    ? ((await chrome.runtime.sendMessage({ target: 'offscreen', type: 'GET_REG' }).catch(() => null)) as { status?: string; busy?: boolean } | null)
    : null;
  if (reg?.status !== 'registered') return { ok: false, error: 'Seu ramal não está conectado. Abra a extensão Comunic.Chat.' };
  if (reg.busy) return { ok: false, error: 'Você já está em uma ligação. Encerre-a antes de ligar para outro número.' };
  sendToOffscreen({ target: 'offscreen', type: 'CALL', number });
  void chrome.storage.local.set({ lastDialed: number }); // rediscagem
  return { ok: true };
}

const C2C_MENU = 'comunic-c2c';
chrome.runtime.onInstalled.addListener(() => {
  // Abas do Comunic Chat já abertas não recebem o content script novo até recarregar:
  // injeta o monitor de sessão nelas agora.
  chrome.tabs.query({ url: COMUNIC_PAGES }).then((tabs) => {
    for (const t of tabs) {
      if (t.id != null) chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['session-watch.js'] }).catch(() => {});
    }
  }).catch(() => {});
  chrome.contextMenus.create({
    id: C2C_MENU, title: 'Ligar para "%s" com Comunic.Chat', contexts: ['selection'], documentUrlPatterns: ['http://*/*', 'https://*/*'],
  }, () => void chrome.runtime.lastError);
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== C2C_MENU || !info.selectionText) return;
  const r = await clickToCall(info.selectionText);
  if (r.ok) void openCallUi(tab?.windowId);
  const n = toDialable(info.selectionText);
  chrome.notifications.create('comunic-c2c', {
    type: 'basic', iconUrl: chrome.runtime.getURL('icon-128.png'),
    title: r.ok ? 'Ligando…' : 'Não foi possível ligar',
    message: r.ok && n ? formatBR(n) : r.error ?? '',
    priority: 1,
  });
});

// ---------- Presença (status "Conectado" no painel) ----------
// Avisa o backend quando o registro muda e a cada minuto enquanto registrado.
// O backend marca "Desconectado" se ficar 2,5 min sem aviso.
const PRESENCE_ALARM = 'comunic-presence';
let lastPresence: 'online' | 'offline' | null = null;

// ---------- Status do ramal (Disponível / Ocupado / Ausente / Em pausa / Desconectado) ----------
// Manual (Disponível, Ausente, Em pausa) fica em storage.local e sobrevive ao navegador.
// "Saiu do ramal" fica em storage.session: ao reabrir o navegador, conecta sozinho de novo.
// Ocupado e Desconectado são automáticos (estado da chamada e do registro).
async function loadPresence(): Promise<PresenceState> {
  const [{ presence }, { loggedOut }] = await Promise.all([
    chrome.storage.local.get('presence'),
    chrome.storage.session.get('loggedOut'),
  ]);
  return { ...DEFAULT_PRESENCE, ...(presence ?? {}), loggedOut: !!loggedOut };
}

async function broadcastPresence(): Promise<PresenceState> {
  const presence = await loadPresence();
  broadcastToPopup({ target: 'popup', type: 'PRESENCE', presence });
  return presence;
}

/** Pausa (ou retoma) o atendente em todas as filas em que ele está logado. */
async function pauseMyQueues(pause: boolean, reason?: string): Promise<string[]> {
  const r = await backendContacts('/v1/me/queues', { method: 'GET' }).catch(() => null) as
    { queues?: { id: string; number: string; loggedIn: boolean; paused: boolean }[]; error?: string } | null;
  if (!r || !Array.isArray(r.queues)) return r?.error ? [r.error] : [];
  const targets = r.queues.filter((q) => q.loggedIn && q.paused !== pause);
  const errors: string[] = [];
  for (const q of targets) {
    const a = await backendContacts(`/v1/me/queues/${encodeURIComponent(q.id)}`, {
      method: 'POST',
      body: JSON.stringify({ action: pause ? 'pause' : 'unpause', ...(pause && reason ? { reason } : {}) }),
    }).catch(() => null) as { ok?: boolean; error?: string } | null;
    if (!a?.ok) errors.push(`Fila ${q.number}: ${a?.error || 'falhou'}`);
  }
  return errors;
}

async function setManualPresence(manual: ManualPresence, reason?: string, reasonLabel?: string): Promise<{ ok: boolean; errors: string[] }> {
  const prev = await loadPresence();
  const next = { manual, ...(manual === 'paused' ? { reason, reasonLabel } : {}) };
  await chrome.storage.local.set({ presence: next });
  const errors: string[] = [];
  // Em pausa = pausado nas filas do PBX. Sair da pausa = retomar nelas.
  if (manual === 'paused') errors.push(...await pauseMyQueues(true, reason));
  else if (prev.manual === 'paused') errors.push(...await pauseMyQueues(false));
  await broadcastPresence();
  if (lastStatus.status === 'registered') void reportPresence('online', true);
  return { ok: !errors.length, errors };
}

async function logoutExtension(): Promise<{ ok: boolean; error?: string }> {
  const reg = await regSnapshot();
  if (reg.busy) return { ok: false, error: 'Termine a ligação antes de sair do ramal.' };
  await chrome.storage.session.set({ loggedOut: true });
  if (await chrome.offscreen.hasDocument?.()) await chrome.offscreen.closeDocument().catch(() => {});
  lastPresence = null;
  void reportPresence('offline', true);
  lastStatus = { status: 'idle', detail: LOGGED_OUT_MSG };
  broadcastToPopup({ target: 'popup', type: 'STATUS', ...lastStatus });
  await broadcastPresence();
  return { ok: true };
}
const LOGGED_OUT_MSG = 'Você saiu do ramal. Entre de novo pelo status no topo.';

async function loginExtension(): Promise<void> {
  await chrome.storage.session.remove('loggedOut');
  lastStatus = { status: 'connecting' };
  broadcastToPopup({ target: 'popup', type: 'STATUS', ...lastStatus });
  await broadcastPresence();
  await ensureConnected('entrou no ramal', true);
}

async function reportPresence(status: 'online' | 'offline', force = false): Promise<void> {
  if (!force && status === lastPresence && status === 'offline') return; // offline não precisa repetir
  const p = await loadPresence();
  const online = status === 'online' && !p.loggedOut;
  const body = online
    ? { status, mode: lastCallState.active ? 'busy' : p.manual, ...(p.manual === 'paused' && p.reasonLabel ? { reason: p.reasonLabel } : {}) }
    : { status: 'offline' };
  const r = await backendContacts('/v1/presence', { method: 'POST', body: JSON.stringify(body) }).catch(() => null);
  if (r && !r.error) lastPresence = online ? 'online' : 'offline';
  if (r && !r.error && 'extension' in r) void followLinkedExtension(r.extension ?? null);
}

// ---------- Ramal trocado/desvinculado no painel ----------
// O aviso de presença (a cada minuto) devolve o ramal vinculado agora. Diferente do
// registrado: reconecta no novo; sem ramal: desconecta. Nunca no meio de uma ligação
// (o próximo aviso, depois que ela terminar, aplica a mudança).
async function followLinkedExtension(linked: string | null): Promise<void> {
  const { extension: current } = await chrome.storage.local.get('extension');
  if ((linked ?? '') === String(current ?? '')) return;
  const reg = await regSnapshot();
  if (reg.busy) return;
  if (linked) {
    console.log('[Comunic.SIP][ramal] vínculo mudou no painel:', current, '→', linked);
    await ensureConnected('ramal alterado no painel', true);
    return;
  }
  console.log('[Comunic.SIP][ramal] ramal desvinculado no painel:', current);
  await disconnectUnlinked();
}

/** Sem ramal vinculado: derruba o registro SIP e mostra o aviso. */
async function disconnectUnlinked(): Promise<void> {
  await chrome.storage.local.remove(['extension', 'signature', 'signExpiresAt']).catch(() => {});
  chrome.alarms.clear(RENEW_ALARM).catch(() => {});
  if (await chrome.offscreen.hasDocument?.()) await chrome.offscreen.closeDocument().catch(() => {});
  lastPresence = null;
  void reportPresence('offline', true);
  lastStatus = { status: 'failed', detail: UNLINKED_MSG };
  broadcastToPopup({ target: 'popup', type: 'STATUS', ...lastStatus });
}
const UNLINKED_MSG = 'Nenhum ramal vinculado a você — fale com o administrador';

/** Pergunta ao offscreen (quem mantém o registro) e avisa o backend. */
async function presenceTick(): Promise<void> {
  const has = await chrome.offscreen.hasDocument?.();
  let status: string = 'idle';
  if (has) {
    const r = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'GET_REG' }).catch(() => null)) as RegSnapshot | null;
    status = r?.status ?? 'idle';
    // O service worker pode ter dormido e esquecido a ligação: Ocupado vem do offscreen.
    if (r?.callState) lastCallState = withSeenAt(withContactName(r.callState));
    else if (r && !r.busy && lastCallState.active) lastCallState = { active: false };
  }
  await reportPresence(status === 'registered' ? 'online' : 'offline', status === 'registered');
}

chrome.alarms.get(PRESENCE_ALARM).then((a) => {
  if (!a) chrome.alarms.create(PRESENCE_ALARM, { periodInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RENEW_ALARM) renewSignature();
  if (alarm.name === PRESENCE_ALARM) ensureConnected('verificação periódica').finally(presenceTick);
});

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const auth = details.requestHeaders?.find((h) => h.name.toLowerCase() === 'authorization');
    const val = auth?.value;
    if (val && val.startsWith('Bearer ') && val !== lastHelenaAuth) {
      lastHelenaAuth = val;
      storeHelenaToken(val.slice(7)).then((changed) => { if (changed) ensureConnected('token captado'); });
    }
  },
  { urls: ['https://api.wts.chat/*', 'https://api.flw.chat/*'] },
  ['requestHeaders', 'extraHeaders'],
);
console.log('[Comunic.SIP][login] observador de token ativo');
ensureConnected('service worker iniciado');

// ---------- Ponte com o painel de gestão ----------
// O painel (página servida pelo backend) pede a sessão à extensão, que usa o
// Bearer já capturado da Helena para abrir a sessão do painel no backend.
// Assim o gestor não precisa colar token nenhum.
async function getPanelSession(): Promise<unknown> {
  const helenaToken = await freshHelenaToken();
  if (!helenaToken) return { error: 'sessão do Comunic Chat ainda não captada — abra/atualize o Comunic Chat' };
  const res = await fetch(`${BACKEND_URL}/v1/panel/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ helenaToken }),
  });
  return res.json();
}

// Segurança: só a página servida pelo PRÓPRIO backend configurado (onde o painel mora)
// recebe a sessão. O manifest (externally_connectable) já limita os domínios; aqui
// conferimos a origem exata, então nem outro site do mesmo domínio consegue pedir.
async function trustedPanelOrigin(sender: chrome.runtime.MessageSender): Promise<boolean> {
  const expected = new URL(BACKEND_URL).origin;
  const origin = sender.origin ?? (sender.url ? new URL(sender.url).origin : '');
  return origin === expected;
}

chrome.runtime.onMessageExternal.addListener((msg: any, sender, sendResponse) => {
  if (msg?.type === 'PANEL_SESSION') {
    trustedPanelOrigin(sender)
      .then((ok) => {
        if (!ok) {
          console.warn('[Comunic.SIP][painel] pedido de sessão recusado de', sender.origin ?? sender.url);
          sendResponse({ error: 'origem não autorizada' });
          return;
        }
        return getPanelSession().then(sendResponse);
      })
      .catch((e) => sendResponse({ error: String(e?.message ?? e) }));
    return true; // resposta assíncrona
  }
  return undefined;
});

// ---------- Contatos (via backend) ----------
// Passa pelo backend, que usa o token permanente da empresa (não expira) e é
// server-to-server. NUNCA remove (a API da Helena não tem DELETE).

async function ensurePanelJwt(force = false): Promise<string | null> {
  if (!force) {
    const { panelJwt } = await chrome.storage.session.get('panelJwt');
    if (panelJwt) return panelJwt as string;
  }
  const sess: any = await getPanelSession();
  if (sess?.token) { await chrome.storage.session.set({ panelJwt: sess.token }); return sess.token as string; }
  return null;
}

async function backendContacts(path: string, init: RequestInit): Promise<any> {
  let jwt = await ensurePanelJwt();
  if (!jwt) return { error: 'Abra o Comunic Chat para carregar seus contatos.' };
  const base = BACKEND_URL;
  const call = (t: string) => fetch(`${base}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, ...(init.headers ?? {}) },
  });
  let res = await call(jwt);
  if (res.status === 401) { jwt = await ensurePanelJwt(true); if (jwt) res = await call(jwt); }
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* */ }
  if (!res.ok) { console.warn('[Comunic.SIP][contatos] backend', res.status, text); return { error: json?.error || `Backend ${res.status}` }; }
  return json ?? {};
}

async function searchContacts(query: string): Promise<any> {
  return backendContacts(`/v1/contacts?query=${encodeURIComponent(query || '')}`, { method: 'GET' });
}

async function saveContact(c: any): Promise<any> {
  if (c.id) return backendContacts(`/v1/contacts/${encodeURIComponent(c.id)}`, { method: 'PUT', body: JSON.stringify(c) });
  return backendContacts('/v1/contacts', { method: 'POST', body: JSON.stringify(c) });
}

function notifyIncoming(state: CallState): void {
  if (state.active && state.direction === 'inbound' && (state.callStatus === 'ringing' || state.isRing)) {
    chrome.action.setBadgeText({ text: '●' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626' }).catch(() => {});
  } else if (!state.active) {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((raw: AnyMessage, sender, sendResponse) => {
  if (raw.target !== 'background') return;

  (async () => {
    switch (raw.type) {
      case 'GET_AUDIO': {
        sendResponse(await loadAudio());
        return;
      }
      case 'TEST_SOUND': {
        await ensureOffscreen();
        sendToOffscreen({ target: 'offscreen', type: 'TEST_SOUND', kind: raw.kind, audio: await loadAudio() });
        break;
      }
      case 'CALL': {
        // Teclado/histórico/contatos: tira espaço, traço, parênteses e o 55 (o PBX recusa).
        const number = toPbxNumber(raw.number);
        if (!number) break;
        await ensureOffscreen();
        sendToOffscreen({ target: 'offscreen', type: 'CALL', number });
        void chrome.storage.local.set({ lastDialed: number }); // rediscagem
        break;
      }
      case 'CALL_ACTION': {
        sendToOffscreen({ target: 'offscreen', type: 'CALL_ACTION', action: raw.action, digit: raw.digit, arg: raw.arg });
        break;
      }
      case 'REQUEST_MIC': {
        // Abre uma janela visível da extensão pra conceder o microfone (o offscreen
        // não consegue exibir o prompt sozinho). A concessão vale pra toda a origem.
        await chrome.windows.create({
          url: chrome.runtime.getURL('request-mic.html'),
          type: 'popup',
          width: 400,
          height: 260,
        });
        break;
      }
      case 'CLICK_TO_CALL': {
        const r = await clickToCall(raw.number);
        sendResponse(r);
        // Discou: abre a interface já na chamada, na janela da aba que pediu.
        if (r.ok) void openCallUi(sender.tab?.windowId);
        return;
      }
      case 'POP_OUT': {
        await popOut();
        sendResponse({ ok: true });
        return;
      }
      case 'DIRECTORY': {
        sendResponse(await backendContacts('/v1/directory', { method: 'GET' }));
        return;
      }
      case 'MY_QUEUES': {
        sendResponse(await backendContacts('/v1/me/queues', { method: 'GET' }));
        return;
      }
      case 'MY_QUEUE_ACTION': {
        sendResponse(await backendContacts(`/v1/me/queues/${encodeURIComponent(raw.queueId)}`, {
          method: 'POST',
          body: JSON.stringify({ action: raw.action, reason: raw.reason, autoSeconds: raw.autoSeconds }),
        }));
        return;
      }
      case 'CRM': {
        // Só as rotas do próprio atendente (/v1/me/crm…); nada mais passa por aqui.
        if (!/^\/v1\/me\/crm(\/|\?|$)/.test(raw.path)) { sendResponse({ error: 'rota não permitida' }); return; }
        sendResponse(await backendContacts(raw.path, {
          // Fastify recusa corpo vazio com Content-Type JSON: fora do GET vai pelo menos {}.
          method: raw.method, ...(raw.method !== 'GET' ? { body: JSON.stringify(raw.body ?? {}) } : {}),
        }));
        return;
      }
      case 'DIALER': {
        // Só o estado do próprio ramal e Pausar/Continuar de uma campanha (o backend confere o dono).
        const ok = (raw.method === 'GET' && raw.path === '/v1/me/dialer')
          || (raw.method === 'POST' && /^\/v1\/dialer\/campaigns\/[0-9a-f-]{36}\/(start|pause)$/i.test(raw.path));
        if (!ok) { sendResponse({ error: 'rota não permitida' }); return; }
        sendResponse(await backendContacts(raw.path, { method: raw.method, ...(raw.method === 'POST' ? { body: '{}' } : {}) }));
        return;
      }
      case 'CONTACTS_SEARCH': {
        sendResponse(await searchContacts(raw.query));
        return;
      }
      case 'CONTACT_SAVE': {
        sendResponse(await saveContact(raw.contact));
        return;
      }
      case 'SET_PRESENCE': {
        sendResponse(await setManualPresence(raw.manual, raw.reason, raw.reasonLabel));
        return;
      }
      case 'EXTENSION_LOGOUT': {
        sendResponse(await logoutExtension());
        return;
      }
      case 'EXTENSION_LOGIN': {
        await loginExtension();
        sendResponse({ ok: true });
        return;
      }
      case 'GET_STATUS': {
        // O Chrome suspende o background e ele esquece o estado: pergunta ao offscreen.
        const reg = await regSnapshot();
        if (reg.status !== 'idle' || lastStatus.status === 'idle') {
          lastStatus = { status: reg.status, detail: reg.detail ?? (reg.status === lastStatus.status ? lastStatus.detail : undefined) };
        }
        if (reg.callState) lastCallState = withSeenAt(withContactName(reg.callState));
        const presence = await loadPresence();
        if (presence.loggedOut && reg.status === 'idle') lastStatus = { status: 'idle', detail: LOGGED_OUT_MSG };
        sendResponse({ ...lastStatus, callState: lastCallState, presence });
        if (reg.status !== 'registered') ensureConnected('popup aberto');
        return;
      }
      case 'HELENA_SESSION': {
        const changed = await storeHelenaToken(raw.token, raw.expiresAt);
        ensureConnected(changed ? 'token novo da aba' : 'aba do Comunic Chat ativa');
        break;
      }
      case 'STATUS': {
        lastStatus = { status: raw.status, detail: raw.detail };
        if (raw.status === 'registered') reportPresence('online', true);
        else if (raw.status === 'failed' || raw.status === 'idle') reportPresence('offline', true);
        if (raw.status === 'registered') { connectingSince = 0; failStreak = 0; }
        if (raw.status === 'connecting' && !connectingSince) connectingSince = Date.now();
        if (raw.status === 'failed') ensureConnected('registro falhou');
        broadcastToPopup({ target: 'popup', type: 'STATUS', status: raw.status, detail: raw.detail });
        break;
      }
      case 'CALL_EVENT': {
        broadcastToPopup({ target: 'popup', type: 'CALL_EVENT', event: raw.event, call: raw.call });
        break;
      }
      case 'CALL_STATE': {
        publishCallState(raw.state);
        break;
      }
    }
  })();

  // Mantém o canal aberto para respostas assíncronas (GET_STATUS).
  return true;
});
