/**
 * Tests d'intégration – nécessitent une PostgreSQL réelle.
 *
 * Pour lancer en local :
 *   docker-compose up -d db
 *   npm run test:integration
 *
 * Avec Testcontainers (CI) : le conteneur PostgreSQL est démarré automatiquement.
 *
 * Les tests vérifient :
 *   1. Absence de doublons de distribution en cas d'appels concurrents (race condition)
 *   2. Reproductibilité bit-pour-bit de la facturation
 */

import { Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

// Helper : créer un pool de test
function makePool(): Pool {
  return new Pool({
    host:     process.env.PGHOST     ?? 'localhost',
    port:     parseInt(process.env.PGPORT ?? '5432'),
    database: process.env.PGDATABASE ?? 'openfranchise_test',
    user:     process.env.PGUSER     ?? 'postgres',
    password: process.env.PGPASSWORD ?? 'postgres',
  });
}

// Helper : appliquer les migrations
async function applyMigrations(pool: Pool): Promise<void> {
  const migrationPath = path.join(__dirname, '../../migrations/001_initial.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  await pool.query(sql);
}

// Helper : insérer un franchiseur de test
async function insertFranchisor(pool: Pool, overrides: Partial<{
  secteur: string;
  apport_min: number;
  zones: string[];
  quota: number;
  exclusivite: boolean;
  prix_cpl: number;
}> = {}): Promise<string> {
  const secteur   = overrides.secteur  ?? 'Restauration';
  const apportMin = overrides.apport_min ?? 0;
  const zones     = overrides.zones    ?? ['75'];
  const quota     = overrides.quota    ?? 10;
  const excl      = overrides.exclusivite ?? false;
  const prix      = overrides.prix_cpl ?? 5000;

  const res = await pool.query<{ id: string }>(
    `INSERT INTO franchisors
       (raison_sociale, secteur, apport_minimum_cents, zones_acceptees, quota_mensuel,
        exclusivite_sectorielle, subscription_status)
     VALUES ($1, $2, $3, $4, $5, $6, 'active')
     RETURNING id`,
    [`Franchiseur Test ${Math.random()}`, secteur, apportMin, zones, quota, excl]
  );
  const id = res.rows[0].id;

  await pool.query(
    `INSERT INTO franchisor_pricing (franchisor_id, secteur, prix_cpl_cents, actif)
     VALUES ($1, $2, $3, TRUE)`,
    [id, secteur, prix]
  );

  return id;
}

// Helper : insérer un lead de test
async function insertLead(pool: Pool, overrides: Partial<{
  secteur: string;
  zone: string;
  apport_cents: number;
}> = {}): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO leads
       (nom, email, email_normalise, telephone_hash, secteur, apport_cents, zone, score, statut)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'warm', 'pending')
     RETURNING id`,
    [
      'Test User',
      `test_${Math.random()}@example.com`,
      `testnorm_${Math.random()}@example.com`,
      `hash_${Math.random()}`,
      overrides.secteur ?? 'Restauration',
      overrides.apport_cents ?? 5_000_000,
      overrides.zone ?? '75',
    ]
  );
  return res.rows[0].id;
}

// ============================================================
// Import du moteur
// ============================================================
import { withTransaction } from '../../src/lib/db';
// On remplace le pool par notre pool de test
jest.mock('../../src/lib/db', () => {
  let testPool: Pool;
  return {
    getPool: () => testPool,
    withTransaction: async (fn: Parameters<typeof withTransaction>[0], isolation = 'READ COMMITTED') => {
      const client = await testPool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    closePool: async () => testPool?.end(),
    __setPool: (p: Pool) => { testPool = p; },
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const dbMock = require('../../src/lib/db');

import { runDistributionEngine } from '../../src/engine/distribution';

let pool: Pool;

beforeAll(async () => {
  pool = makePool();
  dbMock.__setPool(pool);

  // Créer un schéma de test propre
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await applyMigrations(pool);
}, 30_000);

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  // Nettoyer les données entre chaque test
  await pool.query(`
    TRUNCATE audit_log, disputes, lead_distributions, leads, idempotency_keys,
             franchisor_pricing, franchisors RESTART IDENTITY CASCADE
  `);
});

// ============================================================
// TEST 1 : Race condition – deux qualifications simultanées sur
// le dernier slot de quota d'un franchiseur
// ============================================================
describe('Race condition – quota', () => {
  test(
    'Deux leads qualifiés en parallèle ne dépassent pas le quota de 1',
    async () => {
      // Franchiseur avec quota = 1 (un seul lead accepté par mois)
      const franchiseurId = await insertFranchisor(pool, { quota: 1 });
      const lead1Id = await insertLead(pool);
      const lead2Id = await insertLead(pool);

      // Lancer les deux qualifications en parallèle
      const [res1, res2] = await Promise.allSettled([
        withTransaction(client => runDistributionEngine(client, lead1Id)),
        withTransaction(client => runDistributionEngine(client, lead2Id)),
      ]);

      // Compter les distributions effectives vers ce franchiseur
      const distRes = await pool.query<{ count: string }>(
        `SELECT COUNT(*) FROM lead_distributions WHERE franchisor_id = $1`,
        [franchiseurId]
      );
      const count = parseInt(distRes.rows[0].count);

      expect(count).toBeLessThanOrEqual(1);
      expect([res1.status, res2.status]).toContain('fulfilled');

      // Au moins un lead doit avoir été distribué
      const distAny = await pool.query<{ count: string }>(
        `SELECT COUNT(*) FROM lead_distributions`
      );
      expect(parseInt(distAny.rows[0].count)).toBeGreaterThanOrEqual(1);
    },
    15_000
  );
});

// ============================================================
// TEST 2 : Idempotence – qualifier deux fois le même lead
// ============================================================
describe('Idempotence – double qualification', () => {
  test(
    'Qualifier deux fois le même lead ne crée pas de doublons',
    async () => {
      await insertFranchisor(pool);
      const leadId = await insertLead(pool);

      // Première qualification
      const res1 = await withTransaction(client =>
        runDistributionEngine(client, leadId)
      );

      // Deuxième qualification (simuler un double appel)
      const res2 = await withTransaction(client =>
        runDistributionEngine(client, leadId)
      );

      // Vérifier qu'on n'a pas de doublons
      const distRes = await pool.query<{ count: string }>(
        `SELECT COUNT(*) FROM lead_distributions WHERE lead_id = $1`,
        [leadId]
      );
      const count = parseInt(distRes.rows[0].count);

      // Doit avoir exactement autant de distributions que le premier appel
      expect(count).toBe(res1.distributions.length);
      expect(res2.statut).toBe('already_processed');
    },
    10_000
  );
});

// ============================================================
// TEST 3 : Reproductibilité de la facturation (non-régression)
// ============================================================
describe('Billing – reproductibilité', () => {
  test(
    'Le total facturable est identique d\'une exécution à l\'autre pour un jeu de données figé',
    async () => {
      // Jeu de données figé
      const f1Id = await insertFranchisor(pool, { prix_cpl: 8000, quota: 20 });
      const f2Id = await insertFranchisor(pool, { prix_cpl: 5000, quota: 20 });

      // Créer des distributions figées avec des timestamps fixés
      const REFERENCE_TS = '2024-02-15T10:00:00Z';

      await pool.query(
        `INSERT INTO lead_distributions
           (lead_id, franchisor_id, prix_facture_cents, statut, dispute_window_ends_at, created_at)
         VALUES
           ((SELECT id FROM leads LIMIT 1), $1, 8000, 'delivered', $2::TIMESTAMPTZ + INTERVAL '7 days', $2::TIMESTAMPTZ),
           ((SELECT id FROM leads LIMIT 1 OFFSET 0), $3, 5000, 'delivered', $2::TIMESTAMPTZ + INTERVAL '7 days', $2::TIMESTAMPTZ)
         ON CONFLICT DO NOTHING`,
        [f1Id, REFERENCE_TS, f2Id]
      );

      // On va créer deux leads distincts pour avoir deux distributions
      const l1 = await insertLead(pool);
      const l2 = await insertLead(pool);

      await pool.query(
        `INSERT INTO lead_distributions
           (lead_id, franchisor_id, prix_facture_cents, statut, dispute_window_ends_at, created_at)
         VALUES ($1, $2, 8000, 'delivered', $3::TIMESTAMPTZ + INTERVAL '7 days', $3::TIMESTAMPTZ),
                ($4, $5, 5000, 'delivered', $3::TIMESTAMPTZ + INTERVAL '7 days', $3::TIMESTAMPTZ)`,
        [l1, f1Id, REFERENCE_TS, l2, f2Id]
      );

      // Calcul de la facturation (requête identique à l'endpoint)
      async function computeBilling(franchiseurId: string): Promise<number> {
        const res = await pool.query<{ total: string }>(
          `SELECT COALESCE(SUM(prix_facture_cents) FILTER (WHERE statut = 'delivered'), 0) AS total
           FROM lead_distributions
           WHERE franchisor_id = $1
             AND created_at >= '2024-02-01T00:00:00+01:00'::TIMESTAMPTZ
             AND created_at < '2024-03-01T00:00:00+01:00'::TIMESTAMPTZ`,
          [franchiseurId]
        );
        return parseInt(res.rows[0].total);
      }

      const total1_run1 = await computeBilling(f1Id);
      const total1_run2 = await computeBilling(f1Id);
      const total2_run1 = await computeBilling(f2Id);
      const total2_run2 = await computeBilling(f2Id);

      // Reproductibilité stricte
      expect(total1_run1).toBe(total1_run2);
      expect(total2_run1).toBe(total2_run2);
      expect(total1_run1).toBe(8000); // un lead × 8000 cents
      expect(total2_run1).toBe(5000); // un lead × 5000 cents
    },
    10_000
  );
});
