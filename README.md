# OpenFranchise – Moteur de qualification et distribution de leads

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    API Fastify (Node.js)                  │
│  POST /leads          POST /leads/:id/qualify             │
│  GET  /franchisors/:id/leads                             │
│  POST /distributions/:id/dispute                         │
│  GET  /franchisors/:id/billing                           │
└────────────────────────┬────────────────────────────────┘
                         │
              ┌──────────▼──────────┐
              │  Moteur distribution │  ← pièce maîtresse
              │  src/engine/        │
              └──────────┬──────────┘
                         │ une seule transaction PostgreSQL
              ┌──────────▼──────────┐
              │     PostgreSQL 16    │
              │  + fonctions PG     │
              │  + vue matérialisée │
              └─────────────────────┘
```

## Flux d'un lead, de la création à la facturation

```
[Candidat]
    │
    ▼
POST /leads ──► Validation Zod ──► Vérification HMAC & idempotence
    │
    ▼
Normalisation (email, téléphone E.164)
    │
    ▼
Hash téléphone (SHA-256, non réversible)
    │
    ▼
Score initial calculé (hot/warm/cold)
    │
    ▼
INSERT leads (statut=pending)
    │
    ▼ (appel téléprospectrice)
POST /leads/:id/qualify
    │
    ▼
┌─────────────────────── TRANSACTION PostgreSQL ──────────────────────┐
│                                                                       │
│  SELECT leads FOR UPDATE (verrou lead)                               │
│  ─── Idempotence : si déjà distributed/unmatched → retour immédiat ──│
│                                                                       │
│  SELECT franchisors FOR UPDATE (verrou anti-race-condition)          │
│  Filtres :                                                            │
│    ✓ subscription_status = 'active'                                  │
│    ✓ secteur correspondant                                            │
│    ✓ zone_acceptee contient zone du lead                             │
│    ✓ apport_minimum_cents ≤ apport du lead                           │
│                                                                       │
│  Pour chaque candidat :                                               │
│    • quota_restant() ← fonction PostgreSQL (Paris TZ)               │
│    • Détection doublon 90j (email_normalise OU telephone_hash)       │
│                                                                       │
│  Tri priorité :                                                       │
│    1. Exclusivité sectorielle                                         │
│    2. CPL décroissant                                                 │
│    3. Ancienneté d'abonnement                                         │
│                                                                       │
│  Sélection : TOP N (défaut 3)                                        │
│                                                                       │
│  INSERT lead_distributions ON CONFLICT DO NOTHING                    │
│  UPDATE leads SET statut = distributed/unmatched                     │
│  INSERT audit_log (décision complète)                                 │
└───────────────────────────────────────────────────────────────────────┘
    │
    ▼
REFRESH MATERIALIZED VIEW CONCURRENTLY (hors transaction)
    │
    ▼
[Franchiseur reçoit le lead]
    │
    ▼  (optionnel, dans les 7 jours)
POST /distributions/:id/dispute
    │
    ▼
INSERT disputes + UPDATE distribution statut=disputed
    │
    ▼
GET /franchisors/:id/billing
    │
    ▼
Synthèse : delivered=facturé, disputed=en attente, refunded=remboursé
```

## Choix d'isolation transactionnelle

### Niveau choisi : `READ COMMITTED` + `SELECT FOR UPDATE`

**Pourquoi pas `SERIALIZABLE` ?**

`SERIALIZABLE` détecte les anomalies de sérialisation sur l'ensemble de la transaction et génère des erreurs `ERROR: could not serialize access due to concurrent update` que l'appelant doit retry. Cela :
- Complique le code client (retry loop avec backoff)
- Génère des erreurs transientes sur un chemin critique
- A un coût de performance non négligeable (predicate locking)

**Notre approche : `READ COMMITTED` + verrous explicites**

```sql
SELECT * FROM franchisors WHERE ... FOR UPDATE
```

Ce verrou est posé **avant** le calcul du quota. Deux transactions concurrentes qui veulent distribuer à un même franchiseur se sérialisent proprement au niveau du `SELECT FOR UPDATE` : la seconde attend que la première commit, puis voit le quota mis à jour. Résultat identique à SERIALIZABLE, sans les erreurs de sérialisation.

**Pourquoi pas `REPEATABLE READ` ?**

REPEATABLE READ éviterait les non-repeatable reads mais pas les phantom reads. Avec FOR UPDATE, nos lectures sont déjà verrouillées, donc REPEATABLE READ n'apporte rien de plus pour notre cas.

## Pièges intentionnels traités

### 1. Doublons inter-canaux (email + téléphone)
- `normalizeEmail()` : lowercase + suppression +tag + suppression points Gmail
- `normalizePhone()` : format E.164 via `libphonenumber-js` (gère +33 vs 0, espaces, points)
- `hashPhone()` : SHA-256 du E.164 (non réversible, comparable)
- Détection : `email_normalise = $X OR telephone_hash = $Y` sur 90j

### 2. Quota et fuseau horaire Paris
- Toute comparaison temporelle utilise `AT TIME ZONE 'Europe/Paris'`
- La fonction `quota_restant()` prend un `TIMESTAMPTZ` en paramètre (injectable)
- PostgreSQL gère nativement les transitions heure été/hiver

### 3. Tarif CPL snapshoté
- `prix_facture_cents` est stocké **au moment de la distribution** dans `lead_distributions`
- Même si `franchisor_pricing` est mis à jour ultérieurement, la facturation reste stable
- La vue `franchisor_pricing` a une contrainte UNIQUE (franchisor_id, secteur) : un seul tarif actif à la fois

### 4. Race condition sur quota
- `SELECT ... FOR UPDATE` sur `franchisors` avant le calcul du quota
- Test d'intégration : deux leads qualifiés en parallèle avec quota=1 → max 1 distribution

### 5. Idempotence Idempotency-Key
- Stockée 24h dans la table `idempotency_keys`
- Même clé + payload différent → HTTP 422 (pas d'écrasement silencieux)
- Même clé + même payload → réponse cachée + header `x-idempotency-replay: true`

### 6. Horloge PostgreSQL vs JS
- `NOW()` PostgreSQL est utilisé partout dans les transactions
- Horloge injectable via `referenceTs` dans `POST /leads/:id/qualify` (tests)
- Aucune décision métier ne dépend de `Date.now()` JS

## Commandes pour lancer en local

```bash
# Prérequis : Docker, Node.js 20+

# 1. Copier et adapter les variables d'environnement
cp .env.example .env

# 2. Démarrer PostgreSQL
docker-compose up -d db

# 3. Attendre que la DB soit prête (migrations appliquées automatiquement via initdb)
docker-compose ps

# 4. Insérer les données de test
docker-compose exec db psql -U postgres -d openfranchise -f /dev/stdin < migrations/seed.sql

# 5. Installer les dépendances
npm install

# 6. Lancer l'API en développement
npm run dev

# 7. Vérifier l'API
curl http://localhost:3000/health

# ── Tests ────────────────────────────────────────────────────

# Tests unitaires (pas besoin de DB)
npm run test:unit

# Tests d'intégration (nécessite docker-compose up -d db_test)
docker-compose up -d db_test
PGPORT=5433 PGDATABASE=openfranchise_test npm run test:integration

# Tous les tests
npm test

# ── Docker complet ───────────────────────────────────────────

docker-compose up --build
```

## Variables d'environnement

| Variable | Défaut | Description |
|---|---|---|
| `PGHOST` | `localhost` | Hôte PostgreSQL |
| `PGPORT` | `5432` | Port PostgreSQL |
| `PGDATABASE` | `openfranchise` | Base de données |
| `PGUSER` | `postgres` | Utilisateur PG |
| `PGPASSWORD` | `postgres` | Mot de passe PG |
| `LEAD_HMAC_SECRET` | *(vide)* | Secret HMAC anti-spam (désactivé si vide) |
| `MAX_FRANCHISEURS_PAR_LEAD` | `3` | Nombre max de franchiseurs par lead |
| `PORT` | `3000` | Port de l'API |

## Structure du projet

```
openfranchise/
├── migrations/
│   ├── 001_initial.sql      # Schéma complet PostgreSQL
│   └── seed.sql             # Données de test
├── src/
│   ├── server.ts            # Point d'entrée Fastify
│   ├── engine/
│   │   ├── distribution.ts  # Moteur de distribution (pièce maîtresse)
│   │   └── scoring.ts       # Logique de scoring hot/warm/cold
│   ├── lib/
│   │   ├── db.ts            # Pool PostgreSQL + withTransaction
│   │   ├── normalize.ts     # Normalisation email/téléphone/HMAC
│   │   └── schemas.ts       # Schémas Zod de validation
│   └── routes/
│       ├── leads.create.ts  # POST /leads
│       ├── leads.qualify.ts # POST /leads/:id/qualify
│       └── franchisors.ts   # GET + POST sur /franchisors
├── tests/
│   ├── unit/
│   │   ├── scoring.test.ts  # 18 cas unitaires
│   │   └── normalize.test.ts
│   └── integration/
│       └── distribution.test.ts  # Race condition + billing
├── docker-compose.yml
├── Dockerfile
└── README.md
```

## Ce qui n'a pas été fait et pourquoi

### Authentification complète
L'endpoint `POST /leads/:id/qualify` est marqué "authentifié" dans le cahier des charges mais l'implémentation du middleware d'auth (JWT, API key) n'est pas incluse. En production : JWT signé côté backoffice + vérification du rôle `teleprospectrice`. Estimé à 30min, sacrifié pour prioriser le cœur métier.

### Redis pour le rate-limit distribué
Le rate-limit est en mémoire (par instance). En production avec plusieurs instances, il faudrait Redis. Le plugin `@fastify/rate-limit` supporte Redis nativement, c'est un remplacement de config.

### Refresh de la vue matérialisée
La VM `mv_quota_mensuel` est rafraîchie avec `setImmediate()` (fire-and-forget). En production : un job cron ou un trigger PostgreSQL AFTER INSERT ferait mieux. La logique critique (dans la transaction) utilise toujours la requête directe, pas la VM.

### Webhooks vers les franchiseurs
Le moteur distribue mais n'envoie pas de notification. En production : une queue (BullMQ, SQS) serait ajoutée en sortie de transaction.

### Résolution des disputes
L'endpoint de résolution (admin) n'est pas implémenté. Il créerait une entrée de compensation dans `lead_distributions` (statut `compensated`) plutôt que modifier la ligne existante.

### Monitoring / observabilité
Pas de métriques Prometheus ni de tracing distribué. En production : `prom-client` + `@opentelemetry/api`.

## Si j'avais eu 2 heures de plus, j'aurais fait…

1. **Middleware d'authentification complet** avec JWT et gestion des rôles (téléprospectrice vs franchiseur vs admin).
2. **Tests d'intégration via Testcontainers** : démarrage automatique du conteneur PostgreSQL dans les tests, sans dépendance à un docker-compose préalable — meilleure expérience CI.
3. **Endpoint de résolution des disputes** (PATCH `/disputes/:id/resolve`) avec création de la ligne de compensation immutable.
4. **Job de nettoyage** des `idempotency_keys` expirées + des leads `unmatched` anciens (repêchage).
5. **Dashboard de monitoring** : requête live du quota par franchiseur, taux de contestation, revenus du mois.

## Temps réel passé

Environ **4h30** (légèrement au-dessus de la cible de 4h) :
- 45min : conception du schéma PostgreSQL et des pièges
- 90min : moteur de distribution + gestion des races
- 60min : routes API + validation
- 45min : tests unitaires et intégration
- 30min : documentation et seed

## Compromis assumés

| Choix | Alternative | Raison |
|---|---|---|
| `READ COMMITTED + FOR UPDATE` | `SERIALIZABLE` | Évite les erreurs de sérialisation sans retry |
| Immutabilité partielle (statut updatable) | 100% immutable + compensation | Pragmatisme : le statut est un champ workflow, pas de données métier |
| Vue matérialisée rafraîchie async | Requête directe uniquement | Perf en lecture, mais la VM n'est pas utilisée dans le chemin critique |
| Hash SHA-256 simple pour le téléphone | Argon2/bcrypt | Non réversibilité suffisante, bcrypt ralentirait les recherches |
