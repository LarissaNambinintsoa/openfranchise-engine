import { normalizeEmail, normalizePhone, hashPhone } from '../../src/lib/normalize';

describe('normalizeEmail – détection doublons Gmail', () => {

  test('lowercase', () => {
    expect(normalizeEmail('Jean.DUPONT@gmail.com')).toBe('jeandupont@gmail.com');
  });

  test('supprime +tag Gmail', () => {
    expect(normalizeEmail('jean.dupont+franchise@gmail.com')).toBe('jeandupont@gmail.com');
  });

  test('supprime les points Gmail', () => {
    expect(normalizeEmail('jean.dupont@gmail.com')).toBe('jeandupont@gmail.com');
  });

  test('jean.dupont@gmail.com === jean.dupont+franchise@gmail.com', () => {
    expect(normalizeEmail('jean.dupont@gmail.com'))
      .toBe(normalizeEmail('jean.dupont+franchise@gmail.com'));
  });

  test('ne supprime pas les points pour un domaine non-Gmail', () => {
    expect(normalizeEmail('jean.dupont@orange.fr')).toBe('jean.dupont@orange.fr');
  });

  test('supprime +tag pour les domaines non-Gmail', () => {
    expect(normalizeEmail('jean+test@orange.fr')).toBe('jean@orange.fr');
  });

  test('googlemail.com traité comme gmail.com', () => {
    expect(normalizeEmail('test@googlemail.com')).toBe('test@googlemail.com'); // pas de points
    expect(normalizeEmail('te.st@googlemail.com')).toBe('test@googlemail.com');
  });
});

describe('normalizePhone + hashPhone – format E.164', () => {

  test('06 → +336', () => {
    expect(normalizePhone('0612345678')).toBe('+33612345678');
  });

  test('+33 déjà présent', () => {
    expect(normalizePhone('+33612345678')).toBe('+33612345678');
  });

  test('espaces et points nettoyés', () => {
    expect(normalizePhone('06 12 34 56 78')).toBe('+33612345678');
    expect(normalizePhone('06.12.34.56.78')).toBe('+33612345678');
  });

  test('0612345678 et +33612345678 ont le même hash', () => {
    const h1 = hashPhone(normalizePhone('0612345678')!);
    const h2 = hashPhone(normalizePhone('+33612345678')!);
    expect(h1).toBe(h2);
  });

  test('numéro invalide → null', () => {
    expect(normalizePhone('123')).toBeNull();
  });

  test('hash est déterministe', () => {
    const h1 = hashPhone('+33612345678');
    const h2 = hashPhone('+33612345678');
    expect(h1).toBe(h2);
  });
});
