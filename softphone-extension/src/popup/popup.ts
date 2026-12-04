// Popup no estilo Comunic Phone: abas (Teclado/Contatos/Histórico),
// cabeçalho com status, discador com teclado e telas de chamada.
import type {
  AnyMessage,
  CallAction,
  CallState,
  Contact,
  CrmLinkState,
  DialerCampaign,
  HistoryItem,
  MyQueue,
  ManualPresence,
  MyQueues,
  PresenceState,
  QueueAgentAction,
  RegStatus,
  StatusSnapshot,
} from '../shared/messages';
import {
  DEFAULT_PAUSE_REASONS, DEFAULT_PRESENCE, MANUAL_OPTIONS, PRESENCE_LABEL, effectivePresence, type PresenceView,
} from '../shared/presence';
import { DEFAULT_AUDIO, RINGTONES, type AudioSettings, type RingTone } from '../shared/audio';
import { toDialable, toPbxNumber, looksLikeNumber, formatBR } from '../shared/phone';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const PENCIL_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.931-8.931z"/></svg>';

const USER_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"/></svg>';

// Avatar com iniciais e uma cor fixa por pessoa (mesmo nome → mesma cor).
function initials(text?: string): string {
  const parts = (text || '').trim().split(/\s+/).filter((p) => /\p{L}/u.test(p));
  if (!parts.length) return '';
  const a = parts[0][0];
  const b = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (a + b).toUpperCase();
}
function paintAvatar(el: HTMLElement, name?: string, seed?: string): void {
  const ini = initials(name);
  const key = seed || name || '';
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  el.className = el.className.replace(/\bav--\d\b/g, '').trim() + ` av--${key ? h % 6 : 0}`;
  if (ini) el.textContent = ini; else el.innerHTML = USER_SVG;
}
function avatar(name?: string, seed?: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'av';
  paintAvatar(el, name, seed);
  return el;
}

/** Linhas "fantasma" enquanto a lista carrega (no lugar do "Carregando…"). */
function skeleton(rows = 5): string {
  const row = '<div class="sk-row"><span class="sk sk--av"></span><span class="sk-lines"><span class="sk sk--l1"></span><span class="sk sk--l2"></span></span></div>';
  return `<div class="sk-list" aria-busy="true" aria-label="Carregando">${row.repeat(rows)}</div>`;
}

const PHONE_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M1.5 4.5a3 3 0 013-3h1.372c.86 0 1.61.586 1.819 1.42l1.105 4.423a1.875 1.875 0 01-.694 1.955l-1.293.97c-.135.101-.164.249-.126.352a11.285 11.285 0 006.697 6.697c.103.038.25.009.352-.126l.97-1.293a1.875 1.875 0 011.955-.694l4.423 1.105c.834.209 1.42.959 1.42 1.82V19.5a3 3 0 01-3 3h-2.25C8.552 22.5 1.5 15.448 1.5 6.75V4.5z"/></svg>';

const statusDot = $('status-dot');
const appbarTitle = $('appbar-title');
const statusSub = $('status-sub');
const statusBanner = $('status-banner');
const statusBannerText = $('status-banner-text');

const dialInput = $<HTMLInputElement>('dial-input');
const dialerMsg = $('dialer-msg');
const callBtn = $<HTMLButtonElement>('call-btn');

const incomingView = $('incoming-view');
const incallView = $('incall-view');
const incNumber = $('inc-number');
const incAvatar = $('inc-avatar');
const icNumber = $('ic-number');
const icStatus = $('ic-status');
const icTimer = $('ic-timer');
const icAvatar = $('ic-avatar');
const transferBtn = $<HTMLButtonElement>('transfer-btn');
const muteBtn = $<HTMLButtonElement>('mute-btn');
const muteLabel = $('mute-label');
const holdBtn = $<HTMLButtonElement>('hold-btn');
const holdLabel = $('hold-label');
const dtmfBtn = $<HTMLButtonElement>('dtmf-btn');
const dtmfPad = $('dtmf-pad');

const VIEWS = ['teclado', 'contatos', 'historico', 'filas', 'settings'] as const;
type ViewName = (typeof VIEWS)[number];

const CALL_LABEL: Record<string, string> = {
  calling: 'Chamando…',
  ringing: 'Tocando…',
  connecting: 'Conectando…',
  talking: 'Em conversa',
};

let extensionNumber = '';
let timerInterval: number | undefined;

// Janela própria da extensão (aberta pelo service worker quando o popup não pode abrir).
// Ela fecha sozinha alguns segundos depois que a chamada termina; o popup normal não.
const CALL_WINDOW = location.hash.startsWith('#/chamada');
const DETACHED = location.hash.startsWith('#/solta'); // aberta pelo botão "janela solta"
const STANDALONE = CALL_WINDOW || DETACHED;
const AUTO_CLOSE_MS = 3000;
let sawCall = false;
let closeTimer: number | undefined;
if (STANDALONE) document.body.classList.add('standalone');
if (STANDALONE) $('popout-btn').hidden = true;
$('popout-btn').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ target: 'background', type: 'POP_OUT' }).catch(() => null);
  window.close();
});

// ---------- Movimento ----------
// Indicador que desliza até a aba ativa.
const tabInk = document.querySelector<HTMLElement>('.tab-ink');
function moveInk(animate = true): void {
  const active = document.querySelector<HTMLElement>('.tab.active:not([hidden])');
  if (!tabInk) return;
  if (!active) { tabInk.style.opacity = '0'; return; }
  const svg = active.querySelector('svg');
  const bar = active.parentElement!.getBoundingClientRect();
  const r = (svg ?? active).getBoundingClientRect();
  if (!animate) tabInk.style.transition = 'none';
  tabInk.style.opacity = '1';
  tabInk.style.width = `${r.width}px`;
  tabInk.style.height = `${r.height}px`;
  tabInk.style.transform = `translate(${r.left - bar.left}px, ${r.top - bar.top}px)`;
  if (!animate) { void tabInk.offsetWidth; tabInk.style.transition = ''; }
}
window.addEventListener('resize', () => moveInk(false));
requestAnimationFrame(() => moveInk(false));
// A aba Filas aparece/some depois de carregar: reposiciona.
new MutationObserver(() => moveInk(false)).observe($('tab-filas'), { attributes: true, attributeFilter: ['hidden'] });

// Onda ao tocar em teclas e botões.
const RIPPLE = '.key, .call-fab, .btn, .dtmf button, .hist-chip, .seg-btn, .ring-circle, .ct-add';
document.addEventListener('pointerdown', (e) => {
  const el = (e.target as HTMLElement | null)?.closest<HTMLElement>(RIPPLE);
  if (!el || (el as HTMLButtonElement).disabled) return;
  const r = el.getBoundingClientRect();
  const size = Math.max(r.width, r.height) * 2;
  const dot = document.createElement('span');
  dot.className = 'rp';
  dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
  el.appendChild(dot);
  dot.addEventListener('animationend', () => dot.remove());
});

function autoCloseWindow(state: CallState): void {
  if (!STANDALONE) return;
  if (state.active) {
    sawCall = true;
    clearTimeout(closeTimer);
    closeTimer = undefined;
  } else if (CALL_WINDOW && sawCall && closeTimer === undefined && document.getElementById('crm-view')?.hidden !== false) {
    // Com o CRM aberto a janela fica: quem fecha é o "Fechar"/"Pronto" do CRM.
    closeTimer = setTimeout(() => window.close(), AUTO_CLOSE_MS) as unknown as number;
  }
}

// ---------- Navegação entre views ----------
function showView(name: ViewName): void {
  // Trocar de aba fecha a folha de contato aberta (ela fica por cima de qualquer aba).
  const sheet = document.getElementById('ct-form');
  if (sheet) sheet.hidden = true;
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', (t as HTMLElement).dataset.tab === name);
  });
  moveInk();
  if (name === 'historico') { loadHistory(); void chrome.storage.local.set({ [MISSED_SEEN_KEY]: Date.now() }); $('tab-missed').hidden = true; }
  if (name === 'filas') loadQueues();
  if (name === 'contatos') { if (cMode === 'ramais') loadExtensions(); else loadContacts(); }
  // Em Ajustes a barra de abas some; volta pela engrenagem (que vira "fechar").
  const inSettings = name === 'settings';
  document.body.classList.toggle('settings-open', inSettings);
  const gear = $('settings-btn');
  gear.classList.toggle('active', inSettings);
  gear.title = inSettings ? 'Fechar ajustes' : 'Ajustes';
  gear.setAttribute('aria-label', gear.title);
  if (inSettings) openAudioSettings();
  else stopMicTest();
  if (name === 'teclado') dialInput.focus();
}

// ---------- Filas (só as do próprio atendente) ----------
// Entrar/sair só nas filas em que ele é agente DINÂMICO (o PBX ignora fixo).
// Pausar/retomar vale para todas as filas em que ele está, de uma vez.
const fqList = $('fq-list');
const fqMsg = $('fq-msg');
const fqReason = $<HTMLSelectElement>('fq-reason');
let myQueues: MyQueues | null = null;
let fqBusy = false;

async function loadQueues(): Promise<void> {
  const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'MY_QUEUES' }).catch(() => null)) as
    (MyQueues & { error?: string }) | null;
  if (resp && Array.isArray(resp.queues)) { myQueues = resp; fqMsg.textContent = ''; }
  else if (!myQueues) fqMsg.textContent = resp?.error || 'Não consegui carregar as filas.';
  // A aba só aparece para quem é agente de alguma fila.
  const has = !!myQueues?.queues.length;
  $('tab-filas').hidden = !has;
  if (!has && !$('view-filas').hidden) showView('teclado');
  renderQueues();
}

function renderQueues(): void {
  const qs = myQueues?.queues ?? [];
  const inQ = qs.filter((q) => q.loggedIn);
  const paused = inQ.filter((q) => q.paused);
  const reason = paused.find((q) => q.pauseReason)?.pauseReason;
  const dot = $('fq-me-dot');
  const text = $('fq-me-text');
  if (!inQ.length) { dot.className = 'dot dot--offline'; text.textContent = 'Fora de todas as filas'; }
  else if (paused.length) {
    dot.className = 'dot dot--paused';
    text.textContent = `Pausado${reason ? ' · ' + reason : ''}` + (paused.length < inQ.length ? ` (${paused.length} de ${inQ.length} filas)` : '');
  } else { dot.className = 'dot dot--available'; text.textContent = `Disponível em ${inQ.length} fila${inQ.length > 1 ? 's' : ''}`; }

  // Pausar quando há fila sem pausa; Retomar quando há fila pausada.
  $('fq-pause-row').hidden = !inQ.some((q) => !q.paused);
  $('fq-resume-row').hidden = !paused.length;
  const cur = fqReason.value;
  fqReason.innerHTML = '';
  const opt = (v: string, t: string) => { const o = document.createElement('option'); o.value = v; o.textContent = t; fqReason.appendChild(o); };
  opt('', 'Sem motivo');
  for (const r of myQueues?.pauseReasons ?? []) opt(r.code, r.reason);
  fqReason.value = cur;

  fqList.innerHTML = '';
  if (!qs.length) { const d = document.createElement('div'); d.className = 'empty'; d.textContent = 'Você não é agente de nenhuma fila.'; fqList.appendChild(d); return; }
  for (const q of qs) {
    const row = document.createElement('div'); row.className = 'ct-row';
    const main = document.createElement('div'); main.className = 'ct-main';
    const nm = document.createElement('div'); nm.className = 'ct-name'; nm.textContent = `${q.number} · ${q.name}`;
    const st = document.createElement('div'); st.className = 'fq-state';
    const state = !q.loggedIn ? 'Fora da fila' : q.paused ? `Pausado${q.pauseReason ? ' · ' + q.pauseReason : ''}` : 'Na fila';
    st.append(document.createTextNode(`${q.type === 'dynamic' ? 'Dinâmico' : 'Fixo'} · `));
    const b = document.createElement('b'); b.textContent = state; st.appendChild(b);
    if (q.waiting) { const w = document.createElement('span'); w.className = 'warn'; w.textContent = ` · ${q.waiting} esperando`; st.appendChild(w); }
    main.append(nm, st);
    row.appendChild(main);
    if (q.type === 'dynamic') {
      const t = document.createElement('button');
      t.className = `fq-toggle${q.loggedIn ? ' fq-toggle--in' : ''}`;
      t.textContent = q.loggedIn ? 'Sair' : 'Entrar';
      t.title = q.loggedIn ? 'Sair desta fila (não recebe mais chamadas dela)' : 'Entrar nesta fila';
      t.disabled = fqBusy;
      t.addEventListener('click', () => queueAction([q], q.loggedIn ? 'logout' : 'login'));
      row.appendChild(t);
    } else {
      const f = document.createElement('span'); f.className = 'fq-fixed'; f.textContent = 'sempre na fila';
      f.title = 'Agente fixo: não dá para sair, só pausar'; row.appendChild(f);
    }
    fqList.appendChild(row);
  }
}

async function queueAction(targets: MyQueue[], action: QueueAgentAction, reason?: string): Promise<void> {
  if (fqBusy || !targets.length) return;
  fqBusy = true; fqMsg.textContent = '';
  document.querySelectorAll<HTMLButtonElement>('#view-filas button').forEach((b) => { b.disabled = true; });
  const errors: string[] = [];
  for (const q of targets) {
    const r = (await chrome.runtime.sendMessage({ target: 'background', type: 'MY_QUEUE_ACTION', queueId: q.id, action, reason }).catch(() => null)) as
      { ok?: boolean; error?: string } | null;
    if (!r?.ok) errors.push(`${q.number}: ${r?.error || 'falhou'}`);
  }
  fqBusy = false;
  document.querySelectorAll<HTMLButtonElement>('#view-filas button').forEach((b) => { b.disabled = false; });
  await loadQueues();
  if (errors.length) fqMsg.textContent = errors.join(' · ');
}

// Pausar/Retomar aqui é o mesmo que escolher "Em pausa"/"Disponível" no status do ramal.
$('fq-pause').addEventListener('click', () => {
  const code = fqReason.value || undefined;
  const label = code ? myQueues?.pauseReasons.find((r) => r.code === code)?.reason : undefined;
  void setPresence('paused', code, label);
});
$('fq-resume').addEventListener('click', () => { void setPresence('available'); });
// Atualiza a cada 10 s com a aba Filas aberta (outro lugar pode ter mudado: painel, telefone).
setInterval(() => { if (!$('view-filas').hidden && !fqBusy && !document.hidden) loadQueues(); }, 10_000);
// Descobre já na abertura se a pessoa é agente de alguma fila (para mostrar a aba).
loadQueues();

// ---------- Histórico (CDR) ----------
function formatDur(sec?: number): string {
  if (!sec) return '';
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}
// Recentes: filtro (Todas/Perdidas/Recebidas/Realizadas), agrupado por dia,
// "Retornar" nas perdidas e botão para salvar nos contatos quando o número não tem nome.
type HistFilter = 'all' | 'missed' | 'inbound' | 'outbound';
let histItems: HistoryItem[] = [];
let histFilter: HistFilter = 'all';
let histLoaded = false;
const MISSED_SEEN_KEY = 'missedSeenAt';

const DIR_ICON: Record<HistoryItem['direction'], { svg: string; color: string; label: string }> = {
  missed: { color: 'var(--hangup)', label: 'Perdida', svg: '<path d="M15.75 3.75L18 6m0 0l2.25 2.25M18 6l2.25-2.25M18 6l-2.25 2.25m1.5 13.5c-8.284 0-15-6.716-15-15V4.5A2.25 2.25 0 014.5 2.25h1.372c.516 0 .966.351 1.091.852l1.106 4.423c.11.44-.054.902-.417 1.173l-1.293.97a1.062 1.062 0 00-.38 1.21 12.035 12.035 0 007.143 7.143c.441.162.928-.004 1.21-.38l.97-1.293a1.125 1.125 0 011.173-.417l4.423 1.106c.5.125.852.575.852 1.091V19.5a2.25 2.25 0 01-2.25 2.25h-2.25z"/>' },
  inbound: { color: '#1d4ed8', label: 'Recebida', svg: '<path d="M14.25 9.75v-4.5m0 4.5h4.5m-4.5 0l6-6m-3 18c-8.284 0-15-6.716-15-15V4.5A2.25 2.25 0 014.5 2.25h1.372c.516 0 .966.351 1.091.852l1.106 4.423c.11.44-.054.902-.417 1.173l-1.293.97a1.062 1.062 0 00-.38 1.21 12.035 12.035 0 007.143 7.143c.441.162.928-.004 1.21-.38l.97-1.293a1.125 1.125 0 011.173-.417l4.423 1.106c.5.125.852.575.852 1.091V19.5a2.25 2.25 0 01-2.25 2.25h-2.25z"/>' },
  outbound: { color: 'var(--call)', label: 'Realizada', svg: '<path d="M20.25 3.75v4.5m0-4.5h-4.5m4.5 0l-6 6m3 12c-8.284 0-15-6.716-15-15V4.5A2.25 2.25 0 014.5 2.25h1.372c.516 0 .966.351 1.091.852l1.106 4.423c.11.44-.054.902-.417 1.173l-1.293.97a1.062 1.062 0 00-.38 1.21 12.035 12.035 0 007.143 7.143c.441.162.928-.004 1.21-.38l.97-1.293a1.125 1.125 0 011.173-.417l4.423 1.106c.5.125.852.575.852 1.091V19.5a2.25 2.25 0 01-2.25 2.25h-2.25z"/>' },
};
const USER_PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 7.5v3m0 0v3m0-3h3m-3 0h-3m-2.25-4.125a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zM4 19.235v-.11a6.375 6.375 0 0112.75 0v.109A12.318 12.318 0 0110.374 21c-2.331 0-4.512-.645-6.374-1.766z"/></svg>';

const histMs = (ts: number) => (ts < 1e12 ? ts * 1000 : ts);
function dayLabel(ms: number): string {
  const d = new Date(ms); const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86_400_000);
  if (diff === 0) return 'Hoje';
  if (diff === 1) return 'Ontem';
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: diff > 300 ? 'numeric' : undefined });
}
function hourOf(ms: number): string {
  return new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}
/** Sem nome (ou o "nome" é o próprio número): número não salvo nos contatos. */
function isUnknown(it: HistoryItem): boolean {
  const nm = (it.name || '').trim();
  if (!nm) return true;
  const d = nm.replace(/\D/g, '');
  return d.length >= 6 && d === (it.number || '').replace(/\D/g, '');
}
function callNumber(n?: string): void {
  if (n) chrome.runtime.sendMessage({ target: 'background', type: 'CALL', number: n });
}
// Recentes: nomes salvos daqui (o PBX só conhece o nome na próxima ligação; até lá a
// linha já mostra o nome que o atendente acabou de cadastrar).
let lastHistory: HistoryItem[] = [];
const savedNames = new Map<string, string>();
const phoneKey = (n?: string): string => (n || '').replace(/\D/g, '').slice(-8);
/** Abre a folha de contato por cima, já com o telefone (vira "Editar" se o número já é contato). */
function addToContacts(number: string, name = ''): void {
  openContactForm(undefined, { name, phone: number.replace(/\D/g, '') });
}

function renderHistory(items: HistoryItem[]): void {
  histItems = items;
  lastHistory = items;
  histLoaded = true;
  void updateMissedBadge();
  const list = $('history-list');
  list.innerHTML = '';
  const missedN = items.filter((i) => i.direction === 'missed').length;
  $('hf-missed-n').textContent = missedN ? ` · ${missedN}` : '';
  const shown = histFilter === 'all' ? items : items.filter((i) => i.direction === histFilter);
  if (!shown.length) {
    list.innerHTML = `<div class="empty">${items.length ? 'Nenhuma chamada neste filtro.' : 'Sem chamadas recentes.'}</div>`;
    return;
  }
  let group: HTMLElement | null = null;
  let lastDay = '';
  for (const it of shown) {
    const ms = histMs(it.timestamp);
    const day = ms ? dayLabel(ms) : '';
    if (!group || day !== lastDay) {
      lastDay = day;
      const h = document.createElement('div'); h.className = 'hist-day'; h.textContent = day || 'Sem data';
      group = document.createElement('div'); group.className = 'hist-card';
      list.append(h, group);
    }
    const pbxName = !isUnknown(it) ? (it.name || '') : '';
    const localName = it.number ? savedNames.get(phoneKey(it.number)) : undefined;
    const knownName = pbxName || localName || '';
    const unknown = !knownName;
    const info = DIR_ICON[it.direction] ?? DIR_ICON.outbound;
    const row = document.createElement('div');
    row.className = 'hist-row' + (it.direction === 'missed' ? ' hist-row--missed' : '');

    const dir = document.createElement('span');
    dir.className = 'hist-dir';
    dir.style.color = info.color;
    dir.title = info.label;
    dir.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${info.svg}</svg>`;

    const main = document.createElement('div');
    main.className = 'hist-main';
    const name = document.createElement('div');
    name.className = 'hist-name';
    name.textContent = knownName || (it.number ? prettyNumber(it.number) : 'Desconhecido');
    const meta = document.createElement('div');
    meta.className = 'hist-meta';
    if (unknown && it.number) { const ns = document.createElement('b'); ns.textContent = 'Não salvo'; meta.append(ns, ' · '); }
    const dur = formatDur(it.talkDuration);
    meta.append([info.label, dur, ms ? hourOf(ms) : ''].filter(Boolean).join(' · '));
    if (knownName && it.number) meta.title = it.number;
    main.append(name, meta);
    row.append(dir, main);

    if (unknown && it.number) {
      const add = document.createElement('button');
      add.className = 'hist-add';
      add.innerHTML = USER_PLUS_SVG;
      add.title = 'Salvar como contato';
      add.setAttribute('aria-label', `Salvar ${prettyNumber(it.number)} como contato`);
      const number = it.number;
      add.addEventListener('click', () => addToContacts(number));
      row.append(add);
    }
    if (it.direction === 'missed') {
      const back = document.createElement('button');
      back.className = 'hist-back';
      back.title = 'Retornar a ligação';
      back.setAttribute('aria-label', `Retornar para ${name.textContent}`);
      back.innerHTML = `${PHONE_SVG}<span>Retornar</span>`;
      back.addEventListener('click', () => callNumber(it.number));
      row.append(back);
    } else {
      const call = document.createElement('button');
      call.className = 'hist-call';
      call.innerHTML = PHONE_SVG;
      call.title = 'Ligar';
      call.setAttribute('aria-label', `Ligar para ${name.textContent}`);
      call.addEventListener('click', () => callNumber(it.number));
      row.append(call);
    }
    group!.appendChild(row);
  }
}

/** Bolinha vermelha na aba Recentes: perdidas desde a última vez que a aba foi aberta. */
async function updateMissedBadge(): Promise<void> {
  const badge = $('tab-missed');
  // Com a aba aberta, tudo conta como visto.
  if (!$('view-historico').hidden) { badge.hidden = true; await chrome.storage.local.set({ [MISSED_SEEN_KEY]: Date.now() }); return; }
  const { [MISSED_SEEN_KEY]: seen = 0 } = await chrome.storage.local.get(MISSED_SEEN_KEY);
  const n = histItems.filter((i) => i.direction === 'missed' && histMs(i.timestamp) > (seen as number)).length;
  badge.textContent = n > 9 ? '9+' : String(n);
  badge.hidden = !n;
}

document.querySelectorAll<HTMLButtonElement>('.hist-chip').forEach((b) => {
  b.addEventListener('click', () => {
    histFilter = (b.dataset.hf as HistFilter) || 'all';
    document.querySelectorAll<HTMLButtonElement>('.hist-chip').forEach((x) => {
      const on = x === b; x.classList.toggle('active', on); x.setAttribute('aria-pressed', String(on));
    });
    renderHistory(histItems);
  });
});
async function loadHistory(): Promise<void> {
  const list = $('history-list');
  if (!histLoaded) list.innerHTML = skeleton(6);
  try {
    const items = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'GET_HISTORY' })) as
      | HistoryItem[]
      | undefined;
    renderHistory(items ?? []);
  } catch {
    if (!histLoaded) list.innerHTML = '<div class="empty">Conecte o ramal para ver as chamadas recentes.</div>';
  }
}
// Carrega em silêncio logo ao abrir, para a bolinha de perdidas aparecer na aba.
setTimeout(() => { if (!histLoaded) void loadHistory(); }, 1200);

document.querySelectorAll('.tab').forEach((t) => {
  t.addEventListener('click', () => showView((t as HTMLElement).dataset.tab as ViewName));
});
$('settings-btn').addEventListener('click', () => {
  const settingsOpen = !$('view-settings').hidden;
  showView(settingsOpen ? 'teclado' : 'settings');
});

// ---------- Status de registro ----------
let lastRegStatus: RegStatus = 'idle';
let lastRegDetail: string | undefined;

function renderStatus(status: RegStatus, detail?: string): void {
  lastRegStatus = status;
  lastRegDetail = detail;
  appbarTitle.textContent = extensionNumber;
  $('pres-ext').textContent = extensionNumber ? ` · Ramal ${extensionNumber}` : '';
  renderPresence();
  // Detalhe longo (motivo da falha, "abra o Comunic Chat"…) vai para a faixa abaixo do cabeçalho.
  const note = status === 'registered' ? '' : (detail || (status === 'idle' ? 'Abra o Comunic Chat para conectar o ramal' : ''));
  statusBannerText.textContent = note;
  statusBanner.hidden = !note;
  statusBanner.classList.toggle('banner--error', status === 'failed');
  statusBanner.classList.toggle('banner--warn', status === 'connecting');
  statusBanner.classList.toggle('banner--info', status === 'idle');
  callBtn.disabled = status !== 'registered';
}

// Durante a chamada o status vira Ocupado (vermelho) sozinho; ao desligar volta ao anterior.
function setHeaderForCall(state: CallState): void {
  curCall = state;
  if (!state.active) {
    renderStatus(lastRegStatus, lastRegDetail);
    return;
  }
  renderPresence();
  statusBanner.hidden = true;
}

// ---------- Status do ramal (pílula do cabeçalho + menu) ----------
let presence: PresenceState = { ...DEFAULT_PRESENCE };
let curCall: CallState = { active: false };
let presBusy = false;
let pausePicking = false;
const presenceBtn = $<HTMLButtonElement>('presence-btn');
const presenceMenu = $('presence-menu');
const presMsg = $('pres-msg');
const CHECK_SVG = '<svg class="pres-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12.75l6 6 9-13.5"/></svg>';

function presenceView(): PresenceView {
  return effectivePresence(lastRegStatus, curCall, presence);
}

function renderPresence(): void {
  const view = presenceView();
  let label = PRESENCE_LABEL[view];
  if (view === 'paused' && presence.reasonLabel) label += ` · ${presence.reasonLabel}`;
  if (view === 'offline' && lastRegStatus === 'failed') label = 'Falha';
  statusDot.className = `dot dot--${view}`;
  statusSub.textContent = label;
  presenceBtn.className = `status-pill pres--${view}`;
  presenceBtn.title = `Status: ${label}. Clique para alterar.`;
  if (!presenceMenu.hidden) renderPresenceMenu();
}

function pauseReasons(): { code?: string; label: string }[] {
  const pbx = myQueues?.pauseReasons ?? [];
  // Com motivos cadastrados no PBX, usa os dele (o código vai para a fila); senão, rótulos simples.
  return pbx.length ? pbx.map((r) => ({ code: r.code, label: r.reason })) : DEFAULT_PAUSE_REASONS.map((label) => ({ label }));
}

function renderPresenceMenu(): void {
  const box = $('pres-options');
  box.innerHTML = '';
  const canPick = !presence.loggedOut;
  for (const o of MANUAL_OPTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pres-opt';
    b.setAttribute('role', 'menuitemradio');
    const checked = canPick && presence.manual === o.value;
    b.setAttribute('aria-checked', String(checked));
    b.disabled = !canPick || presBusy;
    const dot = document.createElement('span'); dot.className = `dot dot--${o.value}`;
    const txt = document.createElement('span'); txt.className = 'pres-txt';
    const t = document.createElement('b'); t.textContent = o.label;
    const h = document.createElement('small');
    h.textContent = o.value === 'paused' && presence.manual === 'paused' && presence.reasonLabel ? `Motivo: ${presence.reasonLabel}` : o.hint;
    txt.append(t, h);
    b.append(dot, txt);
    if (checked) b.insertAdjacentHTML('beforeend', CHECK_SVG);
    b.addEventListener('click', () => {
      if (o.value === 'paused') { pausePicking = !pausePicking; renderPresenceMenu(); return; }
      pausePicking = false;
      void setPresence(o.value);
    });
    box.appendChild(b);
  }
  // Motivos da pausa: aparecem ao tocar em "Em pausa"; escolher um aplica.
  const reasons = $('pres-reasons');
  reasons.hidden = !(pausePicking && canPick);
  reasons.innerHTML = '';
  if (!reasons.hidden) {
    const chip = (label: string, code?: string) => {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'pres-chip' + (presence.manual === 'paused' && (presence.reasonLabel ?? 'Sem motivo') === label ? ' sel' : '');
      c.textContent = label;
      c.disabled = presBusy;
      c.addEventListener('click', () => { pausePicking = false; void setPresence('paused', code, label === 'Sem motivo' ? undefined : label); });
      reasons.appendChild(c);
    };
    for (const r of pauseReasons()) chip(r.label, r.code);
    chip('Sem motivo');
  }
  const out = $('pres-logout');
  out.classList.toggle('login', presence.loggedOut);
  $('pres-logout-label').textContent = presence.loggedOut ? 'Entrar no ramal' : 'Sair do ramal';
  (out as HTMLButtonElement).disabled = presBusy || (!presence.loggedOut && curCall.active);
  out.title = !presence.loggedOut && curCall.active ? 'Termine a ligação para sair do ramal' : '';
}

function openPresenceMenu(open: boolean): void {
  presenceMenu.hidden = !open;
  presenceBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    pausePicking = false;
    presMsg.hidden = true;
    renderPresenceMenu();
    // Motivos de pausa vêm das filas; carrega se ainda não veio.
    if (!myQueues) void loadQueues().then(() => { if (!presenceMenu.hidden) renderPresenceMenu(); });
    presenceMenu.querySelector<HTMLButtonElement>('.pres-opt:not(:disabled), .pres-logout')?.focus();
  }
}

function showPresMsg(text: string): void {
  presMsg.textContent = text;
  presMsg.hidden = !text;
}

async function setPresence(manual: ManualPresence, reason?: string, reasonLabel?: string): Promise<void> {
  if (presBusy) return;
  presBusy = true;
  // Mostra na hora; o background confirma (e pausa/retoma as filas).
  presence = { ...presence, manual, reason: manual === 'paused' ? reason : undefined, reasonLabel: manual === 'paused' ? reasonLabel : undefined };
  renderPresence();
  const r = (await chrome.runtime.sendMessage({ target: 'background', type: 'SET_PRESENCE', manual, reason, reasonLabel }).catch(() => null)) as
    { ok?: boolean; errors?: string[] } | null;
  presBusy = false;
  const err = !r ? 'Não consegui mudar o status.' : (r.errors ?? []).join(' · ');
  if (err) { openPresenceMenu(true); showPresMsg(err); }
  else openPresenceMenu(false);
  renderPresence();
  void loadQueues();
}

presenceBtn.addEventListener('click', (e) => { e.stopPropagation(); openPresenceMenu(presenceMenu.hidden); });
presenceMenu.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => { if (!presenceMenu.hidden) openPresenceMenu(false); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !presenceMenu.hidden) { openPresenceMenu(false); presenceBtn.focus(); }
});
$('pres-logout').addEventListener('click', async () => {
  if (presBusy) return;
  presBusy = true;
  renderPresenceMenu();
  const type = presence.loggedOut ? 'EXTENSION_LOGIN' : 'EXTENSION_LOGOUT';
  const r = (await chrome.runtime.sendMessage({ target: 'background', type }).catch(() => null)) as { ok?: boolean; error?: string } | null;
  presBusy = false;
  if (!r?.ok) { showPresMsg(r?.error || 'Não deu certo. Tente de novo.'); renderPresenceMenu(); return; }
  openPresenceMenu(false);
});

// ---------- Cronômetro / avatar ----------
function formatElapsed(startMs: number): string {
  const total = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  const m = Math.floor(total / 60).toString().padStart(2, '0');
  const s = (total % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}
function stopTimer(): void {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = undefined; }
}
function initial(text?: string): string {
  const t = (text || '').trim();
  return t ? t[0].toUpperCase() : '?';
}

// ---------- Telas de chamada ----------
function renderCall(state: CallState): void {
  dzOnCall(state);
  trackCrmCall(state);
  autoCloseWindow(state);
  setHeaderForCall(state);
  if (state.active) dialerMsg.textContent = '';

  const active = state.active;
  const incoming = !!(active && state.direction === 'inbound'
    && (state.callStatus === 'ringing' || state.isRing));
  const transferring = !!state.transferring;

  incomingView.hidden = !incoming;
  incallView.hidden = !active || incoming;
  document.body.classList.toggle('in-call', active);

  const who = dzWho(state) || state.name || state.number || 'Desconhecido';
  dzLabel(state);

  if (incoming) {
    incNumber.textContent = who;
    incAvatar.textContent = initial(who);
  }

  // Alterna entre controles normais e o modo de consulta (transferência assistida).
  $('ctrl-grid').hidden = transferring;
  $('incall-actions').hidden = transferring;
  $('consult-actions').hidden = !transferring;
  if (transferring) { dtmfPad.hidden = true; transferPanel.hidden = true; }

  if (active && !incoming) {
    if (transferring) {
      icNumber.textContent = state.transferTarget || who;
      icAvatar.textContent = initial(state.transferTarget || who);
      icStatus.textContent = 'Consultando…';
      stopTimer();
      icTimer.textContent = '';
    } else {
      icNumber.textContent = who;
      icAvatar.textContent = initial(who);
      icStatus.textContent = CALL_LABEL[state.callStatus ?? ''] ?? '';

      muteLabel.textContent = state.isMute ? 'Ativar' : 'Mudo';
      muteBtn.classList.toggle('active', !!state.isMute);
      holdLabel.textContent = state.isHold ? 'Retomar' : 'Espera';
      holdBtn.classList.toggle('active', !!state.isHold);

      // Transferir só depois que a outra ponta atende.
      const answered = state.callStatus === 'talking';
      transferBtn.disabled = !answered;
      transferBtn.title = answered ? 'Transferir' : 'Disponível quando a chamada for atendida';
      if (!answered && !transferPanel.hidden) closeTransfer();

      stopTimer();
      if (state.callStatus === 'talking' && state.callStartTime) {
        const start = state.callStartTime;
        icTimer.textContent = formatElapsed(start);
        timerInterval = setInterval(() => { icTimer.textContent = formatElapsed(start); }, 1000) as unknown as number;
      } else {
        icTimer.textContent = '';
      }
    }
  } else if (!active) {
    stopTimer();
    dtmfPad.hidden = true;
    transferPanel.hidden = true;
  }
}

// ---------- Mensageria ----------
function action(a: CallAction, digit?: string, arg?: string): void {
  chrome.runtime.sendMessage({ target: 'background', type: 'CALL_ACTION', action: a, digit, arg });
}

// ---------- Teclado ----------
/** Número longo encolhe a fonte para caber na linha (28px → 18px). */
function fitDial(): void {
  const n = dialInput.value.length;
  dialInput.style.fontSize = n <= 11 ? '' : n <= 14 ? '20px' : n <= 17 ? '17px' : '15px';
}
/** O número "pula" de leve a cada dígito. */
function bumpDial(): void {
  dialInput.classList.remove('bump');
  void dialInput.offsetWidth;
  dialInput.classList.add('bump');
}
dialInput.addEventListener('input', fitDial);

document.querySelectorAll('.key').forEach((k) => {
  k.addEventListener('pointerdown', (e) => e.preventDefault()); // mantém o foco (e o cursor) no número
  k.addEventListener('click', () => {
    const digit = (k as HTMLElement).dataset.k ?? '';
    if (!incallView.hidden) {
      action('dtmf', digit); // em chamada, o teclado manda DTMF
    } else {
      dialInput.value += digit;
      bumpDial();
      syncBackspace();
    }
  });
});
// ---------- Apagar ----------
// Clique: apaga o último dígito. Segurar (600 ms): limpa o número inteiro.
const HOLD_MS = 600;

/** Liga um botão de apagar a um campo e devolve a função que atualiza sua visibilidade. */
function wireBackspace(btn: HTMLButtonElement, input: HTMLInputElement): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heldLong = false;
  const sync = () => btn.classList.toggle('is-empty', input.value.length === 0);
  const cancel = () => { if (timer) clearTimeout(timer); timer = undefined; };
  // Avisa quem escuta o campo (ex.: a busca da transferência), como se tivesse digitado.
  const changed = () => input.dispatchEvent(new Event('input'));
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault(); // não tira o foco do campo
    heldLong = false;
    cancel();
    timer = setTimeout(() => { heldLong = true; timer = undefined; input.value = ''; changed(); }, HOLD_MS);
  });
  btn.addEventListener('pointerup', () => {
    cancel();
    if (!heldLong) { input.value = input.value.slice(0, -1); changed(); }
  });
  btn.addEventListener('pointerleave', cancel);
  btn.addEventListener('pointercancel', cancel);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  input.addEventListener('input', sync);
  sync();
  return sync;
}
const syncBackspaceRaw = wireBackspace($<HTMLButtonElement>('backspace-btn'), dialInput);
const syncBackspace = (): void => { syncBackspaceRaw(); scheduleMatch(); fitDial(); };
$('backspace-btn').addEventListener('pointerup', () => setTimeout(scheduleMatch, 0));

// Contato reconhecido abaixo do número (busca nos contatos do Comunic Chat).
const dialMatch = $<HTMLButtonElement>('dial-match');
let matchTimer: number | undefined;
let matchSeq = 0;
function scheduleMatch(): void {
  if (matchTimer) clearTimeout(matchTimer);
  const digits = dialInput.value.replace(/\D/g, '');
  if (digits.length < 8) { dialMatch.hidden = true; return; }
  matchTimer = setTimeout(async () => {
    const seq = ++matchSeq;
    const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'CONTACTS_SEARCH', query: digits }).catch(() => null)) as
      | { items?: Contact[] } | null;
    if (seq !== matchSeq) return;
    const hit = (resp?.items ?? []).find((c) => contactNumber(c).endsWith(digits.slice(-8)));
    if (!hit) { dialMatch.hidden = true; return; }
    dialMatch.innerHTML = '';
    const av = document.createElement('span'); av.className = 'dm-av'; av.textContent = initial(hit.name);
    const nm = document.createElement('span'); nm.className = 'dm-name'; nm.textContent = hit.name || 'Contato';
    dialMatch.append(av, nm);
    dialMatch.title = `Contato: ${hit.name}`;
    dialMatch.hidden = false;
  }, 400) as unknown as number;
}
dialInput.addEventListener('input', scheduleMatch);
dialMatch.addEventListener('click', () => { if (!callBtn.disabled) callBtn.click(); });

$('paste-btn').addEventListener('click', async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    const clean = text.replace(/[^\d*#+]/g, '');
    if (!clean) { dialerMsg.textContent = 'Nada para colar.'; return; }
    dialInput.value = clean;
    dialerMsg.textContent = '';
    syncBackspace();
  } catch {
    dialInput.focus();
    dialerMsg.textContent = 'Use Ctrl+V para colar o número.';
  }
});

// Rediscagem: Ligar com o campo vazio traz o último número discado (não liga ainda);
// o segundo toque liga. Sem registro guardado, usa a última chamada realizada dos Recentes.
async function redial(): Promise<void> {
  const { lastDialed } = (await chrome.storage.local.get('lastDialed')) as { lastDialed?: string };
  const last = lastDialed || histItems.find((i) => i.direction === 'outbound' && i.number)?.number || '';
  if (!last) { dialerMsg.textContent = 'Nenhum número discado ainda.'; return; }
  dialInput.value = last;
  dialInput.focus();
  bumpDial();
  syncBackspace();
  dialerMsg.textContent = '';
}

callBtn.addEventListener('click', () => {
  const number = dialInput.value.trim();
  if (!number) { void redial(); return; }
  dialerMsg.textContent = '';
  chrome.runtime.sendMessage({ target: 'background', type: 'CALL', number });
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (!/^[0-9*#+]$/.test(e.key) && e.key !== 'Backspace') return;
  if (document.body.classList.contains('in-call')) {
    if (!dtmfPad.hidden && e.key !== 'Backspace' && e.key !== '+') { e.preventDefault(); action('dtmf', e.key); }
    return;
  }
  if ($('view-teclado').hidden) return;
  e.preventDefault();
  dialInput.value = e.key === 'Backspace' ? dialInput.value.slice(0, -1) : dialInput.value + e.key;
  if (e.key !== 'Backspace') bumpDial();
  dialInput.focus();
  syncBackspace();
});

// ENTER no teclado liga (com o foco no campo ou numa tecla do teclado).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if ($('view-teclado').hidden || document.body.classList.contains('in-call')) return;
  const t = e.target as HTMLElement | null;
  if (t && t !== dialInput && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
  e.preventDefault(); // evita que o Enter "clique" a tecla focada e acrescente um dígito
  if (!dialInput.value.trim()) { if (!callBtn.disabled) void redial(); return; }
  if (callBtn.disabled) { dialerMsg.textContent = 'Ramal não conectado.'; return; }
  callBtn.click();
});

// ---------- Controles da chamada ----------
$('answer-btn').addEventListener('click', () => action('answer'));
$('reject-btn').addEventListener('click', () => action('reject'));
$('hangup-btn').addEventListener('click', () => action('hangup'));
muteBtn.addEventListener('click', () => action(muteBtn.classList.contains('active') ? 'unmute' : 'mute'));
holdBtn.addEventListener('click', () => action(holdBtn.classList.contains('active') ? 'unhold' : 'hold'));
const transferPanel = $('transfer-panel');
const transferInput = $<HTMLInputElement>('transfer-input');

dtmfBtn.addEventListener('click', () => {
  transferPanel.hidden = true;
  dtmfPad.hidden = !dtmfPad.hidden;
  if (!dtmfPad.hidden) dtmfPad.scrollIntoView({ block: 'nearest' });
});
const syncXferBackspace = wireBackspace($<HTMLButtonElement>('transfer-backspace'), transferInput);
function closeTransfer(): void {
  transferInput.value = '';
  syncXferBackspace();
  setXferMode('pad');
  transferPanel.hidden = true;
}

// ----- Diretório de ramais (aba "Ramais" da transferência) -----
type DirItem = { extension: string; name: string; me?: boolean; status?: 'online' | 'offline'; mode?: ExtMode | null };
const transferDir = $('transfer-dir');
let directory: DirItem[] | null = null;
let directoryError = '';
let xferMode: 'pad' | 'dir' = 'pad';

function setXferMode(mode: 'pad' | 'dir'): void {
  xferMode = mode;
  document.querySelectorAll<HTMLElement>('.seg-btn[data-xmode]').forEach((b) => b.classList.toggle('active', b.dataset.xmode === mode));
  $('transfer-pad').hidden = mode !== 'pad';
  transferDir.hidden = mode !== 'dir';
  renderSearch();
}
document.querySelectorAll<HTMLElement>('.seg-btn[data-xmode]').forEach((b) =>
  b.addEventListener('click', () => { setXferMode(b.dataset.xmode as 'pad' | 'dir'); transferInput.focus(); }),
);

async function loadDirectory(): Promise<void> {
  directoryError = '';
  const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'DIRECTORY' }).catch(() => null)) as
    { items?: DirItem[]; error?: string } | null;
  if (resp?.items) directory = resp.items.filter((i) => !i.me);
  else directoryError = resp?.error || 'Não consegui carregar os ramais.';
  renderSearch();
}

function norm(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Busca por nome (sem acento/maiúscula) ou por número (só os dígitos), usada nas duas abas. */
function searchDirectory(raw: string): DirItem[] {
  if (!directory) return [];
  const v = raw.trim();
  if (!v) return directory;
  const q = norm(v);
  const digits = v.replace(/\D/g, '');
  const hits = directory.filter((d) =>
    norm(d.name).includes(q) || (digits !== '' && d.extension.includes(digits)) || d.extension.includes(v));
  // Quem começa com o que foi digitado vem primeiro.
  const starts = (d: DirItem) => (d.extension.startsWith(digits || '\u0000') || norm(d.name).startsWith(q) ? 0 : 1);
  return hits.sort((a, b) => starts(a) - starts(b));
}

function pickExtension(ext: string): void {
  transferInput.value = ext;
  syncXferBackspace();
  renderSearch();
}

function renderDirectory(): void {
  transferDir.innerHTML = '';
  const empty = (t: string) => { const p = document.createElement('div'); p.className = 'dir-empty'; p.textContent = t; transferDir.appendChild(p); };
  if (!directory) { empty(directoryError || 'Carregando ramais…'); return; }
  const list = searchDirectory(transferInput.value);
  if (!list.length) { empty(directory.length ? 'Nenhum ramal encontrado.' : 'Nenhum outro ramal na empresa.'); return; }
  for (const d of list) {
    const b = document.createElement('button');
    b.className = 'dir-row' + (transferInput.value.trim() === d.extension ? ' sel' : '');
    const av = document.createElement('span'); av.className = 'dir-av'; av.textContent = initial(d.name);
    const nm = document.createElement('span'); nm.className = 'dir-name'; nm.textContent = d.name;
    const ex = document.createElement('span'); ex.className = 'dir-ext'; ex.textContent = d.extension;
    // Cor do status do colega (Disponível, Ocupado, Ausente/Pausa, Desconectado).
    if (d.status) {
      const dot = document.createElement('span');
      dot.className = `dot dot--${extView(d)}`;
      dot.title = PRESENCE_LABEL[extView(d)];
      av.appendChild(dot);
    }
    b.append(av, nm, ex);
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => pickExtension(d.extension));
    transferDir.appendChild(b);
  }
}

/** Aba Teclado: resultados em linha, acima do teclado (o teclado continua à mão). */
const transferSugg = $('transfer-sugg');
function renderSuggestions(): void {
  const v = transferInput.value.trim();
  const list = v && directory ? searchDirectory(v) : [];
  // Já é exatamente um ramal escolhido? Não precisa sugerir.
  const exact = list.length === 1 && list[0].extension === v;
  transferSugg.hidden = xferMode !== 'pad' || !v || exact || (!!directory && !list.length && /^[0-9*#+]+$/.test(v));
  if (transferSugg.hidden) return;
  transferSugg.innerHTML = '';
  if (!list.length) {
    const p = document.createElement('span'); p.className = 'sugg-empty'; p.textContent = directory ? 'Nenhum ramal encontrado' : 'Carregando ramais…';
    transferSugg.appendChild(p);
    return;
  }
  for (const d of list.slice(0, 8)) {
    const b = document.createElement('button');
    b.className = 'sugg-chip';
    b.title = `${d.name} · ${d.extension}`;
    const nm = document.createElement('span'); nm.className = 'sugg-name'; nm.textContent = d.name;
    const ex = document.createElement('span'); ex.className = 'sugg-ext'; ex.textContent = d.extension;
    b.append(nm, ex);
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => pickExtension(d.extension));
    transferSugg.appendChild(b);
  }
}

function renderSearch(): void {
  if (xferMode === 'dir') renderDirectory();
  renderSuggestions();
}

// Nome ou número: filtra nas duas abas (Teclado mostra os resultados acima do teclado).
transferInput.addEventListener('input', renderSearch);
transferBtn.addEventListener('click', () => {
  if (transferBtn.disabled) return;
  dtmfPad.hidden = true;
  if (!transferPanel.hidden) { closeTransfer(); return; }
  transferPanel.hidden = false;
  setXferMode('pad');
  transferInput.focus();
  loadDirectory(); // atualiza a lista a cada abertura
});
$('transfer-cancel').addEventListener('click', closeTransfer);
transferInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('transfer-do').click(); });

// Teclado da transferência: mesmo layout do teclado inicial (dígitos + letras).
const PAD: [string, string][] = [
  ['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
  ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', ''],
];
const transferPad = $('transfer-pad');
for (const [d, letters] of PAD) {
  const b = document.createElement('button');
  b.className = 'key';
  b.innerHTML = `<b>${d}</b><s>${letters}</s>`;
  b.addEventListener('pointerdown', (e) => e.preventDefault()); // mantém o foco no campo
  b.addEventListener('click', () => { transferInput.value += d; syncXferBackspace(); renderSearch(); });
  transferPad.appendChild(b);
}
/** Destino da transferência: número digitado, ou o ramal do único nome que bate com a busca. */
function transferDest(): string {
  const v = transferInput.value.trim();
  if (!v) return v;
  if (looksLikeNumber(v)) return toPbxNumber(v); // "(21) 96659-4000" → 21966594000
  const hits = searchDirectory(v);
  if (hits.length === 1) return hits[0].extension;
  renderSearch(); // vários (ou nenhum): os resultados ficam à vista para escolher
  return '';
}
$('transfer-do').addEventListener('click', () => {
  const dest = transferDest();
  if (!dest) return;
  action('blindTransfer', undefined, dest);
  closeTransfer();
});
$('consult-btn').addEventListener('click', () => {
  const dest = transferDest();
  if (!dest) return;
  action('consult', undefined, dest);
  closeTransfer();
});
$('complete-transfer-btn').addEventListener('click', () => action('completeTransfer'));
$('cancel-transfer-btn').addEventListener('click', () => action('cancelTransfer'));

for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#']) {
  const b = document.createElement('button');
  b.textContent = d;
  b.addEventListener('click', () => action('dtmf', d));
  dtmfPad.appendChild(b);
}

// ---------- Ajustes ----------
// Conectividade (backend/PBX) vem do build; aqui só o ramal atual, para o cabeçalho.
async function loadSettings(): Promise<void> {
  const s = await chrome.storage.local.get(['extension']);
  extensionNumber = s.extension ?? '';
}

// ----- Áudio -----
const audMic = $<HTMLSelectElement>('aud-mic');
const audSpeaker = $<HTMLSelectElement>('aud-speaker');
const audRing = $<HTMLSelectElement>('aud-ring');
const audVol = $<HTMLInputElement>('aud-vol');
const audVolVal = $('aud-vol-val');
const audRingOn = $<HTMLInputElement>('aud-ring-on');
const audTone = $<HTMLSelectElement>('aud-tone');
audTone.innerHTML = RINGTONES.map((t) => `<option value="${t.id}">${t.label}</option>`).join('');
let audioCfg: AudioSettings = { ...DEFAULT_AUDIO };

async function loadAudioCfg(): Promise<void> {
  const { audio } = await chrome.storage.local.get('audio');
  audioCfg = { ...DEFAULT_AUDIO, ...(audio ?? {}) };
}
/** Grava e o background repassa ao offscreen (vale na hora). */
function saveAudio(patch: Partial<AudioSettings>): Promise<void> {
  audioCfg = { ...audioCfg, ...patch };
  return chrome.storage.local.set({ audio: audioCfg });
}

function fillSelect(sel: HTMLSelectElement, list: MediaDeviceInfo[], current: string, noun: string): void {
  sel.innerHTML = '';
  const add = (value: string, text: string) => { const o = document.createElement('option'); o.value = value; o.textContent = text; sel.appendChild(o); };
  add('', 'Padrão do sistema');
  // "default"/"communications" são apelidos do Chrome para o padrão: não repetir.
  const real = list.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  real.forEach((d, i) => add(d.deviceId, d.label || `${noun} ${i + 1}`));
  if (current && !real.some((d) => d.deviceId === current)) add(current, 'Desconectado · usando o padrão');
  sel.value = current;
}

async function fillDevices(): Promise<void> {
  let devices: MediaDeviceInfo[] = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { /* */ }
  // Sem permissão de microfone o Chrome esconde os nomes dos dispositivos.
  $('mic-perm').hidden = devices.some((d) => d.label);
  const outputs = devices.filter((d) => d.kind === 'audiooutput');
  fillSelect(audMic, devices.filter((d) => d.kind === 'audioinput'), audioCfg.micId, 'Microfone');
  fillSelect(audSpeaker, outputs, audioCfg.speakerId, 'Saída');
  fillSelect(audRing, outputs, audioCfg.ringId, 'Saída');
  // Alguns sistemas não expõem saídas (ex.: Linux sem PipeWire): só o padrão.
  audSpeaker.disabled = audRing.disabled = outputs.length === 0;
}

async function openAudioSettings(): Promise<void> {
  await loadAudioCfg();
  audVol.value = String(audioCfg.ringVolume);
  audVolVal.textContent = `${audioCfg.ringVolume}%`;
  audRingOn.checked = audioCfg.ringEnabled;
  audTone.value = audioCfg.ringTone;
  await fillDevices();
}

navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!$('view-settings').hidden) fillDevices(); });
audMic.addEventListener('change', () => { saveAudio({ micId: audMic.value }); if (micTest) { stopMicTest(); startMicTest(); } });
audSpeaker.addEventListener('change', () => saveAudio({ speakerId: audSpeaker.value }));
audRing.addEventListener('change', () => saveAudio({ ringId: audRing.value }));
audVol.addEventListener('input', () => { audVolVal.textContent = `${audVol.value}%`; });
audVol.addEventListener('change', () => saveAudio({ ringVolume: Number(audVol.value) }));
audRingOn.addEventListener('change', () => saveAudio({ ringEnabled: audRingOn.checked }));
const testRing = async () => {
  await saveAudio({ ringVolume: Number(audVol.value), ringTone: audTone.value as RingTone }); // testa com o que está na tela
  chrome.runtime.sendMessage({ target: 'background', type: 'TEST_SOUND', kind: 'ring' });
};
audTone.addEventListener('change', testRing); // escolheu, já ouve
$('test-tone').addEventListener('click', testRing);
$('test-speaker').addEventListener('click', () => chrome.runtime.sendMessage({ target: 'background', type: 'TEST_SOUND', kind: 'speaker' }));
$('test-ring').addEventListener('click', async () => {
  await saveAudio({ ringVolume: Number(audVol.value) }); // testa com o volume que está na tela
  chrome.runtime.sendMessage({ target: 'background', type: 'TEST_SOUND', kind: 'ring' });
});
// O popup não consegue exibir o pedido de permissão: abre a janela da extensão.
$('mic-perm-btn').addEventListener('click', () => chrome.runtime.sendMessage({ target: 'background', type: 'REQUEST_MIC' }));

// Medidor do microfone (8 s ou até clicar de novo).
let micTest: { stream: MediaStream; ctx: AudioContext; raf: number; timer: number } | null = null;
const micLevel = $('mic-level');
const testMicBtn = $<HTMLButtonElement>('test-mic');

function stopMicTest(): void {
  if (!micTest) return;
  cancelAnimationFrame(micTest.raf);
  clearTimeout(micTest.timer);
  micTest.stream.getTracks().forEach((t) => t.stop());
  micTest.ctx.close().catch(() => { /* */ });
  micTest = null;
  micLevel.style.width = '0';
  testMicBtn.textContent = 'Testar microfone';
}

async function startMicTest(): Promise<void> {
  let stream: MediaStream;
  try {
    const id = audioCfg.micId;
    stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { ideal: id } } : true });
  } catch {
    $('mic-perm').hidden = false;
    return;
  }
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const tick = () => {
    analyser.getByteTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
    micLevel.style.width = `${Math.min(100, (peak / 128) * 160)}%`;
    if (micTest) micTest.raf = requestAnimationFrame(tick);
  };
  micTest = { stream, ctx, raf: requestAnimationFrame(tick), timer: setTimeout(stopMicTest, 8000) as unknown as number };
  testMicBtn.textContent = 'Parar teste';
  fillDevices(); // com a permissão, os nomes dos dispositivos aparecem
}
testMicBtn.addEventListener('click', () => (micTest ? stopMicTest() : startMicTest()));

// ---------- Eventos do background ----------
chrome.runtime.onMessage.addListener((raw: AnyMessage) => {
  if (raw.target !== 'popup') return;
  if (raw.type === 'STATUS') {
    renderStatus(raw.status, raw.detail);
  } else if (raw.type === 'PRESENCE') {
    presence = raw.presence;
    renderPresence();
  } else if (raw.type === 'CALL_STATE') {
    renderCall(raw.state);
  } else if (raw.type === 'SHOW_CALL') {
    // Já estava aberto: sai dos Ajustes (que escondem a barra) e a tela da chamada aparece por cima.
    if (document.body.classList.contains('settings-open')) showView('teclado');
  } else if (raw.type === 'CALL_EVENT') {
    // Só erros aparecem pro usuário; o andamento já está no cabeçalho e na tela de chamada.
    if (raw.event === 'error') dialerMsg.textContent = String(raw.call?.state ?? 'Falha na chamada');
  }
});

// ---------- Contatos ----------
const ctSearch = $<HTMLInputElement>('ct-search');
const ctList = $('ct-list');
const ctForm = $('ct-form');
const ctFormTitle = $('ct-form-title');
const ctName = $<HTMLInputElement>('ct-name');
const ctPhone = $<HTMLInputElement>('ct-phone');
const ctEmail = $<HTMLInputElement>('ct-email');
const ctMsg = $('ct-msg');
const ctNote = $('ct-note');
const ctAvatar = $('ct-avatar');
const ctHeroName = $('ct-hero-name');
function refreshSheetHero(): void {
  const nm = ctName.value.trim();
  paintAvatar(ctAvatar, nm, nm);
  ctHeroName.textContent = nm || (ctEditId ? 'Sem nome' : 'Novo contato');
  $('ct-hero-sub').textContent = ctEditId ? 'Contato do Comunic Chat' : 'Será salvo nos contatos do Comunic Chat';
}
function setSheetNote(text: string): void { ctNote.textContent = text; ctNote.hidden = !text; }
let ctEditId: string | undefined;
let ctOpenSeq = 0; // descarta a busca de duplicado se a folha foi fechada/reaberta no meio
let ctSearchTimer: number | undefined;

// ----- Ramais da organização (aba Contatos → Ramais) -----
type ExtMode = 'available' | 'busy' | 'away' | 'paused';
type ExtItem = { extension: string; name: string; me?: boolean; status?: 'online' | 'offline'; mode?: ExtMode | null };
/** Status de um colega: cinza se desconectado; senão a cor do status dele. */
function extView(e: { status?: 'online' | 'offline'; mode?: ExtMode | null }): PresenceView {
  return e.status === 'online' ? (e.mode ?? 'available') : 'offline';
}
const extList = $('ext-list');
let cMode: 'contatos' | 'ramais' = 'contatos';
let extItems: ExtItem[] | null = null;
let extError = '';

function setCMode(mode: 'contatos' | 'ramais'): void {
  cMode = mode;
  document.querySelectorAll<HTMLElement>('.ct-mode').forEach((b) => b.classList.toggle('active', b.dataset.cmode === mode));
  ctList.hidden = mode !== 'contatos';
  extList.hidden = mode !== 'ramais';
  $('ct-new').hidden = mode !== 'contatos';
  closeContactForm();
  ctSearch.value = '';
  ctSearch.placeholder = mode === 'ramais' ? 'Buscar nome ou ramal…' : 'Buscar contato…';
  if (mode === 'ramais') loadExtensions(); else loadContacts();
}
document.querySelectorAll<HTMLElement>('.ct-mode').forEach((b) =>
  b.addEventListener('click', () => setCMode(b.dataset.cmode as 'contatos' | 'ramais')),
);

async function loadExtensions(): Promise<void> {
  if (!extItems) extList.innerHTML = skeleton(6);
  const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'DIRECTORY' }).catch(() => null)) as
    { items?: ExtItem[]; error?: string } | null;
  if (resp?.items) { extItems = resp.items; extError = ''; }
  else extError = resp?.error || 'Não consegui carregar os ramais.';
  renderExtensions();
}

function renderExtensions(): void {
  extList.innerHTML = '';
  const empty = (t: string) => { const d = document.createElement('div'); d.className = 'empty'; d.textContent = t; extList.appendChild(d); };
  if (!extItems) { empty(extError || 'Carregando ramais…'); return; }
  const q = norm(ctSearch.value.trim());
  const list = q ? extItems.filter((e) => norm(e.name).includes(q) || e.extension.includes(q)) : extItems;
  if (!list.length) { empty(extItems.length ? 'Nenhum ramal encontrado.' : 'Nenhum ramal vinculado na empresa.'); return; }
  for (const e of list) {
    const row = document.createElement('div'); row.className = 'ct-row';
    const av = document.createElement('span'); av.className = 'ext-av'; paintAvatar(av, e.name, e.name);
    if (e.status) {
      const dot = document.createElement('span');
      dot.className = `dot dot--${extView(e)}`;
      av.appendChild(dot);
    }
    const main = document.createElement('div'); main.className = 'ct-main';
    const nm = document.createElement('div'); nm.className = 'ct-name'; nm.textContent = e.name;
    if (e.me) { const you = document.createElement('span'); you.className = 'ct-you'; you.textContent = 'você'; nm.appendChild(you); }
    const meta = document.createElement('div'); meta.className = 'ct-meta';
    const st = e.status ? ` · ${PRESENCE_LABEL[extView(e)]}` : '';
    meta.innerHTML = '';
    const num = document.createElement('span'); num.className = 'ext-num'; num.textContent = `Ramal ${e.extension}`;
    meta.append(num, document.createTextNode(st));
    main.append(nm, meta);
    const callB = document.createElement('button'); callB.className = 'hist-call'; callB.innerHTML = PHONE_SVG;
    if (e.me) { callB.disabled = true; callB.title = 'É o seu ramal'; }
    else {
      callB.title = `Ligar para ${e.extension}`;
      callB.addEventListener('click', () => chrome.runtime.sendMessage({ target: 'background', type: 'CALL', number: e.extension }));
    }
    row.append(av, main, callB);
    extList.appendChild(row);
  }
}

// Abre a folha de contato por cima da tela atual (lista de contatos ou Recentes),
// sem mexer na rolagem da lista. `prefill` vem dos Recentes: número (e nome, se o PBX souber).
function openContactForm(c?: Contact, prefill?: { name?: string; phone?: string }): void {
  ctEditId = c?.id;
  ctFormTitle.textContent = c?.id ? 'Editar contato' : 'Novo contato';
  ctName.value = c?.name ?? prefill?.name ?? '';
  ctPhone.value = c ? contactNumber(c) : (prefill?.phone ?? '');
  ctEmail.value = c?.email ?? '';
  ctMsg.textContent = '';
  setSheetNote('');
  refreshSheetHero();
  ctForm.hidden = false;
  ctForm.scrollTop = 0;
  // Vindo dos Recentes o telefone já está preenchido: o cursor vai para o nome.
  ctName.focus({ preventScroll: true });
  const seq = ++ctOpenSeq;
  if (!c && prefill?.phone) void checkExistingContact(prefill.phone, prefill.name ?? '', seq);
}
function closeContactForm(): void { ctForm.hidden = true; ctEditId = undefined; ctOpenSeq++; }

// Vindo dos Recentes: se o número já é contato, a folha vira "Editar contato" com os dados
// dele, em vez de criar um contato duplicado.
async function checkExistingContact(phone: string, prefillName: string, seq: number): Promise<void> {
  const key = phoneKey(phone);
  if (key.length < 8) return; // ramal ou código curto: não procura
  setSheetNote('Verificando se o número já é contato…');
  const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'CONTACTS_SEARCH', query: phone }).catch(() => null)) as
    | { items?: Contact[]; error?: string }
    | null;
  if (seq !== ctOpenSeq || ctForm.hidden) return;
  const found = resp?.items?.find((x) => phoneKey(contactNumber(x)) === key);
  if (!found) { setSheetNote(''); return; }
  ctEditId = found.id;
  ctFormTitle.textContent = 'Editar contato';
  // Não apaga o que o atendente já digitou no nome.
  if (!ctName.value.trim() || ctName.value.trim() === prefillName) ctName.value = found.name ?? '';
  if (!ctEmail.value.trim()) ctEmail.value = found.email ?? '';
  refreshSheetHero();
  setSheetNote('Este número já está nos contatos. As alterações vão para ele.');
}

// Número limpo para discar: tira o prefixo "+55|" e deixa só dígitos.
function contactNumber(c: Contact): string {
  const raw = c.phoneNumber || '';
  if (!raw) return '';
  const national = raw.includes('|') ? (raw.split('|').pop() || '') : raw;
  return national.replace(/\D/g, '');
}

function renderContacts(items: Contact[]): void {
  ctList.innerHTML = '';
  if (!items.length) { ctList.innerHTML = '<div class="empty">Nenhum contato.</div>'; return; }
  for (const c of items) {
    const row = document.createElement('div');
    row.className = 'ct-row';
    const main = document.createElement('div');
    main.className = 'ct-main';

    const nm = document.createElement('div'); nm.className = 'ct-name';
    nm.textContent = c.name || 'Sem nome';

    const num = contactNumber(c);
    const ph = document.createElement('div'); ph.className = 'ct-meta';
    ph.textContent = c.phoneNumberFormatted || num || 'Sem telefone';
    if (!num) ph.classList.add('ct-empty');
    main.append(nm, ph);

    if (c.email) {
      const em = document.createElement('div'); em.className = 'ct-meta';
      em.textContent = c.email;
      main.append(em);
    }

    const editB = document.createElement('button');
    editB.className = 'ct-iconbtn ct-iconbtn--ghost'; editB.title = 'Editar';
    editB.innerHTML = PENCIL_SVG;
    editB.addEventListener('click', () => openContactForm(c));

    const callB = document.createElement('button');
    callB.className = 'hist-call'; callB.innerHTML = PHONE_SVG;
    if (num) {
      callB.title = 'Ligar';
      callB.addEventListener('click', () => chrome.runtime.sendMessage({ target: 'background', type: 'CALL', number: num }));
    } else {
      callB.title = 'Sem telefone cadastrado';
      callB.disabled = true;
    }

    row.append(avatar(c.name, c.name), main, editB, callB);
    ctList.appendChild(row);
  }
}

let ctLoadSeq = 0;
async function loadContacts(): Promise<void> {
  const seq = ++ctLoadSeq;
  if (ctList.querySelector('.ct-row')) ctList.classList.add('is-loading');
  else ctList.innerHTML = skeleton(6);
  const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'CONTACTS_SEARCH', query: ctSearch.value.trim() })) as
    | { items?: Contact[]; error?: string }
    | undefined;
  if (seq !== ctLoadSeq) return; // chegou resposta de uma busca antiga
  ctList.classList.remove('is-loading');
  if (!resp || resp.error) { renderContacts([]); ctList.innerHTML = `<div class="empty">${resp?.error ?? 'Falha ao buscar contatos.'}</div>`; return; }
  renderContacts(resp.items ?? []);
}

ctSearch.addEventListener('input', () => {
  if (cMode === 'ramais') { renderExtensions(); return; } // filtro local, sem ir ao servidor
  if (ctSearchTimer) clearTimeout(ctSearchTimer);
  ctSearchTimer = setTimeout(() => loadContacts(), 350) as unknown as number;
});
$('ct-new').addEventListener('click', () => openContactForm());
$('ct-cancel').addEventListener('click', closeContactForm);
$('ct-back').addEventListener('click', closeContactForm);
ctName.addEventListener('input', refreshSheetHero);
ctForm.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeContactForm(); }
  else if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); $('ct-save').click(); }
});
$('ct-save').addEventListener('click', async () => {
  const contact: Contact = {
    id: ctEditId,
    name: ctName.value.trim(),
    phoneNumber: ctPhone.value.trim(),
    email: ctEmail.value.trim() || undefined,
  };
  if (!contact.name) { ctMsg.textContent = 'Informe o nome.'; ctName.focus(); return; }
  if (!contact.phoneNumber) { ctMsg.textContent = 'Informe o telefone.'; ctPhone.focus(); return; }
  const saveBtn = $<HTMLButtonElement>('ct-save');
  if (saveBtn.disabled) return;
  ctMsg.textContent = '';
  saveBtn.disabled = true;
  saveBtn.textContent = 'Salvando…';
  const resp = (await chrome.runtime.sendMessage({ target: 'background', type: 'CONTACT_SAVE', contact }).catch(() => ({ error: 'Falha ao salvar. Tente de novo.' }))) as
    | { error?: string }
    | undefined;
  saveBtn.disabled = false;
  saveBtn.textContent = 'Salvar';
  if (resp && resp.error) { ctMsg.textContent = resp.error; return; }
  const key = phoneKey(contact.phoneNumber);
  if (key) savedNames.set(key, contact.name);
  closeContactForm();
  if (!$('view-historico').hidden) renderHistory(lastHistory);
  // Só recarrega a lista se ela estiver na tela (vindo dos Recentes, fica nos Recentes).
  if (!$('view-contatos').hidden && cMode === 'contatos') await loadContacts();
});

// ---------- CRM: vincular a ligação a um card ----------
// Durante a ligação (ou logo depois) o atendente escolhe um card do contato ou cria um
// novo, e escreve a observação. O backend anota no card sozinho quando a ligação entra
// no histórico do PBX (dados, observação, áudio) e de novo quando a transcrição fica pronta.
type CrmCard = { id: string; key: string; title: string; panelTitle: string; stepTitle: string; status: string };
type CrmPanel = { id: string; title: string; steps: { id: string; title: string }[] };
type CrmLookup = { phone: string; contact: { id: string; name: string } | null; cards: CrmCard[]; panels: CrmPanel[] };
type CrmCall = { key: string; number: string; name?: string; direction?: 'inbound' | 'outbound'; seenAt: number; endedAt?: number; active: boolean };

const crmView = $('crm-view');
const crmBtn = $<HTMLButtonElement>('crm-btn');
const crmBtnLabel = $('crm-btn-label');
const crmBack = $<HTMLButtonElement>('crm-back');
const crmCallEl = $('crm-call');
const crmContact = $('crm-contact');
const crmPick = $('crm-pick');
const crmCards = $('crm-cards');
const crmNew = $('crm-new');
const crmPanel = $<HTMLSelectElement>('crm-panel');
const crmStep = $<HTMLSelectElement>('crm-step');
const crmTitle = $<HTMLInputElement>('crm-title');
const crmContactName = $<HTMLInputElement>('crm-contact-name');
const crmLinked = $('crm-linked');
const crmNote = $<HTMLTextAreaElement>('crm-note');
const crmTr = $<HTMLInputElement>('crm-tr');
const crmAudio = $<HTMLInputElement>('crm-audio');
const crmMsg = $('crm-msg');
const crmSave = $<HTMLButtonElement>('crm-save');

let crmCan: { send: boolean; transcript: boolean; audio: boolean } | null = null;
let crmCall: CrmCall | null = null;
let crmData: CrmLookup | null = null;
let crmDataKey = '';
let crmLink: CrmLinkState | null = null;
let crmSaveTimer: number | undefined;
let crmPoll: number | undefined;

const digitsOf = (s?: string) => (s ?? '').replace(/\D/g, '');
const keyOfCall = (s: CallState) => s.callId || s.number || '';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const prettyNumber = (n: string) => { const d = toDialable(n); return d ? formatBR(d) : n; };

function crmReq(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<any> {
  return chrome.runtime.sendMessage({ target: 'background', type: 'CRM', method, path, body })
    .catch(() => ({ error: 'A extensão não respondeu. Tente de novo.' }));
}

function setCrmMsg(text: string, ok = false): void {
  crmMsg.textContent = text;
  crmMsg.classList.toggle('ok', ok);
}

const linkedHere = () => !!(crmLink && crmCall && crmLink.callKey === crmCall.key && crmLink.status !== 'CANCELED');

async function storeCrmLink(): Promise<void> {
  if (crmLink) await chrome.storage.session.set({ crmLink }).catch(() => {});
  else await chrome.storage.session.remove('crmLink').catch(() => {});
}

async function loadCrmCan(): Promise<void> {
  const r = await crmReq('GET', '/v1/me/crm');
  if (r && typeof r.send === 'boolean') crmCan = r;
  syncCrmBtn();
}

/** Botão CRM na tela da chamada: só com permissão e número externo (não em ligação interna). */
function syncCrmBtn(): void {
  crmBtn.hidden = !(crmCan?.send && crmCall?.active && (digitsOf(crmCall.number).length >= 8 || linkedHere()));
  const linked = linkedHere();
  crmBtn.classList.toggle('linked', linked);
  crmBtnLabel.textContent = linked ? (crmLink!.cardKey ? `CRM · ${crmLink!.cardKey}` : 'CRM ✓') : 'CRM';
}

/** Acompanha a chamada (o vínculo continua possível logo depois de desligar). */
function trackCrmCall(state: CallState): void {
  if (state.active) {
    const key = keyOfCall(state);
    if (!crmCall || crmCall.key !== key) {
      crmCall = { key, number: state.number ?? '', direction: state.direction, seenAt: state.seenAt ?? Date.now(), active: true };
      crmData = null;
      crmView.hidden = true;
      void restoreCrm(key);
    }
    crmCall.active = true;
    crmCall.endedAt = undefined;
    if (state.name && state.name !== state.number) crmCall.name = state.name;
    if (state.number) crmCall.number = state.number;
    if (state.seenAt) crmCall.seenAt = Math.min(crmCall.seenAt, state.seenAt);
    dzApplyToCall();
  } else if (crmCall?.active) {
    crmCall.active = false;
    crmCall.endedAt = Date.now();
    // Observação digitada e ainda não enviada ao vínculo: salva já (a anotação sai em minutos).
    if (crmSaveTimer) { clearTimeout(crmSaveTimer); void crmAutosave(); }
  }
  syncCrmBtn();
  if (!crmView.hidden) { renderCrmHead(); if (linkedHere()) renderCrmLinked(); }
}

/** Popup reaberto no meio da ligação: recupera o vínculo e o rascunho da observação. */
async function restoreCrm(key: string): Promise<void> {
  const { crmLink: saved, crmDraft } = await chrome.storage.session.get(['crmLink', 'crmDraft']).catch(() => ({} as any));
  if (crmCall?.key !== key) return;
  crmLink = saved?.callKey === key ? saved : null;
  crmNote.value = crmLink?.note ?? (crmDraft?.callKey === key ? String(crmDraft.note ?? '') : '');
  syncCrmBtn();
}

function renderCrmHead(): void {
  if (!crmCall) return;
  const who = crmCall.name || prettyNumber(crmCall.number);
  crmCallEl.textContent = `${crmCall.active ? 'Em ligação' : 'Ligação encerrada'} · ${who}`;
  crmBack.textContent = crmCall.active ? '‹ Voltar à chamada' : 'Fechar';
}

function openCrm(): void {
  if (!crmCall) return;
  crmView.hidden = false;
  setCrmMsg('');
  renderCrmHead();
  $('crm-tr-row').hidden = !crmCan?.transcript;
  $('crm-audio-row').hidden = !crmCan?.audio;
  if (linkedHere()) { renderCrmLinked(); void refreshCrmLink(); }
  else void renderCrmPick();
}

function closeCrm(): void {
  crmView.hidden = true;
  clearInterval(crmPoll);
  crmPoll = undefined;
  // Janela própria e a ligação já acabou: fecha como faria sem o CRM aberto.
  if (STANDALONE && crmCall && !crmCall.active) window.close();
}

// ----- Escolher o card -----
async function renderCrmPick(): Promise<void> {
  crmPick.hidden = false;
  crmLinked.hidden = true;
  setCrmEditable(true);
  crmSave.textContent = 'Vincular ao card';
  if (!crmCall) return;
  if (crmData && crmDataKey === crmCall.key) { fillCrmCards(); return; }
  crmContact.textContent = 'Procurando o contato e os cards…';
  crmCards.innerHTML = '';
  crmNew.hidden = true;
  crmSave.disabled = true;
  const key = crmCall.key;
  const r = await crmReq('GET', `/v1/me/crm/lookup?phone=${encodeURIComponent(digitsOf(crmCall.number))}`);
  if (crmCall?.key !== key) return;
  if (!r || r.error) { crmContact.textContent = ''; setCrmMsg(r?.error || 'Não consegui consultar o CRM.'); return; }
  crmData = r as CrmLookup;
  crmDataKey = key;
  fillCrmCards();
}

function fillCrmCards(): void {
  const d = crmData!;
  const num = prettyNumber(d.phone);
  crmContact.innerHTML = d.contact
    ? `Contato: <b>${esc(d.contact.name || 'sem nome')}</b> · ${esc(num)}`
    : `Nenhum contato com o número <b>${esc(num)}</b>.`;
  crmCards.innerHTML = '';
  const opt = (value: string, html: string, checked: boolean) => {
    const l = document.createElement('label');
    l.className = 'crm-opt';
    l.innerHTML = `<input type="radio" name="crm-card" value="${esc(value)}"${checked ? ' checked' : ''}><span>${html}</span>`;
    l.querySelector('input')!.addEventListener('change', syncCrmNew);
    crmCards.appendChild(l);
  };
  const st = (s: string) => (s === 'OPEN' ? '' : s === 'WON' ? ' · ganho' : s === 'LOST' ? ' · perdido' : ` · ${s.toLowerCase()}`);
  d.cards.forEach((c, i) => opt(c.id, `<b>${esc(c.key ? `${c.key} · ` : '')}${esc(c.title)}</b><small>${esc(c.panelTitle)} › ${esc(c.stepTitle)}${esc(st(c.status))}</small>`, i === 0));
  opt('__new', `<b>Criar card novo</b><small>${d.contact ? 'já com o contato' : 'no painel e etapa que escolher'}</small>`, !d.cards.length);

  // Painel/etapa: lembra a última escolha deste navegador.
  let last: { panel?: string; step?: string } = {};
  try { last = JSON.parse(localStorage.getItem('crmLastStep') || '{}'); } catch { /* sem storage */ }
  crmPanel.innerHTML = d.panels.map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('');
  if (last.panel && d.panels.some((p) => p.id === last.panel)) crmPanel.value = last.panel;
  fillCrmSteps(last.step);
  const who = crmCall?.name || prettyNumber(d.phone);
  const when = new Date(crmCall?.seenAt ?? Date.now()).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  crmTitle.value = `Ligação ${crmCall?.direction === 'outbound' ? 'para' : 'de'} ${who} · ${when}`;
  crmContactName.value = crmCall?.name ?? '';
  crmTr.checked = !!crmCan?.transcript;
  crmAudio.checked = false;
  crmSave.disabled = false;
  syncCrmNew();
}

function fillCrmSteps(prefer?: string): void {
  const p = crmData?.panels.find((x) => x.id === crmPanel.value);
  crmStep.innerHTML = (p?.steps ?? []).map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('');
  if (prefer && p?.steps.some((s) => s.id === prefer)) crmStep.value = prefer;
}

const pickedCard = () => (crmCards.querySelector<HTMLInputElement>('input[name="crm-card"]:checked')?.value ?? '');

function syncCrmNew(): void {
  const isNew = pickedCard() === '__new';
  crmNew.hidden = !isNew;
  crmContactName.hidden = !isNew || !!crmData?.contact;
  if (isNew && !crmData?.panels.length) setCrmMsg('Nenhum painel com etapas no CRM para criar card.');
}

// ----- Já vinculado -----
function renderCrmLinked(): void {
  if (!crmLink) return;
  crmPick.hidden = true;
  crmLinked.hidden = false;
  crmContact.textContent = '';
  const l = crmLink;
  $('crm-linked-card').textContent = `${l.createdCard ? 'Card novo criado: ' : 'Vinculado a '}${l.cardKey ? `${l.cardKey} · ` : ''}${l.cardTitle ?? 'card'}`;
  const pending = l.status === 'PENDING';
  let text: string;
  if (pending) {
    text = crmCall?.active
      ? 'A anotação entra no card quando a ligação terminar: dados da chamada e a sua observação. Pode continuar escrevendo — salva sozinho.'
      : 'Ligação encerrada: a anotação entra no card em alguns minutos. Ainda dá para ajustar a observação.';
  } else if (l.status === 'NOTED') text = 'Anotado no card. O resumo e a transcrição entram quando a IA do PBX terminar.';
  else if (l.status === 'DONE') text = 'Anotado no card.';
  else text = `${l.statusText ?? l.status}${l.error ? ` — ${l.error}` : ''}`;
  if (l.error && (l.status === 'DONE' || l.status === 'NOTED')) text += ` (${l.error})`;
  $('crm-linked-status').textContent = text;
  $('crm-unlink').hidden = !pending;
  setCrmEditable(pending);
  crmSave.textContent = 'Pronto';
  crmSave.disabled = false;
  // Depois de desligar, acompanha até anotar.
  if (!crmCall?.active && (pending || l.status === 'NOTED') && !crmPoll) {
    crmPoll = setInterval(() => { if (!crmView.hidden) void refreshCrmLink(); }, 15_000) as unknown as number;
  }
}

function setCrmEditable(on: boolean): void {
  crmNote.readOnly = !on;
  crmTr.disabled = !on;
  crmAudio.disabled = !on;
}

async function refreshCrmLink(): Promise<void> {
  if (!crmLink) return;
  const r = await crmReq('GET', `/v1/me/crm/links/${encodeURIComponent(crmLink.id)}`);
  if (!r || r.error || !crmLink || r.id !== crmLink.id) return;
  crmLink = { ...crmLink, status: r.status, statusText: r.statusText, error: r.error };
  await storeCrmLink();
  if (!crmView.hidden && linkedHere()) renderCrmLinked();
  syncCrmBtn();
}

async function crmLinkNow(): Promise<void> {
  if (!crmCall || !crmData) return;
  const v = pickedCard();
  if (!v) { setCrmMsg('Escolha um card.'); return; }
  const body: Record<string, unknown> = {
    phone: digitsOf(crmCall.number),
    direction: crmCall.direction,
    elapsedS: Math.round((Date.now() - crmCall.seenAt) / 1000),
    endedAgoS: crmCall.active ? null : Math.round((Date.now() - (crmCall.endedAt ?? Date.now())) / 1000),
    note: crmNote.value.trim(),
    details: true, link: true,
    transcript: !!crmCan?.transcript && crmTr.checked,
    audio: !!crmCan?.audio && crmAudio.checked,
  };
  if (v === '__new') {
    const stepId = crmStep.value, title = crmTitle.value.trim();
    if (!stepId || !title) { setCrmMsg('Escolha a etapa e o título do card novo.'); return; }
    body.newCard = { stepId, title, ...(crmData.contact ? {} : { contactName: crmContactName.value.trim() }) };
    try { localStorage.setItem('crmLastStep', JSON.stringify({ panel: crmPanel.value, step: stepId })); } catch { /* sem storage */ }
  } else body.cardId = v;

  crmSave.disabled = true;
  crmSave.textContent = v === '__new' ? 'Criando o card…' : 'Vinculando…';
  setCrmMsg('');
  const key = crmCall.key;
  const r = await crmReq('POST', '/v1/me/crm/links', body);
  if (!r || r.error) {
    setCrmMsg(r?.error || 'Não consegui vincular.');
    crmSave.disabled = false;
    crmSave.textContent = 'Vincular ao card';
    return;
  }
  crmLink = { callKey: key, id: r.id, status: r.status, statusText: r.statusText, error: r.error, cardKey: r.cardKey, cardTitle: r.cardTitle, createdCard: r.createdCard, note: r.note ?? '' };
  await storeCrmLink();
  chrome.storage.session.remove('crmDraft').catch(() => {});
  if (crmCall?.key === key) { renderCrmLinked(); setCrmMsg(r.createdCard ? 'Card criado e vinculado.' : 'Vinculado.', true); }
  syncCrmBtn();
}

/** Observação/opções mudaram: guarda o rascunho e, se já vinculado, salva no vínculo. */
function crmChanged(): void {
  if (!crmCall) return;
  if (!linkedHere()) {
    chrome.storage.session.set({ crmDraft: { callKey: crmCall.key, note: crmNote.value } }).catch(() => {});
    return;
  }
  if (crmLink!.status !== 'PENDING') return;
  clearTimeout(crmSaveTimer);
  setCrmMsg('');
  crmSaveTimer = setTimeout(() => void crmAutosave(), 1200) as unknown as number;
}

async function crmAutosave(): Promise<void> {
  crmSaveTimer = undefined;
  if (!crmLink || crmLink.status !== 'PENDING') return;
  const note = crmNote.value.trim();
  const r = await crmReq('PATCH', `/v1/me/crm/links/${encodeURIComponent(crmLink.id)}`, {
    note,
    ...(crmCan?.transcript ? { transcript: crmTr.checked } : {}),
    ...(crmCan?.audio ? { audio: crmAudio.checked } : {}),
  });
  if (!r || r.error) { setCrmMsg(r?.error || 'Não consegui salvar a observação.'); void refreshCrmLink(); return; }
  crmLink = { ...crmLink, note, status: r.status, statusText: r.statusText };
  await storeCrmLink();
  if (!crmView.hidden) setCrmMsg('Observação salva.', true);
}

crmBtn.addEventListener('click', openCrm);
crmBack.addEventListener('click', () => {
  if (crmSaveTimer) { clearTimeout(crmSaveTimer); void crmAutosave(); }
  closeCrm();
});
crmPanel.addEventListener('change', () => fillCrmSteps());
crmNote.addEventListener('input', crmChanged);
crmTr.addEventListener('change', crmChanged);
crmAudio.addEventListener('change', crmChanged);
crmSave.addEventListener('click', async () => {
  if (linkedHere()) {
    if (crmSaveTimer) { clearTimeout(crmSaveTimer); await crmAutosave(); }
    closeCrm();
    return;
  }
  await crmLinkNow();
});
$('crm-unlink').addEventListener('click', async () => {
  if (!crmLink) return;
  const created = crmLink.createdCard;
  const r = await crmReq('DELETE', `/v1/me/crm/links/${encodeURIComponent(crmLink.id)}`);
  if (!r || r.error) { setCrmMsg(r?.error || 'Não consegui desvincular.'); void refreshCrmLink(); return; }
  crmLink = null;
  await storeCrmLink();
  syncCrmBtn();
  await renderCrmPick();
  setCrmMsg(created ? 'Desvinculado. O card criado continua no CRM.' : 'Desvinculado.', true);
});

// ---------- Disparador de ligações ----------
// Faixa com a campanha no meu ramal (Pausar/Continuar) e, na ligação que o disparador fez,
// "Disparador · campanha" + o CRM já aberto no card criado quando o cliente atendeu.
const dzStrip = $('dz-strip');
const dzName = $('dz-name');
const dzText = $('dz-text');
const dzToggle = $<HTMLButtonElement>('dz-toggle');
const DZ_PHASE: Record<string, string> = {
  connecting: 'Conectando…', waiting_presence: 'Esperando o ramal conectar', waiting_busy: 'Espera você desligar',
  out_of_hours: 'Fora do horário', dialing: 'Discando', ringing: 'Chamando o cliente', talking: 'Em conversa',
  interval: 'Próxima em instantes', done: 'Concluída', error: 'Parou com erro', paused: 'Pausada', idle: 'Pausada',
};
let dzItems: DialerCampaign[] = [];
let dzTimer: number | undefined;
/** Ligação atual reconhecida como do disparador (chave da chamada no popup). */
let dzMatched: { key: string; campaign: string; name: string | null; phone: string } | null = null;
let dzAutoOpened = '';
let dzLastState: CallState = { active: false };

function dzReq(method: 'GET' | 'POST', path: string): Promise<any> {
  return chrome.runtime.sendMessage({ target: 'background', type: 'DIALER', method, path }).catch(() => null);
}
const last8 = (s?: string | null) => digitsOf(s ?? '').slice(-8);

function renderDzStrip(): void {
  const c = dzItems.find((x) => x.running) ?? dzItems[0];
  dzStrip.hidden = !c;
  if (!c) return;
  dzName.textContent = `Disparador · ${c.name}`;
  const state = c.running ? (c.pausing ? 'Pausando…' : (DZ_PHASE[c.phase] ?? 'Discando')) : 'Pausada';
  dzText.textContent = `${state} · ${c.counts.answered} atenderam · ${c.counts.pending} na fila`;
  dzStrip.title = c.message || '';
  dzStrip.classList.toggle('dz-strip--paused', !c.running);
  dzToggle.textContent = c.running ? 'Pausar' : 'Continuar';
  dzToggle.disabled = c.pausing;
  dzToggle.dataset.id = c.id;
  dzToggle.dataset.action = c.running ? 'pause' : 'start';
}

/** A ligação atual é a que o disparador fez? Pelo número; se o PBX mostrar a fila/ramal no lugar do cliente, pela fase. */
function dzMatchCall(): void {
  if (!crmCall?.active) return;
  const key = crmCall.key;
  const c = dzItems.find((x) => x.running && x.current);
  if (!c || !c.current) return;
  const cur = c.current;
  if (dzMatched?.key !== key) {
    const sameNumber = last8(crmCall.number) === last8(cur.phone);
    const hidden = digitsOf(crmCall.number).length < 8 && ['ringing', 'talking'].includes(c.phase);
    if (!sameNumber && !hidden) return;
    dzMatched = { key, campaign: c.name, name: cur.name, phone: cur.phone };
    chrome.storage.session.set({ dzCall: dzMatched }).catch(() => {});
    dzApplyToCall();
    renderCall(dzLastState);
  }
  // Card criado (cliente atendeu): vincula a observação a ele e abre o CRM.
  if (cur.linkId && !(crmLink && crmLink.callKey === key)) {
    if (!crmNote.value.trim()) crmNote.value = `Campanha "${c.name}" (disparador de ligações).`;
    crmLink = {
      callKey: key, id: cur.linkId, status: 'PENDING', statusText: 'esperando a ligação terminar', error: null,
      cardKey: cur.cardKey ?? null, cardTitle: cur.cardTitle ?? null, createdCard: true, note: crmNote.value.trim(),
    };
    void storeCrmLink();
    chrome.storage.session.remove('crmDraft').catch(() => {});
    syncCrmBtn();
    if (!crmView.hidden) renderCrmLinked();
  }
  dzAutoOpen();
}

/** Atendente atendeu (a chamada está em conversa, não tocando)? */
const dzAnswered = (s: CallState) =>
  !!(s.active && s.callStatus === 'talking' && !s.isRing && !s.transferring);

/**
 * Abre o CRM no card do disparador só DEPOIS que o atendente atende: enquanto toca, a tela
 * de chamada recebida (Atender/Recusar) fica livre e só mostra o selo do disparador.
 */
function dzAutoOpen(): void {
  if (!crmCall?.active || !dzMatched || dzMatched.key !== crmCall.key) return;
  if (dzAutoOpened === crmCall.key || !crmCan?.send || !dzAnswered(dzLastState)) return;
  if (!(crmLink && crmLink.callKey === crmCall.key)) return; // card ainda não criado
  dzAutoOpened = crmCall.key;
  openCrm();
  setCrmMsg('Card criado pelo disparador. Escreva a observação: salva sozinho.', true);
}

/** Número/nome do cliente na chamada do disparador (o PBX pode mostrar a fila no lugar dele). */
function dzApplyToCall(): void {
  if (!crmCall || !dzMatched || dzMatched.key !== crmCall.key) return;
  if (digitsOf(crmCall.number).length < 8) crmCall.number = dzMatched.phone;
  if (!crmCall.name && dzMatched.name) crmCall.name = dzMatched.name;
}

/** Rótulo e nome nas telas de chamada. */
function dzWho(state: CallState): string | null {
  if (!state.active || !dzMatched || dzMatched.key !== keyOfCall(state)) return null;
  const numberHidden = digitsOf(state.number).length < 8;
  if (state.name && state.name !== state.number && !numberHidden) return null;
  return dzMatched.name || prettyNumber(dzMatched.phone);
}
function dzLabel(state: CallState): void {
  const on = !!(state.active && dzMatched && dzMatched.key === keyOfCall(state));
  for (const id of ['inc-dz', 'ic-dz']) {
    const el = $(id);
    el.hidden = !on;
    if (on) el.textContent = `Disparador · ${dzMatched!.campaign}`;
  }
}

function dzSchedule(): void {
  clearTimeout(dzTimer);
  // Rápido enquanto há chamada do disparador sem card ainda (o card nasce segundos depois do "alô").
  const waiting = !!(dzLastState.active && dzItems.some((x) => x.running) && !(crmLink && crmCall && crmLink.callKey === crmCall.key));
  dzTimer = setTimeout(() => void dzPoll(), waiting ? 1500 : 5000) as unknown as number;
}

async function dzPoll(): Promise<void> {
  const r = await dzReq('GET', '/v1/me/dialer');
  if (r && Array.isArray(r.items)) dzItems = r.items as DialerCampaign[];
  renderDzStrip();
  dzMatchCall();
  dzSchedule();
}

/** Chamada mudou (chamado pelo renderCall). */
function dzOnCall(state: CallState): void {
  const was = dzLastState.active;
  dzLastState = state;
  if (state.active && !was) void dzPoll();
  // Atendeu agora e o card já existe: abre o CRM (depois do renderCall montar a tela da chamada).
  if (dzAnswered(state)) setTimeout(dzAutoOpen, 0);
}

dzToggle.addEventListener('click', async () => {
  const id = dzToggle.dataset.id, action = dzToggle.dataset.action;
  if (!id || !action) return;
  dzToggle.disabled = true;
  const r = await dzReq('POST', `/v1/dialer/campaigns/${id}/${action}`);
  if (r?.error) { dzText.textContent = r.error; dzStrip.title = r.error; }
  await dzPoll();
});

chrome.storage.session.get('dzCall').then(({ dzCall }) => { if (dzCall && !dzMatched) dzMatched = dzCall; }).catch(() => {});
void dzPoll();

// ---------- Inicialização ----------
(async () => {
  void loadCrmCan();
  await loadSettings();
  const snap = (await chrome.runtime.sendMessage({ target: 'background', type: 'GET_STATUS' })) as
    | StatusSnapshot
    | undefined;
  if (snap?.presence) presence = snap.presence;
  renderStatus(snap?.status ?? 'idle', snap?.detail);
  renderCall(snap?.callState ?? { active: false });
})();
