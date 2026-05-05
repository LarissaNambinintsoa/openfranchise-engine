import { PoolClient } from 'pg';
import { scoreLead, LeadScore } from './scoring';

/**
 * ============================================================
 * MOTEUR DE DISTRIBUTION – Pièce maîtresse
 * ============================================================
 *
 * Isolation transactionnelle : READ COMMITTED + SELECT FOR UPDATE (row-level locking)
 *
 * Pourquoi pas SERIALIZABLE ?
 *   - SERIALIZABLE détecte les anomalies de sérialisation et rollback en cas de conflit,
 *     ce qui forcerait l'appelant à retry et complique le code client.
 *   - READ COMMITTED + SELECT FOR UPDATE sur franchisors (pour le quota) donne les
 *     mêmes garanties anti-race-condition sur les lignes qu'on touche, sans le coût
 *     des prédicats sérialisables sur toute la transaction.
 *   - Le verrou est posé AVANT le calcul du quota, donc deux transactions concurrentes
 *     sur le même franchiseur se sérialisent proprement.
 *
 * Idempotence :
 *   - Vérification de lead.statut au début : si déjà 'distributed' ou 'unmatched',
 *     on retourne le résultat existant sans rien toucher.
 *   - La contrainte UNIQUE (lead_id, franchisor_id) sur lead_distributions est
 *     le filet de sécurité côté base.
 */

export interface DistributionResult {
  leadId: string;
  distributions: Array<{
    franchiseurId: string;
    raisonSociale: string;
    prixCents: number;
  }>;
  exclusions: Array<{
    franchiseurId: string;
    raisonSociale: string;
    raison: string;
  }>;
  statut: 'distributed' | 'unmatched' | 'already_processed';
}

const MAX_FRANCHISEURS = parseInt(process.env.MAX_FRANCHISEURS_PAR_LEAD ?? '3');

export async function runDistributionEngine(
  client: PoolClient,
  leadId: string,
  /** Horloge injectable pour les tests (évite de dépendre de Date.now() JS) */
  referenceTs?: string
): Promise<DistributionResult> {

  // ----------------------------------------------------------
  // 0. Récupérer le lead et vérifier l'idempotence
  // ----------------------------------------------------------
  const leadRes = await client.query<{
    id: string;
    secteur: string;
    apport_cents: number;
    zone: string;
    statut: string;
    score: LeadScore | null;
    email_normalise: string;
    telephone_hash: string;
  }>(
    `SELECT id, secteur, apport_cents, zone, statut, score,
            email_normalise, telephone_hash
     FROM leads
     WHERE id = $1
     FOR UPDATE`,  // verrouiller le lead lui-même
    [leadId]
  );

  if (leadRes.rowCount === 0) {
    throw new Error(`Lead ${leadId} introuvable`);
  }

  const lead = leadRes.rows[0];

  // Idempotence : déjà traité
  if (lead.statut === 'distributed' || lead.statut === 'unmatched') {
    const existingDist = await client.query<{
      franchisor_id: string;
      raison_sociale: string;
      prix_facture_cents: number;
    }>(
      `SELECT d.franchisor_id, f.raison_sociale, d.prix_facture_cents
       FROM lead_distributions d
       JOIN franchisors f ON f.id = d.franchisor_id
       WHERE d.lead_id = $1`,
      [leadId]
    );

    return {
      leadId,
      distributions: existingDist.rows.map(r => ({
        franchiseurId: r.franchisor_id,
        raisonSociale: r.raison_sociale,
        prixCents: r.prix_facture_cents,
      })),
      exclusions: [],
      statut: 'already_processed',
    };
  }

  // Timestamp de référence : côté PostgreSQL, jamais côté JS
  const tsQuery = referenceTs
    ? `SELECT $1::TIMESTAMPTZ AS now`
    : `SELECT NOW() AS now`;
  const tsParams = referenceTs ? [referenceTs] : [];
  const tsRes = await client.query<{ now: Date }>(tsQuery, tsParams);
  const nowPg = tsRes.rows[0].now;

  // ----------------------------------------------------------
  // 1. Récupérer tous les franchiseurs candidats
  //    Critères d'éligibilité de base (sans quota ni doublon)
  // ----------------------------------------------------------
  const candidatsRes = await client.query<{
    id: string;
    raison_sociale: string;
    secteur: string;
    apport_minimum_cents: number;
    quota_mensuel: number;
    exclusivite_sectorielle: boolean;
    prix_cpl_cents: number | null;
    created_at: Date;
  }>(
    `SELECT
       f.id,
       f.raison_sociale,
       f.secteur,
       f.apport_minimum_cents,
       f.quota_mensuel,
       f.exclusivite_sectorielle,
       f.created_at,
       p.prix_cpl_cents
     FROM franchisors f
     LEFT JOIN franchisor_pricing p
       ON p.franchisor_id = f.id
      AND p.secteur = f.secteur
      AND p.actif = TRUE
     WHERE f.subscription_status = 'active'
       AND f.secteur = $1
       AND f.apport_minimum_cents <= $2
       AND $3 = ANY(f.zones_acceptees)
     FOR UPDATE OF f`,
    [lead.secteur, lead.apport_cents, lead.zone]
  );

  const candidats = candidatsRes.rows;
  const exclusions: DistributionResult['exclusions'] = [];

  if (candidats.length === 0) {
    await markLeadUnmatched(client, leadId, nowPg, [], exclusions);
    return { leadId, distributions: [], exclusions, statut: 'unmatched' };
  }

  // ----------------------------------------------------------
  // 2. Filtrer par quota mensuel (calculé en heure Paris)
  //    Le SELECT FOR UPDATE ci-dessus garantit qu'aucune autre
  //    transaction concurrente ne peut modifier le quota de ces
  //    franchiseurs en même temps.
  // ----------------------------------------------------------
  const franchiseursAvecQuota: typeof candidats = [];

  for (const f of candidats) {
    const quotaRes = await client.query<{ restant: number }>(
      `SELECT quota_restant($1, $2) AS restant`,
      [f.id, nowPg]
    );
    const restant = quotaRes.rows[0].restant;

    if (restant <= 0) {
      exclusions.push({
        franchiseurId: f.id,
        raisonSociale: f.raison_sociale,
        raison: `quota_mensuel_atteint (quota=${f.quota_mensuel}, restant=${restant})`,
      });
    } else {
      franchiseursAvecQuota.push(f);
    }
  }

  if (franchiseursAvecQuota.length === 0) {
    await markLeadUnmatched(client, leadId, nowPg, candidats.map(c => c.id), exclusions);
    return { leadId, distributions: [], exclusions, statut: 'unmatched' };
  }

  // ----------------------------------------------------------
  // 3. Exclure les doublons : même (email_normalise OU telephone_hash)
  //    ET lead distribué à ce franchiseur dans les 90 derniers jours
  // ----------------------------------------------------------
  const franchiseursSansDoublons: typeof franchiseursAvecQuota = [];

  for (const f of franchiseursAvecQuota) {
    const doublon = await client.query<{ existe: boolean }>(
      `SELECT EXISTS(
         SELECT 1
         FROM lead_distributions d
         JOIN leads l ON l.id = d.lead_id
         WHERE d.franchisor_id = $1
           AND d.created_at >= ($2::TIMESTAMPTZ - INTERVAL '90 days')
           AND (
             l.email_normalise = $3
             OR l.telephone_hash = $4
           )
       ) AS existe`,
      [f.id, nowPg, lead.email_normalise, lead.telephone_hash]
    );

    if (doublon.rows[0].existe) {
      exclusions.push({
        franchiseurId: f.id,
        raisonSociale: f.raison_sociale,
        raison: 'doublon_90j (même email normalisé ou même téléphone hash)',
      });
    } else {
      franchiseursSansDoublons.push(f);
    }
  }

  if (franchiseursSansDoublons.length === 0) {
    await markLeadUnmatched(client, leadId, nowPg, candidats.map(c => c.id), exclusions);
    return { leadId, distributions: [], exclusions, statut: 'unmatched' };
  }

  // ----------------------------------------------------------
  // 4. Tri par priorité :
  //    1. Exclusivité sectorielle
  //    2. Prix CPL décroissant (revenu maximal pour OpenFranchise)
  //    3. Ancienneté d'abonnement (created_at croissant = plus ancien = prioritaire)
  // ----------------------------------------------------------
  const tries = [...franchiseursSansDoublons].sort((a, b) => {
    // Exclusivité en premier
    if (a.exclusivite_sectorielle && !b.exclusivite_sectorielle) return -1;
    if (!a.exclusivite_sectorielle && b.exclusivite_sectorielle) return 1;

    // CPL décroissant (null → 0)
    const prixA = a.prix_cpl_cents ?? 0;
    const prixB = b.prix_cpl_cents ?? 0;
    if (prixB !== prixA) return prixB - prixA;

    // Ancienneté croissante
    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  });

  const selectionnes = tries.slice(0, MAX_FRANCHISEURS);
  const nonSelectionnes = tries.slice(MAX_FRANCHISEURS);

  nonSelectionnes.forEach(f => {
    exclusions.push({
      franchiseurId: f.id,
      raisonSociale: f.raison_sociale,
      raison: `hors_selection (max ${MAX_FRANCHISEURS} franchiseurs par lead)`,
    });
  });

  // ----------------------------------------------------------
  // 5. Calculer le score du lead (ou réutiliser s'il existe)
  // ----------------------------------------------------------
  const score: LeadScore = lead.score ?? scoreLead({
    apportCents: lead.apport_cents,
    zone: lead.zone,
    secteur: lead.secteur,
  });

  // ----------------------------------------------------------
  // 6. Créer les distributions + mettre à jour le lead
  // ----------------------------------------------------------
  const distributions: DistributionResult['distributions'] = [];
  const disputeWindowEnd = new Date(nowPg.getTime() + 7 * 24 * 60 * 60 * 1000);

  for (const f of selectionnes) {
    const prix = f.prix_cpl_cents ?? 0;
    if (prix === 0) {
      exclusions.push({
        franchiseurId: f.id,
        raisonSociale: f.raison_sociale,
        raison: 'pas_de_tarif_cpl_configuré',
      });
      continue;
    }

    // INSERT ... ON CONFLICT DO NOTHING garantit l'idempotence
    const distRes = await client.query<{ id: string }>(
      `INSERT INTO lead_distributions
         (lead_id, franchisor_id, prix_facture_cents, statut, dispute_window_ends_at, created_at)
       VALUES ($1, $2, $3, 'delivered', $4, $5)
       ON CONFLICT (lead_id, franchisor_id) DO NOTHING
       RETURNING id`,
      [leadId, f.id, prix, disputeWindowEnd, nowPg]
    );

    if (distRes.rowCount && distRes.rowCount > 0) {
      distributions.push({
        franchiseurId: f.id,
        raisonSociale: f.raison_sociale,
        prixCents: prix,
      });
    }
  }

  // ----------------------------------------------------------
  // 7. Mettre à jour le statut du lead
  // ----------------------------------------------------------
  const newStatut = distributions.length > 0 ? 'distributed' : 'unmatched';
  await client.query(
    `UPDATE leads
     SET statut = $1, score = $2, qualified_at = $3
     WHERE id = $4`,
    [newStatut, score, nowPg, leadId]
  );

  // ----------------------------------------------------------
  // 8. Écrire dans audit_log (décision complète)
  // ----------------------------------------------------------
  await client.query(
    `INSERT INTO audit_log (event_type, lead_id, payload, created_at)
     VALUES ($1, $2, $3, $4)`,
    [
      distributions.length > 0 ? 'lead_distributed' : 'lead_unmatched',
      leadId,
      JSON.stringify({
        score,
        timestamp: nowPg,
        candidats_consideres: candidats.map(c => c.id),
        selectionnes: distributions.map(d => d.franchiseurId),
        exclusions,
        max_franchiseurs: MAX_FRANCHISEURS,
      }),
      nowPg,
    ]
  );

  // Rafraîchir la vue matérialisée de façon non-bloquante (hors transaction principale)
  // => fait en dehors via setImmediate dans le contrôleur

  return {
    leadId,
    distributions,
    exclusions,
    statut: distributions.length > 0 ? 'distributed' : 'unmatched',
  };
}

async function markLeadUnmatched(
  client: PoolClient,
  leadId: string,
  nowPg: Date,
  candidatsIds: string[],
  exclusions: DistributionResult['exclusions']
): Promise<void> {
  await client.query(
    `UPDATE leads SET statut = 'unmatched', qualified_at = $1 WHERE id = $2`,
    [nowPg, leadId]
  );
  await client.query(
    `INSERT INTO audit_log (event_type, lead_id, payload, created_at)
     VALUES ('lead_unmatched', $1, $2, $3)`,
    [
      leadId,
      JSON.stringify({ candidats_consideres: candidatsIds, exclusions }),
      nowPg,
    ]
  );
}
