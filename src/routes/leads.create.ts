import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { CreateLeadSchema } from '../lib/schemas';
import { getPool, withTransaction } from '../lib/db';
import { normalizeEmail, normalizePhone, hashPhone, hashPayload, verifyHmac } from '../lib/normalize';
import { scoreLead } from '../engine/scoring';

const HMAC_SECRET = process.env.LEAD_HMAC_SECRET ?? '';

export async function leadsCreateRoute(app: FastifyInstance): Promise<void> {

  app.post('/leads', {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req: FastifyRequest, reply: FastifyReply) => {

    // ----------------------------------------------------------
    // 1. Vérification HMAC (anti-spam, requêtes signées côté front)
    // ----------------------------------------------------------
    if (HMAC_SECRET) {
      const timestamp = req.headers['x-timestamp'] as string;
      const signature = req.headers['x-signature'] as string;

      if (!timestamp || !signature) {
        return reply.status(401).send({ error: 'Signature manquante (x-timestamp, x-signature)' });
      }

      const rawBody = JSON.stringify(req.body);
      if (!verifyHmac(HMAC_SECRET, timestamp, rawBody, signature)) {
        return reply.status(401).send({ error: 'Signature invalide ou expirée' });
      }
    }

    // ----------------------------------------------------------
    // 2. Idempotency-Key
    // ----------------------------------------------------------
    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;

    if (idempotencyKey) {
      const pool = getPool();
      const existing = await pool.query<{
        response_status: number;
        response_body: object;
        request_hash: string;
      }>(
        `SELECT response_status, response_body, request_hash
         FROM idempotency_keys
         WHERE key = $1 AND expires_at > NOW()`,
        [idempotencyKey]
      );

      if (existing.rowCount && existing.rowCount > 0) {
        const stored = existing.rows[0];
        const currentHash = hashPayload(req.body);

        // Payload différent avec même clé → 422
        if (stored.request_hash !== currentHash) {
          return reply.status(422).send({
            error: 'Idempotency-Key déjà utilisée avec un payload différent',
          });
        }

        // Même payload → réponse cachée
        return reply
          .status(stored.response_status)
          .header('x-idempotency-replay', 'true')
          .send(stored.response_body);
      }
    }

    // ----------------------------------------------------------
    // 3. Validation Zod
    // ----------------------------------------------------------
    const parsed = CreateLeadSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation échouée', details: parsed.error.flatten() });
    }
    const body = parsed.data;

    // ----------------------------------------------------------
    // 4. Normalisation téléphone + hash
    // ----------------------------------------------------------
    const e164 = normalizePhone(body.telephone);
    if (!e164) {
      return reply.status(400).send({ error: 'Numéro de téléphone invalide ou non normalisable' });
    }
    const telHash = hashPhone(e164);
    const emailNorm = normalizeEmail(body.email);

    // ----------------------------------------------------------
    // 5. Calcul du score initial
    // ----------------------------------------------------------
    const score = scoreLead({ apportCents: body.apportCents, zone: body.zone, secteur: body.secteur });

    // ----------------------------------------------------------
    // 6. Insertion en base (transaction)
    // ----------------------------------------------------------
    const responseBody = await withTransaction(async (client) => {
      const res = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO leads
           (nom, email, email_normalise, telephone_hash, secteur, apport_cents, zone,
            score, statut, source_utm)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
         RETURNING id, created_at`,
        [
          body.nom,
          body.email,
          emailNorm,
          telHash,
          body.secteur,
          body.apportCents,
          body.zone,
          score,
          body.sourceUtm ? JSON.stringify(body.sourceUtm) : null,
        ]
      );

      const lead = res.rows[0];

      await client.query(
        `INSERT INTO audit_log (event_type, lead_id, payload, created_at)
         VALUES ('lead_created', $1, $2, $3)`,
        [lead.id, JSON.stringify({ score, source: body.sourceUtm }), lead.created_at]
      );

      return { id: lead.id, score, statut: 'pending', createdAt: lead.created_at };
    });

    // ----------------------------------------------------------
    // 7. Stocker la clé d'idempotence (hors transaction principale)
    // ----------------------------------------------------------
    if (idempotencyKey) {
      const pool = getPool();
      await pool.query(
        `INSERT INTO idempotency_keys (key, endpoint, request_hash, response_status, response_body, lead_id)
         VALUES ($1, 'POST /leads', $2, 201, $3, $4)
         ON CONFLICT (key) DO NOTHING`,
        [idempotencyKey, hashPayload(req.body), JSON.stringify(responseBody), responseBody.id]
      );
    }

    return reply.status(201).send(responseBody);
  });
}
