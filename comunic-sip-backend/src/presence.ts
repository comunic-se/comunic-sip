// Presença da extensão: a extensão avisa o backend quando o registro do ramal
// muda e a cada ~60 s enquanto está registrada. Sem aviso por PRESENCE_TTL_MS,
// o ramal é considerado desconectado (navegador fechado, sem rede, etc.).
//
// Além de conectado/desconectado, a extensão manda o status do atendente (`mode`):
//   available (verde) · busy (vermelho, automático: chamando ou em ligação)
//   away e paused (laranja, escolhidos pelo atendente).
// Desconectado (cinza) é o `status: 'offline'` ou o aviso vencido.
//
// Fica em memória: após reiniciar o backend, os status voltam em até 1 min.
// Se um dia houver mais de uma instância da API, mover para o banco/Redis.
export const PRESENCE_TTL_MS = 150_000; // 2,5 min (2 batidas perdidas)

export type PresenceStatus = 'online' | 'offline';
export type PresenceMode = 'available' | 'busy' | 'away' | 'paused';
export const PRESENCE_MODES: readonly PresenceMode[] = ['available', 'busy', 'away', 'paused'];

interface Entry { status: PresenceStatus; at: number; extension?: string; mode?: PresenceMode; reason?: string }

const store = new Map<string, Entry>();
const k = (companyId: string, userId: string) => `${companyId}|${userId}`;

export function setPresence(
  companyId: string, userId: string, status: PresenceStatus, extension?: string,
  mode?: PresenceMode, reason?: string,
): void {
  store.set(k(companyId, userId), { status, at: Date.now(), extension, mode, reason });
}

/** 'online' só se o último aviso foi "registrado" e é recente. `mode` só vem quando online. */
export function getPresence(companyId: string, userId: string): {
  status: PresenceStatus; lastSeen: number | null; mode?: PresenceMode; reason?: string;
} {
  const e = store.get(k(companyId, userId));
  if (!e) return { status: 'offline', lastSeen: null };
  const online = e.status === 'online' && Date.now() - e.at < PRESENCE_TTL_MS;
  if (!online) return { status: 'offline', lastSeen: e.at };
  return { status: 'online', lastSeen: e.at, mode: e.mode ?? 'available', ...(e.reason ? { reason: e.reason } : {}) };
}
