/**
 * Moteur de scoring des leads.
 *
 * Règles métier :
 *   HOT  : apport ≥ 100k€ OU (apport ≥ 50k€ ET zone premium)
 *   WARM : apport ≥ 30k€
 *   COLD : reste
 *
 * Les zones premium sont configurables (ici Île-de-France + PACA).
 */

export type LeadScore = 'hot' | 'warm' | 'cold';

export interface ScoringInput {
  apportCents: number;
  zone: string;
  secteur: string;
  sourceUtm?: Record<string, string>;
}

const ZONES_PREMIUM = new Set([
  '75', '77', '78', '91', '92', '93', '94', '95', // Île-de-France
  '06', '13', '83', '84',                           // PACA
  '69',                                             // Rhône
]);

// Bonus de score par secteur à fort CPL
const SECTEURS_PREMIUM = new Set(['Immobilier', 'Services aux entreprises']);

export function scoreLead(input: ScoringInput): LeadScore {
  const { apportCents, zone, secteur } = input;
  const apportEuros = apportCents / 100;
  const isZonePremium = ZONES_PREMIUM.has(zone);
  const isSecteurPremium = SECTEURS_PREMIUM.has(secteur);

  if (
    apportEuros >= 100_000 ||
    (apportEuros >= 50_000 && (isZonePremium || isSecteurPremium)) ||
    (apportEuros >= 70_000 && isSecteurPremium)
  ) {
    return 'hot';
  }

  if (apportEuros >= 30_000) {
    return 'warm';
  }

  return 'cold';
}

/**
 * Calcule un score numérique pour le tri interne (non exposé en API).
 * Plus le chiffre est élevé, plus le lead est prioritaire.
 */
export function scoreToRank(score: LeadScore): number {
  switch (score) {
    case 'hot':  return 3;
    case 'warm': return 2;
    case 'cold': return 1;
  }
}
