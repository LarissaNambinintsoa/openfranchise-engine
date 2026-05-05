import { scoreLead } from '../../src/engine/scoring';

describe('scoreLead – logique de scoring', () => {

  test('1. apport >= 100k€ → hot, quelle que soit la zone', () => {
    expect(scoreLead({ apportCents: 10_000_000, zone: '01', secteur: 'Restauration' })).toBe('hot');
  });

  test('2. apport >= 50k€ + zone premium (Paris) → hot', () => {
    expect(scoreLead({ apportCents: 5_000_000, zone: '75', secteur: 'Restauration' })).toBe('hot');
  });

  test('3. apport >= 50k€ + zone non-premium → warm (sauf secteur premium)', () => {
    expect(scoreLead({ apportCents: 5_000_000, zone: '01', secteur: 'Restauration' })).toBe('warm');
  });

  test('4. apport >= 70k€ + secteur premium → hot', () => {
    expect(scoreLead({ apportCents: 7_000_000, zone: '01', secteur: 'Immobilier' })).toBe('hot');
  });

  test('5. apport >= 30k€ + zone non-premium + secteur non-premium → warm', () => {
    expect(scoreLead({ apportCents: 3_000_000, zone: '01', secteur: 'Restauration' })).toBe('warm');
  });

  test('6. apport < 30k€ → cold', () => {
    expect(scoreLead({ apportCents: 1_500_000, zone: '75', secteur: 'Beauté' })).toBe('cold');
  });

  test('7. apport = 0 → cold', () => {
    expect(scoreLead({ apportCents: 0, zone: '75', secteur: 'Immobilier' })).toBe('cold');
  });

  test('8. apport exactement 30k€ → warm (seuil inclus)', () => {
    expect(scoreLead({ apportCents: 3_000_000, zone: '01', secteur: 'Restauration' })).toBe('warm');
  });

  test('9. apport = 49 999€ + zone premium → warm (sous le seuil 50k€)', () => {
    expect(scoreLead({ apportCents: 4_999_900, zone: '75', secteur: 'Restauration' })).toBe('warm');
  });
});

// ============================================================
// Tests sur la logique de sélection/tri des franchiseurs
// (tests purs sur la logique de tri, sans base de données)
// ============================================================

interface MockFranchisor {
  id: string;
  raison_sociale: string;
  exclusivite_sectorielle: boolean;
  prix_cpl_cents: number;
  created_at: Date;
  quota_restant: number;
}

function sortFranchiseurs(list: MockFranchisor[]): MockFranchisor[] {
  return [...list].sort((a, b) => {
    if (a.exclusivite_sectorielle && !b.exclusivite_sectorielle) return -1;
    if (!a.exclusivite_sectorielle && b.exclusivite_sectorielle) return 1;
    if (b.prix_cpl_cents !== a.prix_cpl_cents) return b.prix_cpl_cents - a.prix_cpl_cents;
    return a.created_at.getTime() - b.created_at.getTime();
  });
}

const BASE_DATE = new Date('2024-01-01T00:00:00Z');

describe('Sélection des franchiseurs – tri et priorité', () => {

  test('10. Exclusivité sectorielle passe avant tout', () => {
    const f: MockFranchisor[] = [
      { id: 'a', raison_sociale: 'A', exclusivite_sectorielle: false, prix_cpl_cents: 9000, created_at: BASE_DATE, quota_restant: 5 },
      { id: 'b', raison_sociale: 'B', exclusivite_sectorielle: true,  prix_cpl_cents: 3000, created_at: BASE_DATE, quota_restant: 5 },
    ];
    expect(sortFranchiseurs(f)[0].id).toBe('b');
  });

  test('11. Parmi non-exclusifs, CPL le plus élevé en premier', () => {
    const f: MockFranchisor[] = [
      { id: 'a', raison_sociale: 'A', exclusivite_sectorielle: false, prix_cpl_cents: 5000, created_at: BASE_DATE, quota_restant: 5 },
      { id: 'b', raison_sociale: 'B', exclusivite_sectorielle: false, prix_cpl_cents: 8000, created_at: BASE_DATE, quota_restant: 5 },
      { id: 'c', raison_sociale: 'C', exclusivite_sectorielle: false, prix_cpl_cents: 6000, created_at: BASE_DATE, quota_restant: 5 },
    ];
    const sorted = sortFranchiseurs(f);
    expect(sorted.map(x => x.id)).toEqual(['b', 'c', 'a']);
  });

  test('12. Ex aequo sur CPL → ancienneté (created_at croissant)', () => {
    const f: MockFranchisor[] = [
      { id: 'a', raison_sociale: 'A', exclusivite_sectorielle: false, prix_cpl_cents: 5000, created_at: new Date('2023-06-01'), quota_restant: 5 },
      { id: 'b', raison_sociale: 'B', exclusivite_sectorielle: false, prix_cpl_cents: 5000, created_at: new Date('2023-01-01'), quota_restant: 5 },
    ];
    expect(sortFranchiseurs(f)[0].id).toBe('b'); // b est plus ancien
  });

  test('13. Aucun franchiseur éligible → liste vide', () => {
    const eligible = ([] as MockFranchisor[]).filter(f => f.quota_restant > 0);
    expect(eligible).toHaveLength(0);
  });

  test('14. Quota atteint → exclu de la sélection', () => {
    const f: MockFranchisor[] = [
      { id: 'a', raison_sociale: 'A', exclusivite_sectorielle: false, prix_cpl_cents: 5000, created_at: BASE_DATE, quota_restant: 0 },
      { id: 'b', raison_sociale: 'B', exclusivite_sectorielle: false, prix_cpl_cents: 4000, created_at: BASE_DATE, quota_restant: 2 },
    ];
    const eligible = f.filter(x => x.quota_restant > 0);
    expect(eligible).toHaveLength(1);
    expect(eligible[0].id).toBe('b');
  });

  test('15. MAX=3 : on ne sélectionne que 3 franchiseurs même si 5 éligibles', () => {
    const f: MockFranchisor[] = Array.from({ length: 5 }, (_, i) => ({
      id: `f${i}`,
      raison_sociale: `F${i}`,
      exclusivite_sectorielle: false,
      prix_cpl_cents: (5 - i) * 1000,
      created_at: BASE_DATE,
      quota_restant: 3,
    }));
    const sorted = sortFranchiseurs(f).slice(0, 3);
    expect(sorted).toHaveLength(3);
    expect(sorted[0].id).toBe('f0'); // CPL le plus élevé
  });

  test('16. Exclusivité + CPL faible devance CPL élevé sans exclusivité', () => {
    const f: MockFranchisor[] = [
      { id: 'rich', raison_sociale: 'Rich', exclusivite_sectorielle: false, prix_cpl_cents: 99_999, created_at: BASE_DATE, quota_restant: 5 },
      { id: 'excl', raison_sociale: 'Excl', exclusivite_sectorielle: true,  prix_cpl_cents: 1,      created_at: BASE_DATE, quota_restant: 5 },
    ];
    expect(sortFranchiseurs(f)[0].id).toBe('excl');
  });

  test('17. Deux franchiseurs exclusifs → tri par CPL entre eux', () => {
    const f: MockFranchisor[] = [
      { id: 'e1', raison_sociale: 'E1', exclusivite_sectorielle: true, prix_cpl_cents: 3000, created_at: BASE_DATE, quota_restant: 5 },
      { id: 'e2', raison_sociale: 'E2', exclusivite_sectorielle: true, prix_cpl_cents: 7000, created_at: BASE_DATE, quota_restant: 5 },
    ];
    expect(sortFranchiseurs(f)[0].id).toBe('e2');
  });

  test('18. Liste avec un seul franchiseur → retourné en premier', () => {
    const f: MockFranchisor[] = [
      { id: 'solo', raison_sociale: 'Solo', exclusivite_sectorielle: false, prix_cpl_cents: 5000, created_at: BASE_DATE, quota_restant: 1 },
    ];
    expect(sortFranchiseurs(f)[0].id).toBe('solo');
  });
});
