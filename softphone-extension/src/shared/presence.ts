// Status do ramal mostrado no cabeçalho da extensão (e enviado ao backend).
//
//   Disponível   verde    manual
//   Ocupado      vermelho automático: chamando, tocando ou em ligação
//   Ausente      laranja  manual
//   Em pausa     laranja  manual (pausa o atendente em todas as filas)
//   Desconectado cinza    automático: ramal não registrado ou saiu do ramal
import type { CallState, ManualPresence, PresenceState, RegStatus } from './messages';

export type PresenceView = 'available' | 'busy' | 'away' | 'paused' | 'connecting' | 'offline';

export const DEFAULT_PRESENCE: PresenceState = { manual: 'available', loggedOut: false };

export const PRESENCE_LABEL: Record<PresenceView, string> = {
  available: 'Disponível',
  busy: 'Ocupado',
  away: 'Ausente',
  paused: 'Em pausa',
  connecting: 'Conectando…',
  offline: 'Desconectado',
};

export const MANUAL_OPTIONS: { value: ManualPresence; label: string; hint: string }[] = [
  { value: 'available', label: 'Disponível', hint: 'Recebe ligações diretas e das filas' },
  { value: 'away', label: 'Ausente', hint: 'Fora da mesa; continua logado' },
  { value: 'paused', label: 'Em pausa', hint: 'Sai das filas até você retomar' },
];

/** Motivos de pausa quando o PBX não tem nenhum cadastrado. */
export const DEFAULT_PAUSE_REASONS = ['Almoço', 'Reunião', 'Treinamento', 'Outro'];

export function effectivePresence(reg: RegStatus, call: CallState | undefined, p: PresenceState): PresenceView {
  if (p.loggedOut) return 'offline';
  if (call?.active) return 'busy';
  if (reg === 'connecting') return 'connecting';
  if (reg !== 'registered') return 'offline';
  return p.manual;
}
