// Controle de acesso (RBAC) com MÍNIMO PRIVILÉGIO.
// Ver docs/painel-gestao-rbac.md.
//
// Papel efetivo (resolveScope): platform_role > role_override > perfil do Helena.
//   Helena "Super Administrador" -> COMPANY_ADMIN  (altera na própria empresa e concede permissões)
//   Helena "Administrador"       -> COMPANY_VIEWER (só visualiza a empresa)
//   Helena "Atendente"/"Restrito"-> AGENT          (só o próprio)
//
// Ajustes (tabela access_rule): SÓ POR USUÁRIO, que vence o padrão do papel.
//   (Regras por grupo e por função existiram até 03/12/2026; as gravadas ficam no banco
//   mas são ignoradas.) MASTER (SUPER_ADMIN, e PARTNER_ADMIN no seu parceiro) nunca é restringido.
// - Desligado individualmente tira a permissão por completo, até sobre os próprios dados.
//
// Visibilidade (tabela user_visibility): grupos cujos dados a pessoa enxerga. Sem registro,
// vale o padrão do escopo (setor = os setores dela; empresa = todos).
import { prisma } from './db.js';
import type { HelenaIdentity } from './helena.js';

export type Role = 'SUPER_ADMIN' | 'PARTNER_ADMIN' | 'COMPANY_ADMIN' | 'COMPANY_VIEWER' | 'SUPERVISOR' | 'AGENT';

export interface Scope {
  role: Role;
  userId: string;
  companyId: string;
  partnerId?: string | null;
  departmentIds: string[];
}

export type Permission =
  | 'provision_company' | 'manage_pbx' | 'manage_branding' | 'manage_roles' | 'manage_access'
  | 'view_extensions' | 'manage_extensions'
  | 'view_queues' | 'manage_queues'
  | 'view_dashboard' | 'view_cdr' | 'export_cdr' | 'play_recording' | 'download_recording'
  | 'send_to_crm'
  | 'run_dialer' | 'view_dialer' | 'manage_dialer'
  // Granulação fina (03/12/2026): cada pedaço do painel tem a sua permissão.
  | 'view_queue_live' | 'view_queue_reports' | 'pause_queue_agents'
  | 'view_dashboard_agents' | 'view_transcript' | 'download_zip' | 'export_dialer';

export type DataScope = 'all' | 'partner' | 'company' | 'department' | 'self';

// ---------------------------------------------------------------------------------
// Funcionalidades POR EMPRESA (o que a empresa contratou). Vêm antes das permissões:
// com a funcionalidade desligada na empresa, ninguém dela usa, seja qual for o papel ou
// o ajuste individual. Só o master (SUPER/PARTNER) liga e desliga, no módulo Empresas.
// Chave ausente = habilitada (empresas antigas continuam com tudo).
// ---------------------------------------------------------------------------------
export type Feature =
  | 'queues' | 'queue_live' | 'queue_reports'
  | 'dashboard' | 'dashboard_agents'
  | 'calls' | 'calls_export' | 'recordings' | 'recordings_download' | 'recordings_zip' | 'transcription'
  | 'crm' | 'dialer' | 'dialer_export';

export const FEATURES: { key: Feature; label: string; module: string; requires?: Feature }[] = [
  { key: 'queues', label: 'Filas', module: 'Filas' },
  { key: 'queue_live', label: 'Filas ao vivo', module: 'Filas', requires: 'queues' },
  { key: 'queue_reports', label: 'Relatórios de filas', module: 'Filas', requires: 'queues' },
  { key: 'dashboard', label: 'Dashboard', module: 'Dashboard' },
  { key: 'dashboard_agents', label: 'Dashboard por atendente', module: 'Dashboard', requires: 'dashboard' },
  { key: 'calls', label: 'Histórico de chamadas', module: 'Chamadas' },
  { key: 'calls_export', label: 'Exportar chamadas (CSV)', module: 'Chamadas', requires: 'calls' },
  { key: 'recordings', label: 'Ouvir gravações', module: 'Chamadas' },
  { key: 'recordings_download', label: 'Baixar gravações', module: 'Chamadas' },
  { key: 'recordings_zip', label: 'Baixar várias em ZIP', module: 'Chamadas', requires: 'recordings_download' },
  { key: 'transcription', label: 'Transcrição e resumo da IA', module: 'Chamadas', requires: 'recordings' },
  { key: 'crm', label: 'Vínculo ao CRM', module: 'CRM' },
  { key: 'dialer', label: 'Disparador de ligações', module: 'Disparador' },
  { key: 'dialer_export', label: 'Relatórios do disparador (CSV)', module: 'Disparador', requires: 'dialer' },
];
export const FEATURE_KEYS = FEATURES.map((f) => f.key);

/** Qual funcionalidade da empresa cada permissão exige (sem entrada = sempre disponível). */
export const FEATURE_OF: Partial<Record<string, Feature>> = {
  view_queues: 'queues', manage_queues: 'queues',
  view_queue_live: 'queue_live', pause_queue_agents: 'queue_live', view_queue_reports: 'queue_reports',
  view_dashboard: 'dashboard', view_dashboard_agents: 'dashboard_agents',
  view_cdr: 'calls', export_cdr: 'calls_export',
  play_recording: 'recordings', download_recording: 'recordings_download', download_zip: 'recordings_zip',
  view_transcript: 'transcription', send_to_crm: 'crm',
  run_dialer: 'dialer', view_dialer: 'dialer', manage_dialer: 'dialer', export_dialer: 'dialer_export',
};

export type FeatureMap = Record<Feature, boolean>;
/** Normaliza o JSON gravado (chave ausente = true; dependência desligada desliga a filha). */
export function featureMap(raw: unknown): FeatureMap {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = {} as FeatureMap;
  for (const f of FEATURES) out[f.key] = src[f.key] !== false;
  for (const f of FEATURES) if (f.requires && !out[f.requires]) out[f.key] = false;
  return out;
}

// Cache curto: effectiveScope roda várias vezes por pedido. Mudança no painel invalida na hora.
const featCache = new Map<string, { at: number; v: FeatureMap }>();
export async function companyFeatures(companyId: string): Promise<FeatureMap> {
  const hit = featCache.get(companyId);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  const c = await prisma.company.findUnique({ where: { id: companyId }, select: { features: true } });
  const v = featureMap(c?.features);
  featCache.set(companyId, { at: Date.now(), v });
  return v;
}
export function invalidateFeatures(companyId: string): void { featCache.delete(companyId); }

const MATRIX: Record<Role, Partial<Record<Permission, DataScope>>> = {
  SUPER_ADMIN: {
    provision_company: 'all', manage_pbx: 'all', manage_branding: 'all', manage_roles: 'all', manage_access: 'all',
    view_extensions: 'all', manage_extensions: 'all', view_queues: 'all', manage_queues: 'all',
    view_dashboard: 'all', view_cdr: 'all', export_cdr: 'all', play_recording: 'all', download_recording: 'all', send_to_crm: 'all',
    run_dialer: 'all', view_dialer: 'all', manage_dialer: 'all',
  },
  PARTNER_ADMIN: {
    provision_company: 'partner', manage_branding: 'partner', manage_roles: 'partner', manage_access: 'partner',
    view_extensions: 'partner', manage_extensions: 'partner', view_queues: 'partner', manage_queues: 'partner',
    view_dashboard: 'partner', view_cdr: 'partner', export_cdr: 'partner', play_recording: 'partner', download_recording: 'partner', send_to_crm: 'partner',
    run_dialer: 'partner', view_dialer: 'partner', manage_dialer: 'partner',
  },
  COMPANY_ADMIN: {
    manage_access: 'company', view_extensions: 'company', manage_extensions: 'company',
    view_queues: 'company', manage_queues: 'company',
    view_dashboard: 'company', view_cdr: 'company', export_cdr: 'company', play_recording: 'company', download_recording: 'company', send_to_crm: 'company',
    run_dialer: 'company', view_dialer: 'company', manage_dialer: 'company',
  },
  COMPANY_VIEWER: {
    view_extensions: 'company', view_queues: 'company', view_dashboard: 'company', view_cdr: 'company',
    view_dialer: 'company', export_dialer: 'company',
  },
  SUPERVISOR: {
    view_extensions: 'department', view_queues: 'department', view_dashboard: 'department', view_cdr: 'department', play_recording: 'department', send_to_crm: 'department',
    run_dialer: 'self', export_dialer: 'self',
  },
  AGENT: {
    view_extensions: 'self', view_dashboard: 'self', view_cdr: 'self', play_recording: 'self', send_to_crm: 'self',
    run_dialer: 'self', export_dialer: 'self',
  },
};

// Permissões finas nascem com o mesmo padrão da permissão "mãe" em cada papel, para
// ninguém perder nem ganhar nada com a divisão.
const DERIVED: [Permission, Permission][] = [
  ['view_queue_live', 'view_queues'], ['view_queue_reports', 'view_queues'], ['pause_queue_agents', 'manage_queues'],
  ['view_dashboard_agents', 'view_dashboard'], ['view_transcript', 'play_recording'], ['download_zip', 'download_recording'],
];
for (const role of Object.keys(MATRIX) as Role[]) {
  const m = MATRIX[role];
  for (const [child, parent] of DERIVED) if (m[parent] && !m[child]) m[child] = m[parent];
  if (!m.export_dialer && (m.manage_dialer || m.view_dialer || m.run_dialer)) m.export_dialer = m.manage_dialer ?? m.view_dialer ?? m.run_dialer;
}

/**
 * Dependências: a permissão só vale se a "mãe" também valer. Desligar a mãe desliga as
 * filhas (sem apagar o ajuste delas: religando a mãe, voltam como estavam).
 */
export const REQUIRES: Partial<Record<Permission, Permission>> = {
  manage_extensions: 'view_extensions',
  view_queue_live: 'view_queues', view_queue_reports: 'view_queues', manage_queues: 'view_queues',
  pause_queue_agents: 'view_queue_live',
  view_dashboard_agents: 'view_dashboard',
  view_transcript: 'play_recording', download_zip: 'download_recording',
};

/** Permissões ajustáveis por usuário (escopo da empresa). */
export const GRANTABLE: Permission[] = [
  'view_extensions', 'manage_extensions',
  'view_queues', 'view_queue_live', 'pause_queue_agents', 'view_queue_reports', 'manage_queues',
  'view_dashboard', 'view_dashboard_agents',
  'view_cdr', 'export_cdr', 'play_recording', 'view_transcript', 'download_recording', 'download_zip',
  'send_to_crm',
  'run_dialer', 'view_dialer', 'manage_dialer', 'export_dialer',
  'manage_access',
];
/** Todas as permissões (mapa enviado ao painel). */
export const ALL_PERMISSIONS: Permission[] = ['provision_company', 'manage_pbx', 'manage_branding', 'manage_roles', ...GRANTABLE];
/** Só o master (escopo all/partner em manage_access) mexe nestas. */
export const MASTER_ONLY: Permission[] = ['manage_access'];

export function isMaster(role: Role): boolean {
  return role === 'SUPER_ADMIN' || role === 'PARTNER_ADMIN';
}

/** O papel já liga esta permissão na empresa inteira? (padrão do interruptor) */
export function roleDefaultOn(role: Role, perm: Permission): boolean {
  return ['company', 'partner', 'all'].includes(permissionScope(role, perm) ?? '');
}

const RANK: Record<DataScope, number> = { self: 0, department: 1, company: 2, partner: 3, all: 4 };

export function permissionScope(role: Role, perm: Permission): DataScope | null {
  return MATRIX[role]?.[perm] ?? null;
}

export function can(role: Role, perm: Permission): boolean {
  return permissionScope(role, perm) !== null;
}

/** Quem está pedindo (o JWT). */
export interface Caller { role: Role; userId: string; companyId: string; deptIds?: string[]; profile?: string | null; emergency?: boolean }

/** Chave estável do perfil do Comunic Chat (ex.: "Super Admin" -> SUPERADMIN). */
export function profileKey(profile?: string | null): string {
  return (profile ?? '').toUpperCase().replace(/[^A-Z]/g, '') || 'SEMPERFIL';
}

export type RuleSource = 'master' | 'role' | 'profile' | 'group' | 'user' | 'company';
type RuleRow = { subjectType: string; subjectId: string; permission: string; allowed: boolean };

/**
 * Decide uma permissão a partir das regras já carregadas. Puro (sem banco), para ser
 * usado tanto no pedido quanto na tela de acessos.
 */
export function decide(
  role: Role, perm: Permission,
  who: { userId: string; deptIds: string[]; profile?: string | null },
  rules: RuleRow[], master = false, feats?: FeatureMap,
): { scope: DataScope | null; source: RuleSource; ruleOn: boolean | null; blockedBy?: Permission } {
  const own = decideOwn(role, perm, who, rules, master);
  const byRole = permissionScope(role, perm);
  const isMasterScope = master || byRole === 'all' || byRole === 'partner';
  const feat = FEATURE_OF[perm];
  if (!isMasterScope && feat && feats && !feats[feat]) return { ...own, scope: null, source: 'company' };
  const parent = REQUIRES[perm];
  if (own.scope && parent && !decide(role, parent, who, rules, master, feats).scope) return { ...own, scope: null, blockedBy: parent };
  return own;
}

/** A decisão da própria permissão, sem olhar dependências. */
function decideOwn(
  role: Role, perm: Permission,
  who: { userId: string; deptIds: string[]; profile?: string | null },
  rules: RuleRow[], master = false,
): { scope: DataScope | null; source: RuleSource; ruleOn: boolean | null } {
  const byRole = permissionScope(role, perm);
  if (master || byRole === 'all' || byRole === 'partner' || !GRANTABLE.includes(perm)) {
    return { scope: byRole, source: byRole === 'all' || byRole === 'partner' || master ? 'master' : 'role', ruleOn: null };
  }
  const mine = rules.filter((r) => r.permission === perm);
  const userRule = mine.find((r) => r.subjectType === 'user' && r.subjectId === who.userId);
  let allowed: boolean | null = null;
  let source: RuleSource = 'role';
  // Só ajuste individual (por usuário). Regras por grupo/função foram desativadas
  // (03/12/2026): as antigas continuam no banco, mas não valem mais.
  if (userRule) { allowed = userRule.allowed; source = 'user'; }
  if (allowed === null) return { scope: byRole, source: 'role', ruleOn: null };
  if (allowed) return { scope: !byRole || RANK.company > RANK[byRole] ? 'company' : byRole, source, ruleOn: true };
  // Desligado tira o acesso por completo (inclusive aos próprios dados).
  return { scope: null, source, ruleOn: false };
}

/** Ajustes individuais desta pessoa (só por usuário: grupo/função não valem mais). */
async function rulesFor(user: Caller): Promise<RuleRow[]> {
  return prisma.accessRule.findMany({
    where: { companyId: user.companyId, subjectType: 'user', subjectId: user.userId },
    select: { subjectType: true, subjectId: true, permission: true, allowed: true },
  });
}

/**
 * Escopo efetivo de uma permissão. Consulta o banco a cada chamada, então qualquer
 * ajuste vale na hora, sem esperar o JWT expirar.
 */
export async function effectiveScope(user: Caller, perm: Permission): Promise<DataScope | null> {
  const own = await ownScope(user, perm);
  const parent = REQUIRES[perm];
  if (own && parent && !(await effectiveScope(user, parent))) return null;
  return own;
}

async function ownScope(user: Caller, perm: Permission): Promise<DataScope | null> {
  const byRole = permissionScope(user.role, perm);
  if (byRole === 'all' || byRole === 'partner' || user.emergency) return byRole;
  // Funcionalidade desligada na empresa: ninguém dela usa.
  const feat = FEATURE_OF[perm];
  if (feat && !(await companyFeatures(user.companyId))[feat]) return null;
  if (!GRANTABLE.includes(perm)) return byRole;
  return decideOwn(user.role, perm, { userId: user.userId, deptIds: user.deptIds ?? [], profile: user.profile }, await rulesFor(user)).scope;
}

/**
 * Grupos cujos dados a pessoa enxerga, dado o escopo efetivo da permissão:
 *   null      -> sem recorte por grupo (empresa inteira, parceiro, tudo)
 *   string[]  -> só esses setores (+ sempre os próprios dados)
 *   'self'    -> só os próprios dados
 * A visibilidade ajustada (user_visibility) substitui o padrão para quem não é master.
 */
export async function visibleGroups(user: Caller, scope: DataScope): Promise<string[] | null | 'self'> {
  if (scope === 'all' || scope === 'partner' || user.emergency) return null;
  const v = await prisma.userVisibility.findUnique({
    where: { companyId_helenaUserId: { companyId: user.companyId, helenaUserId: user.userId } },
  });
  if (v) return v.departmentIds;
  if (scope === 'company') return null;
  if (scope === 'department') return user.deptIds ?? [];
  return 'self';
}

/** Mapa permissão -> escopo efetivo (para o painel esconder o que não pode). */
export async function effectivePermissions(user: Caller): Promise<Partial<Record<Permission, DataScope>>> {
  const all = ALL_PERMISSIONS;
  const out: Partial<Record<Permission, DataScope>> = {};
  for (const p of all) {
    const s = await effectiveScope(user, p);
    if (s) out[p] = s;
  }
  return out;
}

/** Papel derivado só do perfil do Helena (sem platform_role/override). */
export function roleFromProfile(profile?: string | null): Role {
  const p = (profile ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (p === 'SUPERADMIN' || p === 'SUPERADMINISTRADOR' || p === 'SUPERADMINISTRATOR' || p === 'OWNER') return 'COMPANY_ADMIN';
  if (p === 'ADMIN' || p === 'ADMINISTRADOR' || p === 'ADMINISTRATOR') return 'COMPANY_VIEWER';
  return 'AGENT';
}

/** Resolve o papel efetivo: platform_role > role_override > derivado do perfil Helena. */
export async function resolveScope(id: HelenaIdentity): Promise<Scope> {
  const departmentIds = Array.isArray(id.departments)
    ? (id.departments as any[]).map((d) => d?.departmentId).filter(Boolean)
    : [];

  const platform = await prisma.platformRole.findFirst({ where: { helenaUserId: id.userId } });
  if (platform?.role === 'SUPER_ADMIN') {
    return { role: 'SUPER_ADMIN', userId: id.userId, companyId: id.companyId, partnerId: null, departmentIds };
  }
  if (platform?.role === 'PARTNER_ADMIN') {
    return { role: 'PARTNER_ADMIN', userId: id.userId, companyId: id.companyId, partnerId: platform.partnerId, departmentIds };
  }

  const override = await prisma.roleOverride.findUnique({
    where: { companyId_helenaUserId: { companyId: id.companyId, helenaUserId: id.userId } },
  });
  if (override) {
    return { role: override.role as Role, userId: id.userId, companyId: id.companyId, departmentIds };
  }

  return { role: roleFromProfile(id.profile), userId: id.userId, companyId: id.companyId, departmentIds };
}
