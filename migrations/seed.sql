-- ============================================================
-- OpenFranchise – Seed de développement
-- ============================================================
-- 12 franchiseurs :
--   - 3 en exclusivité sectorielle
--   - 2 avec quota mensuel volontairement bas
--   - 1 avec abonnement inactif
-- ============================================================

BEGIN;

-- Franchiseurs
INSERT INTO franchisors (id, raison_sociale, secteur, apport_minimum_cents, zones_acceptees, quota_mensuel, exclusivite_sectorielle, subscription_status, created_at) VALUES

-- ── Restauration (4 franchiseurs) ─────────────────────────────
('11000000-0000-0000-0000-000000000001', 'Baguette & Co',        'Restauration', 3000000, ARRAY['75','77','78','91','92','93','94','95','69','13'], 20, TRUE,  'active',   '2022-01-10'),
('11000000-0000-0000-0000-000000000002', 'Pizza Mondo',          'Restauration', 2000000, ARRAY['75','92','93','94','69'],                          5,  FALSE, 'active',   '2022-03-15'),  -- quota bas
('11000000-0000-0000-0000-000000000003', 'Sushi Nation',         'Restauration', 5000000, ARRAY['75','92','06','13'],                               15, FALSE, 'active',   '2021-11-20'),
('11000000-0000-0000-0000-000000000004', 'BurgerFactory',        'Restauration', 1500000, ARRAY['75','77','78','91','92','93','94','95'],            10, FALSE, 'inactive', '2023-02-01'),  -- inactif

-- ── Beauté (3 franchiseurs) ───────────────────────────────────
('22000000-0000-0000-0000-000000000001', 'TopCoiffure',          'Beauté',       2500000, ARRAY['75','92','93','69','13','06'],                     25, TRUE,  'active',   '2021-06-01'),
('22000000-0000-0000-0000-000000000002', 'NailPerfect',          'Beauté',       1000000, ARRAY['75','92','94','95'],                               3,  FALSE, 'active',   '2023-07-01'),  -- quota bas
('22000000-0000-0000-0000-000000000003', 'Zen Spa Franchise',    'Beauté',       4000000, ARRAY['06','13','69','33'],                               12, FALSE, 'active',   '2022-09-15'),

-- ── Services aux entreprises (3 franchiseurs) ─────────────────
('33000000-0000-0000-0000-000000000001', 'ComptaPro Réseau',     'Services aux entreprises', 5000000, ARRAY['75','92','93','94','95','69','31','33','59','67'], 30, TRUE,  'active', '2020-03-01'),
('33000000-0000-0000-0000-000000000002', 'CleanOffice',          'Services aux entreprises', 2000000, ARRAY['75','92','93','94'],                               20, FALSE, 'active', '2021-05-12'),
('33000000-0000-0000-0000-000000000003', 'ITHelpDesk Franchise', 'Services aux entreprises', 8000000, ARRAY['75','92','69','31'],                               10, FALSE, 'active', '2022-12-01'),

-- ── Immobilier (2 franchiseurs) ───────────────────────────────
('44000000-0000-0000-0000-000000000001', 'ImmoPlus Réseau',      'Immobilier',  10000000, ARRAY['75','92','93','94','95','77','78','91','69','31','33','44','13','06'], 15, FALSE, 'active', '2021-01-15'),
('44000000-0000-0000-0000-000000000002', 'EstateConnect',        'Immobilier',  15000000, ARRAY['75','92','06','13','69'],                                              8,  FALSE, 'active', '2023-04-01');

-- ── Tarifs CPL ────────────────────────────────────────────────
INSERT INTO franchisor_pricing (franchisor_id, secteur, prix_cpl_cents, actif) VALUES
('11000000-0000-0000-0000-000000000001', 'Restauration',             7500, TRUE),
('11000000-0000-0000-0000-000000000002', 'Restauration',             5000, TRUE),
('11000000-0000-0000-0000-000000000003', 'Restauration',             9000, TRUE),
('11000000-0000-0000-0000-000000000004', 'Restauration',             4000, TRUE),  -- inactif mais tarif présent
('22000000-0000-0000-0000-000000000001', 'Beauté',                   6000, TRUE),
('22000000-0000-0000-0000-000000000002', 'Beauté',                   4500, TRUE),
('22000000-0000-0000-0000-000000000003', 'Beauté',                   5500, TRUE),
('33000000-0000-0000-0000-000000000001', 'Services aux entreprises', 12000, TRUE),
('33000000-0000-0000-0000-000000000002', 'Services aux entreprises',  8000, TRUE),
('33000000-0000-0000-0000-000000000003', 'Services aux entreprises', 15000, TRUE),
('44000000-0000-0000-0000-000000000001', 'Immobilier',               20000, TRUE),
('44000000-0000-0000-0000-000000000002', 'Immobilier',               18000, TRUE);

-- ── Leads de test ─────────────────────────────────────────────
-- Cas 1 : Lead normal Restauration Paris, chaud
INSERT INTO leads (id, nom, email, email_normalise, telephone_hash, secteur, apport_cents, zone, score, statut) VALUES
('aaaaaaaa-0000-0000-0000-000000000001', 'Marie Leblanc',  'marie.leblanc@gmail.com',         'marieleblanc@gmail.com',     'abc001hash', 'Restauration', 8000000, '75', 'hot',  'pending'),
-- Cas 2 : Doublon (même téléphone, email légèrement différent)
('aaaaaaaa-0000-0000-0000-000000000002', 'Jean Dupont',    'jean.dupont@gmail.com',           'jeandupont@gmail.com',       'abc002hash', 'Restauration', 5000000, '75', 'warm', 'pending'),
('aaaaaaaa-0000-0000-0000-000000000003', 'Jean Dupont',    'jean.dupont+franchise@gmail.com', 'jeandupont@gmail.com',       'abc002hash', 'Restauration', 5000000, '75', 'warm', 'pending'),
-- Cas 3 : Lead Immobilier, zone couverte, apport insuffisant pour EstateConnect
('aaaaaaaa-0000-0000-0000-000000000004', 'Sophie Martin',  'sophie.martin@orange.fr',         'sophie.martin@orange.fr',    'abc004hash', 'Immobilier',  12000000, '75', 'hot',  'pending'),
-- Cas 4 : Lead secteur sans franchiseur actif disponible
('aaaaaaaa-0000-0000-0000-000000000005', 'Paul Renard',    'paul.renard@free.fr',             'paul.renard@free.fr',        'abc005hash', 'Beauté',       1500000, '31', 'cold', 'pending');

COMMIT;

-- ── Script de génération de 500 leads aléatoires ─────────────
-- (à exécuter séparément pour les tests de performance)
/*
DO $$
DECLARE
  secteurs TEXT[] := ARRAY['Restauration', 'Beauté', 'Services aux entreprises', 'Immobilier'];
  zones    TEXT[] := ARRAY['75','92','93','94','95','69','13','06','31','33','44','59','67','77','78','91'];
  i        INTEGER;
BEGIN
  FOR i IN 1..500 LOOP
    INSERT INTO leads (nom, email, email_normalise, telephone_hash, secteur, apport_cents, zone, statut)
    VALUES (
      'Lead Test ' || i,
      'lead' || i || '@test' || (i % 10) || '.com',
      'leadnorm' || i || '@test' || (i % 10) || '.com',
      encode(sha256(('phone' || i)::bytea), 'hex'),
      secteurs[1 + floor(random() * 4)::int],
      (floor(random() * 20) + 1)::int * 500000,
      zones[1 + floor(random() * array_length(zones, 1))::int],
      'pending'
    );
  END LOOP;
END;
$$;
*/
