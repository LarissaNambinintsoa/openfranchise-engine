-- ============================================================
-- OpenFranchise – Migration 001 : Schéma initial
-- ============================================================

-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "citext";     -- comparaison email case-insensitive

-- ============================================================
-- ENUM TYPES
-- ============================================================

CREATE TYPE lead_status AS ENUM (
  'pending',      -- soumis, pas encore qualifié
  'qualified',    -- qualifié, distribution tentée
  'unmatched',    -- qualifié, aucun franchiseur éligible
  'distributed'   -- au moins une distribution créée
);

CREATE TYPE lead_score AS ENUM ('hot', 'warm', 'cold');

CREATE TYPE distribution_status AS ENUM (
  'delivered',   -- distribué, facturation active
  'disputed',    -- en contestation, facturation en pause
  'refunded',    -- remboursé suite à contestation
  'compensated'  -- ligne de compensation (immutabilité)
);

CREATE TYPE dispute_status AS ENUM (
  'open',
  'resolved_refunded',
  'resolved_kept'
);

CREATE TYPE franchisor_subscription_status AS ENUM ('active', 'inactive', 'suspended');

CREATE TYPE audit_event_type AS ENUM (
  'lead_created',
  'lead_qualified',
  'lead_distributed',
  'lead_unmatched',
  'distribution_disputed',
  'distribution_refunded',
  'quota_blocked',
  'duplicate_blocked',
  'idempotency_hit'
);

-- ============================================================
-- FRANCHISORS
-- ============================================================

CREATE TABLE franchisors (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  raison_sociale        TEXT NOT NULL,
  secteur               TEXT NOT NULL,
  apport_minimum_cents  INTEGER NOT NULL CHECK (apport_minimum_cents >= 0),
  -- zones acceptées : tableau de codes géo (INSEE dept ou région)
  zones_acceptees       TEXT[] NOT NULL DEFAULT '{}',
  quota_mensuel         INTEGER NOT NULL CHECK (quota_mensuel > 0),
  -- exclusivité sectorielle : ce franchiseur a la priorité absolue dans ce secteur
  exclusivite_sectorielle BOOLEAN NOT NULL DEFAULT FALSE,
  subscription_status   franchisor_subscription_status NOT NULL DEFAULT 'active',
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_franchisors_secteur ON franchisors(secteur);
CREATE INDEX idx_franchisors_status  ON franchisors(subscription_status);
CREATE INDEX idx_franchisors_zones   ON franchisors USING GIN(zones_acceptees);

-- ============================================================
-- FRANCHISOR PRICING (CPL configurable par franchiseur/secteur)
-- ============================================================

CREATE TABLE franchisor_pricing (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  franchisor_id   UUID NOT NULL REFERENCES franchisors(id) ON DELETE CASCADE,
  secteur         TEXT NOT NULL,
  prix_cpl_cents  INTEGER NOT NULL CHECK (prix_cpl_cents > 0),
  actif           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Un seul tarif actif par (franchiseur, secteur) à la fois
  UNIQUE (franchisor_id, secteur)
);

CREATE INDEX idx_pricing_franchisor ON franchisor_pricing(franchisor_id);
CREATE INDEX idx_pricing_secteur    ON franchisor_pricing(secteur) WHERE actif = TRUE;

-- ============================================================
-- LEADS
-- ============================================================

CREATE TABLE leads (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nom             TEXT NOT NULL,
  email           CITEXT NOT NULL,         -- stocké tel quel (normalisé avant insertion)
  email_normalise TEXT NOT NULL,           -- sans +tags, sans points (Gmail), lowercase
  telephone_hash  TEXT NOT NULL,           -- SHA-256 du numéro E.164 normalisé
  secteur         TEXT NOT NULL,
  apport_cents    INTEGER NOT NULL CHECK (apport_cents >= 0),
  zone            TEXT NOT NULL,           -- code département/région
  score           lead_score,
  statut          lead_status NOT NULL DEFAULT 'pending',
  notes           TEXT,
  source_utm      JSONB,                   -- utm_source, utm_medium, utm_campaign, etc.
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  qualified_at    TIMESTAMPTZ,

  -- Idempotence : clé composite email normalisé + téléphone hash pour doublon
  -- NOTE: pas de UNIQUE ici car on veut détecter les doublons, pas les rejeter silencieusement
  CONSTRAINT leads_email_not_empty CHECK (char_length(email) > 0),
  CONSTRAINT leads_zone_not_empty  CHECK (char_length(zone) > 0)
);

CREATE INDEX idx_leads_statut        ON leads(statut);
CREATE INDEX idx_leads_secteur       ON leads(secteur);
CREATE INDEX idx_leads_zone          ON leads(zone);
CREATE INDEX idx_leads_email_norm    ON leads(email_normalise);
CREATE INDEX idx_leads_tel_hash      ON leads(telephone_hash);
CREATE INDEX idx_leads_created_at    ON leads(created_at DESC);
-- Index composite pour détection de doublon (email_norm + tel_hash + fenêtre 90j)
CREATE INDEX idx_leads_doublon       ON leads(email_normalise, telephone_hash, created_at DESC);

-- ============================================================
-- IDEMPOTENCY KEYS (POST /leads)
-- ============================================================

CREATE TABLE idempotency_keys (
  key             TEXT PRIMARY KEY,
  endpoint        TEXT NOT NULL,
  request_hash    TEXT NOT NULL,           -- SHA-256 du payload
  response_status INTEGER NOT NULL,
  response_body   JSONB NOT NULL,
  lead_id         UUID REFERENCES leads(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '24 hours'
);

CREATE INDEX idx_idempotency_expires ON idempotency_keys(expires_at);

-- ============================================================
-- LEAD DISTRIBUTIONS
-- ============================================================
-- Principe d'immutabilité : on ne UPDATE jamais une distribution.
-- Les corrections passent par des entrées de type 'compensated'.

CREATE TABLE lead_distributions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id               UUID NOT NULL REFERENCES leads(id),
  franchisor_id         UUID NOT NULL REFERENCES franchisors(id),
  -- Prix CPL au MOMENT de la distribution (snapshot, indépendant des futures modifs)
  prix_facture_cents    INTEGER NOT NULL CHECK (prix_facture_cents > 0),
  statut                distribution_status NOT NULL DEFAULT 'delivered',
  dispute_window_ends_at TIMESTAMPTZ NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Un même lead ne peut être distribué deux fois au même franchiseur
  -- (sauf compensation : dans ce cas on n'a pas de UNIQUE global,
  --  la logique applicative gère l'idempotence)
  CONSTRAINT dist_unique_lead_franchisor
    UNIQUE (lead_id, franchisor_id)
);

CREATE INDEX idx_dist_franchisor     ON lead_distributions(franchisor_id);
CREATE INDEX idx_dist_lead           ON lead_distributions(lead_id);
CREATE INDEX idx_dist_statut         ON lead_distributions(statut);
CREATE INDEX idx_dist_created        ON lead_distributions(created_at DESC);
-- Index critique pour le calcul du quota mensuel (Paris TZ via AT TIME ZONE dans la requête)
CREATE INDEX idx_dist_franchisor_created ON lead_distributions(franchisor_id, created_at DESC);
-- Fenêtre de contestation
CREATE INDEX idx_dist_dispute_window ON lead_distributions(dispute_window_ends_at)
  WHERE statut = 'disputed';

-- ============================================================
-- DISPUTES
-- ============================================================

CREATE TABLE disputes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  distribution_id   UUID NOT NULL REFERENCES lead_distributions(id),
  franchisor_id     UUID NOT NULL REFERENCES franchisors(id),
  motif             TEXT NOT NULL,
  statut            dispute_status NOT NULL DEFAULT 'open',
  resolution_notes  TEXT,
  resolu_par        TEXT,                  -- email / identifiant de l'opérateur
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at       TIMESTAMPTZ,

  -- Une seule contestation active par distribution
  CONSTRAINT disputes_unique_distribution UNIQUE (distribution_id)
);

CREATE INDEX idx_disputes_statut       ON disputes(statut);
CREATE INDEX idx_disputes_franchisor   ON disputes(franchisor_id);

-- ============================================================
-- AUDIT LOG (append-only)
-- ============================================================
-- Aucun UPDATE ni DELETE ne doit jamais être exécuté sur cette table.
-- Protégé via un trigger ci-dessous.

CREATE TABLE audit_log (
  id            BIGSERIAL PRIMARY KEY,
  event_type    audit_event_type NOT NULL,
  lead_id       UUID REFERENCES leads(id),
  franchisor_id UUID REFERENCES franchisors(id),
  distribution_id UUID REFERENCES lead_distributions(id),
  payload       JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_lead         ON audit_log(lead_id);
CREATE INDEX idx_audit_franchisor   ON audit_log(franchisor_id);
CREATE INDEX idx_audit_event_type   ON audit_log(event_type);
CREATE INDEX idx_audit_created      ON audit_log(created_at DESC);

-- Trigger : interdire UPDATE et DELETE sur audit_log
CREATE OR REPLACE FUNCTION audit_log_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % operations are not allowed', TG_OP;
END;
$$;

CREATE TRIGGER trg_audit_log_no_update
  BEFORE UPDATE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

CREATE TRIGGER trg_audit_log_no_delete
  BEFORE DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- ============================================================
-- VUE MATÉRIALISÉE : quota mensuel par franchiseur
-- ============================================================
-- Justification : le calcul du quota est la requête la plus fréquente
-- du moteur (appelée à chaque qualification). La VM permet de le
-- précalculer. Elle est rafraîchie CONCURRENTLY après chaque distribution.
-- ATTENTION : la logique transactionnelle (SELECT FOR UPDATE) contourne
-- cette VM pour les vérifications critiques anti-race-condition.

CREATE MATERIALIZED VIEW mv_quota_mensuel AS
SELECT
  d.franchisor_id,
  DATE_TRUNC('month', d.created_at AT TIME ZONE 'Europe/Paris') AS mois_paris,
  COUNT(*) AS leads_distribues
FROM lead_distributions d
WHERE d.statut IN ('delivered', 'disputed')   -- refunded ne compte pas dans le quota
GROUP BY 1, 2
WITH DATA;

CREATE UNIQUE INDEX idx_mv_quota_unique
  ON mv_quota_mensuel(franchisor_id, mois_paris);

-- ============================================================
-- FONCTION PostgreSQL : calcul du quota restant (used in engine)
-- ============================================================
-- Utilisée directement dans la transaction du moteur de distribution
-- avec un SELECT FOR UPDATE sur franchisors pour éviter les races.

CREATE OR REPLACE FUNCTION quota_restant(
  p_franchisor_id UUID,
  p_reference_ts  TIMESTAMPTZ DEFAULT NOW()
)
RETURNS INTEGER
LANGUAGE sql
STABLE
AS $$
  SELECT
    f.quota_mensuel - COALESCE(
      (
        SELECT COUNT(*)::INTEGER
        FROM lead_distributions d
        WHERE d.franchisor_id = p_franchisor_id
          AND d.statut IN ('delivered', 'disputed')
          AND DATE_TRUNC('month', d.created_at AT TIME ZONE 'Europe/Paris')
            = DATE_TRUNC('month', p_reference_ts AT TIME ZONE 'Europe/Paris')
      ), 0
    )
  FROM franchisors f
  WHERE f.id = p_franchisor_id
$$;

-- ============================================================
-- FONCTION PostgreSQL : normalisation email (Gmail anti-doublon)
-- ============================================================

CREATE OR REPLACE FUNCTION normalize_email(p_email TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_local    TEXT;
  v_domain   TEXT;
  v_at       INT;
BEGIN
  p_email := LOWER(TRIM(p_email));
  v_at     := POSITION('@' IN p_email);
  IF v_at = 0 THEN RETURN p_email; END IF;

  v_local  := SUBSTRING(p_email FROM 1 FOR v_at - 1);
  v_domain := SUBSTRING(p_email FROM v_at + 1);

  -- Supprimer le +tag (jean.dupont+franchise → jean.dupont)
  v_local := SPLIT_PART(v_local, '+', 1);

  -- Pour Gmail/googlemail : supprimer les points dans la partie locale
  IF v_domain IN ('gmail.com', 'googlemail.com') THEN
    v_local := REPLACE(v_local, '.', '');
  END IF;

  RETURN v_local || '@' || v_domain;
END;
$$;

-- ============================================================
-- SEED : secteurs de référence (utilisés comme contraintes applicatives)
-- ============================================================
-- Les secteurs sont libres en string mais voici les 4 officiels :
-- 'Restauration', 'Beauté', 'Services aux entreprises', 'Immobilier'
