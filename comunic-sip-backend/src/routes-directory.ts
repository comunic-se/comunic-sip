// Diretório de ramais da empresa (transferência e aba Contatos → Ramais da extensão).
// Fonte: vínculos atendente → ramal do Comunic.SIP + nomes vindos do Helena.
// Qualquer usuário autenticado vê só a própria empresa.
import type { FastifyInstance } from 'fastify';
import { prisma } from './db.js';
import { requireAuth, type PanelToken } from './auth.js';
import { listAgentsCached } from './helena-admin.js';
import { getPresence, setPresence, PRESENCE_MODES, type PresenceMode } from './presence.js';
import { LIMITS } from './rate-limit.js';

export async function registerDirectoryRoutes(app: FastifyInstance): Promise<void> {
  // Batimento da extensão: { status: 'online' | 'offline', mode?, reason? }. Só vale para o próprio usuário.
  // mode: available · busy (em ligação) · away · paused. Extensão antiga não manda: vale available.
  app.post('/v1/presence', { preHandler: requireAuth(), config: LIMITS.presence }, async (req, reply) => {
    const user = req.user as PanelToken;
    const body = (req.body ?? {}) as { status?: unknown; mode?: unknown; reason?: unknown };
    const status = body.status;
    if (status !== 'online' && status !== 'offline') return reply.code(400).send({ error: 'status inválido' });
    if (body.mode !== undefined && !PRESENCE_MODES.includes(body.mode as PresenceMode)) {
      return reply.code(400).send({ error: 'mode inválido' });
    }
    const mode = body.mode as PresenceMode | undefined;
    const reason = typeof body.reason === 'string' && mode === 'paused' ? body.reason.slice(0, 60) : undefined;
    const link = await prisma.extensionLink.findUnique({
      where: { companyId_helenaUserId: { companyId: user.companyId, helenaUserId: user.userId } },
    });
    setPresence(user.companyId, user.userId, status, link?.extensionNumber, mode, reason);
    // Ramal vinculado agora: a extensão compara com o que está registrado e troca/desconecta
    // sozinha quando o vínculo muda no painel.
    return { ok: true, extension: link?.extensionNumber ?? null };
  });

  app.get('/v1/directory', { preHandler: requireAuth() }, async (req, reply) => {
    const user = req.user as PanelToken;
    const company = await prisma.company.findUnique({ where: { id: user.companyId } });
    if (!company) return reply.code(404).send({ error: 'empresa não encontrada' });

    const links = await prisma.extensionLink.findMany({ where: { companyId: company.id } });
    let names = new Map<string, { name?: string; email?: string }>();
    if (company.helenaApiTokenEnc) {
      try {
        const agents = await listAgentsCached(company.id, company.helenaApiTokenEnc);
        names = new Map(agents.map((a) => [a.userId, { name: a.name, email: a.email }]));
      } catch (e) {
        req.log.warn(e, 'diretório: falha ao buscar nomes no Helena; seguindo só com ramais');
      }
    }
    const items = links
      .map((l) => ({
        extension: l.extensionNumber,
        name: names.get(l.helenaUserId)?.name || `Ramal ${l.extensionNumber}`,
        me: l.helenaUserId === user.userId,
        // Conectado = extensão registrada no PBX há pouco (mesma regra do painel).
        status: getPresence(company.id, l.helenaUserId).status,
        // Disponível · Ocupado · Ausente · Em pausa (só quando conectado)
        mode: getPresence(company.id, l.helenaUserId).mode ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    return { items };
  });
}
