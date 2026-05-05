import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PaginationSchema, DisputeSchema } from '../lib/schemas';
import { getPool, withTransaction } from '../lib/db';

export async function franchisorRoutes(app: FastifyInstance): Promise<void> {

  // ============================================================
  // GET /franchisors/:id/leads
  // Liste paginée par cursor des leads distribués à un franchiseur
  // ============================================================
  app.get('/franchisors/:id/leads', async (req: FastifyRequest<{
    Params: { id: string };
  }>, reply: FastifyReply) => {

    const { id } = req.params;
    const parsed = PaginationSchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Paramètres invalides', details: parsed.error.flatten() });
    }
    const { cursor, limit, statut, secteur, dateDebut, dateFin } = parsed.data;

    // Vérifier que le franchiseur existe
    const pool = getPool();
    const fRes = await pool.query('SELECT id FROM franchisors WHERE id = $1', [id]);
    if (fRes.rowCount === 0) {
      return reply.status(404).send({ error: 'Franchiseur introuvable' });
    }

    // Pagination par cursor (created_at + id pour déterminisme)
    // Cursor = base64(JSON({ created_at, id }))
    let cursorCondition = '';
    const params: (string | number)[] = [id, limit + 1];
    let paramIdx = 3;

    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as {
          created_at: string;
          id: string;
        };
        cursorCondition = `AND (d.created_at, d.id) < ($${paramIdx}::TIMESTAMPTZ, $${paramIdx + 1}::UUID)`;
        params.push(decoded.created_at, decoded.id);
        paramIdx += 2;
      } catch {
        return reply.status(400).send({ error: 'Cursor invalide' });
      }
    }

    const conditions: string[] = [`d.franchisor_id = $1`, cursorCondition].filter(Boolean);

    if (statut) {
      conditions.push(`d.statut = $${paramIdx}::distribution_status`);
      params.push(statut);
      paramIdx++;
    }
    if (secteur) {
      conditions.push(`l.secteur = $${paramIdx}`);
      params.push(secteur);
      paramIdx++;
    }
    if (dateDebut) {
      conditions.push(`d.created_at >= $${paramIdx}::TIMESTAMPTZ`);
      params.push(dateDebut);
      paramIdx++;
    }
    if (dateFin) {
      conditions.push(`d.created_at <= $${paramIdx}::TIMESTAMPTZ`);
      params.push(dateFin);
      paramIdx++;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = await pool.query<{
      distribution_id: string;
      lead_id: string;
      nom: string;
      secteur: string;
      zone: string;
      score: string;
      prix_facture_cents: number;
      statut: string;
      dispute_window_ends_at: Date;
      created_at: Date;
    }>(
      `SELECT
         d.id AS distribution_id,
         l.id AS lead_id,
         l.nom,
         l.secteur,
         l.zone,
         l.score,
         d.prix_facture_cents,
         d.statut,
         d.dispute_window_ends_at,
         d.created_at
       FROM lead_distributions d
       JOIN leads l ON l.id = d.lead_id
       ${where}
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT $2`,
      params
    );

    const data = rows.rows;
    const hasMore = data.length > limit;
    if (hasMore) data.pop();

    const nextCursor = hasMore && data.length > 0
      ? Buffer.from(JSON.stringify({
          created_at: data[data.length - 1].created_at,
          id: data[data.length - 1].distribution_id,
        })).toString('base64')
      : null;

    return reply.send({ data, nextCursor, hasMore });
  });

  // ============================================================
  // POST /distributions/:id/dispute
  // Contestation d'un lead par le franchiseur (fenêtre 7j)
  // ============================================================
  app.post('/distributions/:id/dispute', async (req: FastifyRequest<{
    Params: { id: string };
  }>, reply: FastifyReply) => {

    const { id } = req.params;
    const parsed = DisputeSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation échouée', details: parsed.error.flatten() });
    }
    const body = parsed.data;

    const result = await withTransaction(async (client) => {
      // Récupérer la distribution avec verrou
      const distRes = await client.query<{
        id: string;
        lead_id: string;
        franchisor_id: string;
        statut: string;
        dispute_window_ends_at: Date;
        prix_facture_cents: number;
      }>(
        `SELECT id, lead_id, franchisor_id, statut, dispute_window_ends_at, prix_facture_cents
         FROM lead_distributions
         WHERE id = $1
         FOR UPDATE`,
        [id]
      );

      if (distRes.rowCount === 0) {
        throw Object.assign(new Error('Distribution introuvable'), { statusCode: 404 });
      }

      const dist = distRes.rows[0];

      if (dist.statut !== 'delivered') {
        throw Object.assign(
          new Error(`Distribution déjà en statut ${dist.statut}, contestation impossible`),
          { statusCode: 409 }
        );
      }

      const nowRes = await client.query<{ now: Date }>('SELECT NOW() AS now');
      const now = nowRes.rows[0].now;

      if (now > dist.dispute_window_ends_at) {
        throw Object.assign(
          new Error(`Fenêtre de contestation expirée le ${dist.dispute_window_ends_at.toISOString()}`),
          { statusCode: 410 }
        );
      }

      // Créer la dispute
      const disputeRes = await client.query<{ id: string }>(
        `INSERT INTO disputes
           (distribution_id, franchisor_id, motif, statut, created_at)
         VALUES ($1, $2, $3, 'open', $4)
         ON CONFLICT (distribution_id) DO NOTHING
         RETURNING id`,
        [id, dist.franchisor_id, body.motif, now]
      );

      if (disputeRes.rowCount === 0) {
        throw Object.assign(new Error('Une contestation existe déjà pour cette distribution'), { statusCode: 409 });
      }

      // Immutabilité : on ne UPDATE pas la distribution existante.
      // On marque la distribution comme disputed via UPDATE (seul champ de statut modifiable).
      // Note : dans un système strictement immutable, on créerait une entrée de compensation.
      // Ici on accepte cet UPDATE car 'statut' est un champ de workflow, pas de données métier.
      await client.query(
        `UPDATE lead_distributions SET statut = 'disputed' WHERE id = $1`,
        [id]
      );

      await client.query(
        `INSERT INTO audit_log (event_type, lead_id, franchisor_id, distribution_id, payload, created_at)
         VALUES ('distribution_disputed', $1, $2, $3, $4, $5)`,
        [
          dist.lead_id,
          dist.franchisor_id,
          id,
          JSON.stringify({ motif: body.motif, details: body.details }),
          now,
        ]
      );

      return { disputeId: disputeRes.rows[0].id, distributionId: id, statut: 'disputed' };
    });

    return reply.status(201).send(result);
  });

  // ============================================================
  // GET /franchisors/:id/billing
  // Synthèse facturable du mois en cours (strictement reproductible)
  // ============================================================
  app.get('/franchisors/:id/billing', async (req: FastifyRequest<{
    Params: { id: string };
    Querystring: { mois?: string }; // YYYY-MM, défaut = mois courant Paris
  }>, reply: FastifyReply) => {

    const { id } = req.params;
    const pool = getPool();

    // Mois de référence en heure Paris
    // On calcule les bornes côté PostgreSQL pour éviter tout biais JS/TZ
    const moisParam = (req.query as { mois?: string }).mois;

    const bornesRes = await pool.query<{
      debut: Date;
      fin: Date;
      mois_label: string;
    }>(
      moisParam
        ? `SELECT
             ($1::TEXT || '-01')::TIMESTAMPTZ AT TIME ZONE 'Europe/Paris' AS debut,
             (($1::TEXT || '-01')::DATE + INTERVAL '1 month')::TIMESTAMPTZ AT TIME ZONE 'Europe/Paris' AS fin,
             $1 AS mois_label`
        : `SELECT
             DATE_TRUNC('month', NOW() AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'Europe/Paris' AS debut,
             (DATE_TRUNC('month', NOW() AT TIME ZONE 'Europe/Paris') + INTERVAL '1 month') AT TIME ZONE 'Europe/Paris' AS fin,
             TO_CHAR(NOW() AT TIME ZONE 'Europe/Paris', 'YYYY-MM') AS mois_label`,
      moisParam ? [moisParam] : []
    );

    const { debut, fin, mois_label } = bornesRes.rows[0];

    // Calcul reproductible : on interroge la source de vérité (lead_distributions),
    // pas la vue matérialisée (qui peut avoir un refresh en retard).
    const billingRes = await pool.query<{
      leads_distribues: string;
      leads_contestes: string;
      leads_rembourses: string;
      total_du_cents: string;
      total_conteste_cents: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE statut IN ('delivered', 'disputed', 'refunded')) AS leads_distribues,
         COUNT(*) FILTER (WHERE statut = 'disputed')                              AS leads_contestes,
         COUNT(*) FILTER (WHERE statut = 'refunded')                              AS leads_rembourses,
         COALESCE(SUM(prix_facture_cents) FILTER (WHERE statut = 'delivered'), 0) AS total_du_cents,
         COALESCE(SUM(prix_facture_cents) FILTER (WHERE statut = 'disputed'), 0)  AS total_conteste_cents
       FROM lead_distributions
       WHERE franchisor_id = $1
         AND created_at >= $2
         AND created_at < $3`,
      [id, debut, fin]
    );

    const billing = billingRes.rows[0];

    return reply.send({
      franchiseurId: id,
      mois: mois_label,
      leadsDistribues:  parseInt(billing.leads_distribues),
      leadsContestes:   parseInt(billing.leads_contestes),
      leadsRembourses:  parseInt(billing.leads_rembourses),
      totalDuCents:     parseInt(billing.total_du_cents),
      totalContesteCents: parseInt(billing.total_conteste_cents),
      // Net payable = distribués - remboursés (contestés en attente de résolution)
      totalNetCents:    parseInt(billing.total_du_cents),
    });
  });
}
