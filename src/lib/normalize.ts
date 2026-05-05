import { createHash } from 'crypto';
import { parsePhoneNumber, isValidPhoneNumber } from 'libphonenumber-js';

/**
 * Normalise un numéro de téléphone en format E.164.
 * Gère +33 vs 0, espaces, points, tirets.
 * Retourne null si le numéro est invalide.
 */
export function normalizePhone(raw: string, defaultCountry = 'FR'): string | null {
  try {
    // Nettoyer les caractères non-numériques sauf + au début
    const cleaned = raw.trim().replace(/[\s.\-()]/g, '');
    if (!isValidPhoneNumber(cleaned, defaultCountry as 'FR')) {
      return null;
    }
    const parsed = parsePhoneNumber(cleaned, defaultCountry as 'FR');
    return parsed.format('E.164'); // ex: +33612345678
  } catch {
    return null;
  }
}

/**
 * Hash SHA-256 d'un numéro normalisé E.164.
 * Non réversible mais comparable.
 */
export function hashPhone(e164: string): string {
  return createHash('sha256').update(e164).digest('hex');
}

export function normalizeAndHashPhone(raw: string, defaultCountry = 'FR'): string | null {
  const normalized = normalizePhone(raw, defaultCountry);
  if (!normalized) return null;
  return hashPhone(normalized);
}

/**
 * Normalise un email pour détecter les doublons Gmail.
 * - lowercase
 * - supprime le +tag
 * - supprime les points dans la partie locale Gmail/Googlemail
 */
export function normalizeEmail(email: string): string {
  const lower = email.toLowerCase().trim();
  const atIdx = lower.indexOf('@');
  if (atIdx === -1) return lower;

  let local  = lower.slice(0, atIdx);
  const domain = lower.slice(atIdx + 1);

  // Supprimer +tag
  const plusIdx = local.indexOf('+');
  if (plusIdx !== -1) {
    local = local.slice(0, plusIdx);
  }

  // Gmail : supprimer les points
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
  }

  return `${local}@${domain}`;
}

/**
 * Hash SHA-256 d'un payload pour vérification d'idempotence.
 */
export function hashPayload(payload: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

/**
 * Vérifie une signature HMAC-SHA256 (anti-spam sur POST /leads).
 * Le front signe : HMAC(secret, `${timestamp}:${JSON.stringify(body)}`)
 */
export function verifyHmac(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
  toleranceMs = 5 * 60 * 1000 // 5 minutes
): boolean {
  const ts = parseInt(timestamp, 10);
  if (isNaN(ts)) return false;

  const age = Date.now() - ts;
  if (age < 0 || age > toleranceMs) return false;

  const expected = createHash('sha256')
    .update(`${secret}:${timestamp}:${body}`)
    .digest('hex');

  // Comparaison en temps constant pour éviter les timing attacks
  if (expected.length !== signature.length) return false;

  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return diff === 0;
}
