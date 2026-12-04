import type { AudioSettings } from './audio';

// Tipos de mensagem trocadas entre popup, service worker (background) e offscreen.
// Cada mensagem carrega um `target` para que cada ouvinte processe só o que é dele.

export type RegStatus = 'idle' | 'connecting' | 'registered' | 'failed';

/** Status escolhido pelo atendente (o resto é automático). */
export type ManualPresence = 'available' | 'away' | 'paused';

/** Status do ramal guardado pela extensão. */
export interface PresenceState {
  manual: ManualPresence;
  /** Motivo da pausa (código do PBX quando houver; senão o texto). */
  reason?: string;
  /** Texto do motivo para mostrar. */
  reasonLabel?: string;
  /** O atendente saiu do ramal: não reconecta sozinho até ele entrar de novo. */
  loggedOut: boolean;
}


export interface SdkConfig {
  /** URL HTTPS do PBX, ex.: https://pbx.cliente.com.br (o SDK recusa HTTP). */
  pbxURL: string;
  /** Número do ramal. */
  extension: string;
  /** Assinatura (sign) gerada pelo backend/admin a partir do AccessID/AccessKey. */
  signature: string;
}

export interface CallInfo {
  callId?: string;
  number?: string;
  direction?: 'inbound' | 'outbound';
  state?: string;
}

/** Estado completo da chamada atual, derivado de session.status do SDK. */
export interface CallState {
  active: boolean;
  callId?: string;
  number?: string;
  name?: string;
  direction?: 'inbound' | 'outbound';
  callStatus?: 'ringing' | 'calling' | 'connecting' | 'talking';
  isRing?: boolean;
  isMute?: boolean;
  isHold?: boolean;
  callStartTime?: number;
  /** Em modo de transferência assistida (consultando o destino). */
  transferring?: boolean;
  transferTarget?: string;
  /** Quando a extensão viu a chamada começar (ms, relógio local). Usado no vínculo com o CRM. */
  seenAt?: number;
}

export type CallAction =
  | 'answer'
  | 'reject'
  | 'hangup'
  | 'mute'
  | 'unmute'
  | 'hold'
  | 'unhold'
  | 'dtmf'
  | 'blindTransfer'
  | 'consult'
  | 'completeTransfer'
  | 'cancelTransfer';

/** Item do histórico de chamadas (CDR pessoal do ramal). */
export interface HistoryItem {
  number: string;
  name?: string;
  timestamp: number;
  direction: 'inbound' | 'outbound' | 'missed';
  disposition?: string;
  talkDuration?: number;
}

export interface Contact {
  id?: string;
  name: string;
  phoneNumber?: string;
  phoneNumberFormatted?: string;
  email?: string;
  annotation?: string;
}

/** Ação do atendente numa fila: entrar/sair (só agente dinâmico), pausar/retomar. */
export type QueueAgentAction = 'login' | 'logout' | 'pause' | 'unpause';

/** Uma fila em que o atendente é agente, com o estado dele nela. */
export interface MyQueue {
  id: string;
  number: string;
  name: string;
  type: 'static' | 'dynamic';
  loggedIn: boolean;
  paused: boolean;
  pauseReason: string;
  pauseAutoSeconds: number;
  /** Chamadas esperando na fila agora. */
  waiting: number;
}

export interface MyQueues {
  extension: string;
  pauseReasons: { code: string; reason: string }[];
  queues: MyQueue[];
}

// popup -> background
export type ToBackground =
  // Ajustes de áudio (o offscreen pede ao iniciar) e testes de som
  | { target: 'background'; type: 'GET_AUDIO' }
  | { target: 'background'; type: 'TEST_SOUND'; kind: 'ring' | 'speaker' }
  | { target: 'background'; type: 'GET_STATUS' }
  // Status do ramal: Disponível / Ausente / Em pausa (manual), sair e entrar no ramal
  | { target: 'background'; type: 'SET_PRESENCE'; manual: ManualPresence; reason?: string; reasonLabel?: string }
  | { target: 'background'; type: 'EXTENSION_LOGOUT' }
  | { target: 'background'; type: 'EXTENSION_LOGIN' }
  | { target: 'background'; type: 'CALL'; number: string }
  | { target: 'background'; type: 'CALL_ACTION'; action: CallAction; digit?: string; arg?: string }
  | { target: 'background'; type: 'REQUEST_MIC' }
  | { target: 'background'; type: 'CONTACTS_SEARCH'; query: string }
  // Diretório de ramais da empresa (transferência)
  | { target: 'background'; type: 'DIRECTORY' }
  // Click-to-call vindo da página do Comunic Chat
  | { target: 'background'; type: 'CLICK_TO_CALL'; number: string }
  // Abre a extensão numa janela solta (ou foca a que já está aberta)
  | { target: 'background'; type: 'POP_OUT' }
  | { target: 'background'; type: 'CONTACT_SAVE'; contact: Contact }
  // Filas do próprio atendente (GET/POST /v1/me/queues)
  | { target: 'background'; type: 'MY_QUEUES' }
  | { target: 'background'; type: 'MY_QUEUE_ACTION'; queueId: string; action: QueueAgentAction; reason?: string; autoSeconds?: number }
  // CRM durante a ligação (GET/POST/PATCH/DELETE /v1/me/crm*)
  | { target: 'background'; type: 'CRM'; method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; path: string; body?: unknown }
  // Disparador de ligações: estado no meu ramal (GET /v1/me/dialer) e Pausar/Continuar
  | { target: 'background'; type: 'DIALER'; method: 'GET' | 'POST'; path: string }
  // content script -> background: token vigente da sessão do Comunic Chat
  | { target: 'background'; type: 'HELENA_SESSION'; token: string; expiresAt?: number }
  // offscreen -> background
  | { target: 'background'; type: 'STATUS'; status: RegStatus; detail?: string }
  | { target: 'background'; type: 'CALL_EVENT'; event: string; call?: CallInfo }
  | { target: 'background'; type: 'CALL_STATE'; state: CallState };

// background -> offscreen
export type ToOffscreen =
  | { target: 'offscreen'; type: 'INIT'; config: SdkConfig }
  // Assinatura renovada: reinicia o SDK agora, ou ao fim da chamada em andamento.
  | { target: 'offscreen'; type: 'RENEW'; config: SdkConfig }
  | { target: 'offscreen'; type: 'CALL'; number: string }
  | { target: 'offscreen'; type: 'CALL_ACTION'; action: CallAction; digit?: string; arg?: string }
  | { target: 'offscreen'; type: 'GET_HISTORY' }
  // Status atual do registro (presença no painel)
  | { target: 'offscreen'; type: 'GET_REG' }
  | { target: 'offscreen'; type: 'AUDIO_SETTINGS'; audio: AudioSettings }
  | { target: 'offscreen'; type: 'TEST_SOUND'; kind: 'ring' | 'speaker'; audio: AudioSettings };

// background -> popup
export type ToPopup =
  | { target: 'popup'; type: 'STATUS'; status: RegStatus; detail?: string }
  | { target: 'popup'; type: 'CALL_EVENT'; event: string; call?: CallInfo }
  | { target: 'popup'; type: 'CALL_STATE'; state: CallState }
  | { target: 'popup'; type: 'PRESENCE'; presence: PresenceState }
  // Interface já aberta e chegou click-to-call/chamada: fecha ajustes e mostra a chamada.
  | { target: 'popup'; type: 'SHOW_CALL' };

export type AnyMessage = ToBackground | ToOffscreen | ToPopup;

/** Resposta do offscreen ao GET_REG: estado real do registro e da chamada. */
export interface RegSnapshot {
  status: RegStatus;
  detail?: string;
  busy: boolean;
  callState?: CallState;
}

export interface StatusSnapshot {
  status: RegStatus;
  detail?: string;
  callState?: CallState;
  presence?: PresenceState;
}

/** Campanha do disparador no ramal da pessoa (GET /v1/me/dialer). */
export interface DialerCampaign {
  id: string;
  name: string;
  running: boolean;
  pausing: boolean;
  phase: string;
  message: string;
  counts: { total: number; pending: number; answered: number };
  current: {
    targetId: string; phone: string; name: string | null; startedAt: number;
    cardKey?: string | null; cardTitle?: string | null; linkId?: string | null;
  } | null;
}

/** Vínculo da ligação atual com um card (guardado em chrome.storage.session.crmLink). */
export interface CrmLinkState {
  /** Chave da chamada (callId do SDK ou número). */
  callKey: string;
  id: string;
  status: string;
  statusText?: string;
  error?: string | null;
  cardKey?: string | null;
  cardTitle?: string | null;
  createdCard?: boolean;
  note: string;
}
