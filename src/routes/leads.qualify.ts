import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { QualifyLeadSchema } from '../lib/schemas';
import { withTransaction, getPool } from '../lib/db';
import { runDistributionEngine } from '../engine/distribution';

export async function leadsQualifyRoute(app: FastifyInstance): Promise<void> {

  /**
   * POST /leads/:id/qualify
   * Authentifié (téléprospectrice interne).
   * Met à jour le score/notes, déclenche le moteur de distribution.
   */
  app.post('/leads/:id/qualify', async (req: FastifyRequest<{
    Params: { id: string };
  }>, reply: FastifyReply) => {

    const { id } = req.params;
    const parsed = QualifyLeadSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation échouée', details: parsed.error.flatten() });
    }
    const body = parsed.data;

    // Vérifier que le lead existe avant d'entrer en transaction
    const pool = getPool();
    const checkRes = await pool.query('SELECT id FROM leads WHERE id = $1', [id]);
    if (checkRes.rowCount === 0) {
      return reply.status(404).send({ error: `Lead ${id} introuvable` });
    }

    // ----------------------------------------------------------
    // Transaction principale : READ COMMITTED + FOR UPDATE
    // ----------------------------------------------------------
    const result = await withTransaction(async (client) => {
      // Mise à jour optionnelle du score/notes AVANT la distribution
      if (body.score || body.notes) {
        await client.query(
          `UPDATE leads
           SET score = COALESCE($1::lead_score, score),
               notes = COALESCE($2, notes)
           WHERE id = $3 AND statut = 'pending'`,
          [body.score ?? null, body.notes ?? null, id]
        );
      }

      return runDistributionEngine(client, id, body.referenceTs);
    }, 'READ COMMITTED');

    // Rafraîchir la vue matérialisée de façon non-bloquante
    setImmediate(() => {
      pool.query('REFRESH MATERIALIZED VIEW CONCURRENTLY mv_quota_mensuel').catch(() => {
        // Non critique : la VM est un cache, la source de vérité reste lead_distributions
      });
    });

    return reply.status(200).send(result);
  });
}
