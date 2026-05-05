import { z } from 'zod';

// Secteurs officiels OpenFranchise
const SECTEURS = ['Restauration', 'Beauté', 'Services aux entreprises', 'Immobilier'] as const;

// Codes département INSEE (simplifié)
const ZONE_REGEX = /^(0[1-9]|[1-9][0-9]|2[AB]|97[1-6])$/;

export const CreateLeadSchema = z.object({
  nom:          z.string().min(2).max(100).trim(),
  email:        z.string().email().max(254).toLowerCase(),
  telephone:    z.string().min(6).max(20),
  secteur:      z.enum(SECTEURS),
  apportCents:  z.number().int().min(0).max(100_000_000), // max 1M€
  zone:         z.string().regex(ZONE_REGEX, 'Zone doit être un code département INSEE (ex: 75)'),
  sourceUtm:    z.record(z.string()).optional(),
});
export type CreateLeadInput = z.infer<typeof CreateLeadSchema>;

export const QualifyLeadSchema = z.object({
  score:        z.enum(['hot', 'warm', 'cold']).optional(),
  notes:        z.string().max(2000).optional(),
  referenceTs:  z.string().datetime().optional(), // pour tests avec horloge injectable
});
export type QualifyLeadInput = z.infer<typeof QualifyLeadSchema>;

export const DisputeSchema = z.object({
  motif: z.enum([
    'telephone_faux',
    'candidat_hors_cible',
    'doublon',
    'autre',
  ]),
  details: z.string().max(1000).optional(),
});
export type DisputeInput = z.infer<typeof DisputeSchema>;

export const PaginationSchema = z.object({
  cursor:    z.string().optional(),
  limit:     z.coerce.number().int().min(1).max(100).default(20),
  statut:    z.enum(['delivered', 'disputed', 'refunded', 'compensated']).optional(),
  secteur:   z.enum(SECTEURS).optional(),
  dateDebut: z.string().datetime().optional(),
  dateFin:   z.string().datetime().optional(),
});
