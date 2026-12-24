import { z, ZodError } from 'zod';
import {
  amountProblem, isAadhaar, isEmail, isEsic, isGstin, isIfsc, isMobile, isPan, isPersonName, isPf, isPincode,
  isValidDob, normalizeMobile, passwordProblem, sanitizeInput, verhoeffValid,
} from '../../src/core/validation/patterns';
import {
  aadhaar, amount, clearable, email, endNotBefore, mobile, newPassword, opt, pan, percent, pf,
} from '../../src/core/validation/fields';
import { validationDetails } from '../../src/core/http/errorMiddleware';

// Build a checksum-valid Aadhaar-format number from an 11-digit base.
function withVerhoeff(base: string): string {
  for (let d = 0; d <= 9; d++) if (verhoeffValid(base + d)) return base + d;
  throw new Error('no check digit');
}

describe('shared field rules (patterns.ts)', () => {
  it('mobile: Indian 10-digit, prefixes stripped', () => {
    expect(normalizeMobile('+91 98765-43210')).toBe('9876543210');
    expect(normalizeMobile('09876543210')).toBe('9876543210');
    expect(normalizeMobile('919876543210')).toBe('9876543210');
    expect(isMobile('9876543210')).toBe(true);
    expect(isMobile('5876543210')).toBe(false); // must start 6–9
    expect(isMobile('987654321')).toBe(false); // 9 digits
    expect(isMobile('98765432100')).toBe(false); // 11 digits, not a 0-prefix
  });

  it('email', () => {
    expect(isEmail(' Priya.Admin@IRIS.local ')).toBe(true);
    expect(isEmail('no-at-sign.com')).toBe(false);
    expect(isEmail('a@b.c')).toBe(false); // TLD needs 2+ chars
  });

  it('person name', () => {
    expect(isPersonName("Rahul O'Brien-Sharma Jr.")).toBe(true);
    expect(isPersonName('R')).toBe(false);
    expect(isPersonName('Rahul 2')).toBe(false);
  });

  it('PIN code, PAN, IFSC, GSTIN', () => {
    expect(isPincode('122413')).toBe(true);
    expect(isPincode('022413')).toBe(false);
    expect(isPan('abcde1234f')).toBe(true);
    expect(isPan('ABCD1234F')).toBe(false);
    expect(isIfsc('hdfc0001234')).toBe(true);
    expect(isIfsc('HDFC1001234')).toBe(false); // 5th char must be 0
    expect(isGstin('27AAPFU0939F1ZV')).toBe(true);
    expect(isGstin('27AAPFU0939F1AV')).toBe(false); // 14th char must be Z
  });

  it('Aadhaar uses the Verhoeff checksum', () => {
    expect(verhoeffValid('2363')).toBe(true); // textbook example
    expect(verhoeffValid('2364')).toBe(false);
    const valid = withVerhoeff('23412341234');
    expect(isAadhaar(valid)).toBe(true);
    expect(isAadhaar(`${valid.slice(0, 4)} ${valid.slice(4, 8)} ${valid.slice(8)}`)).toBe(true);
    const last = Number(valid[11]);
    expect(isAadhaar(valid.slice(0, 11) + ((last + 1) % 10))).toBe(false);
    expect(isAadhaar(withVerhoeff('13412341234'))).toBe(false); // can't start with 0/1
  });

  it('PF and ESIC', () => {
    expect(isPf('MH/BAN/0012345/000/0012345')).toBe(true);
    expect(isPf('MHBAN00123450000012345')).toBe(true);
    expect(isPf('MH/BAN/12345')).toBe(false);
    expect(isEsic('12345678901234567')).toBe(true);
    expect(isEsic('1234567890')).toBe(false);
  });

  it('amounts', () => {
    expect(amountProblem(1500.5)).toBeNull();
    expect(amountProblem(0)).not.toBeNull();
    expect(amountProblem(0, { allowZero: true })).toBeNull();
    expect(amountProblem(-1)).not.toBeNull();
    expect(amountProblem(10.123)).not.toBeNull();
    expect(amountProblem(1e13)).not.toBeNull();
  });

  it('passwords need 8+ chars with a letter and a number', () => {
    expect(passwordProblem('Password123!')).toBeNull();
    expect(passwordProblem('password')).not.toBeNull();
    expect(passwordProblem('12345678')).not.toBeNull();
    expect(passwordProblem('Ab1')).not.toBeNull();
    expect(passwordProblem(`a1${'x'.repeat(70)}`)).not.toBeNull();
  });

  it('date of birth: 18–80 years ago', () => {
    const today = new Date('2026-12-24');
    expect(isValidDob(new Date('1995-06-01'), today)).toBe(true);
    expect(isValidDob(new Date('2015-06-01'), today)).toBe(false);
    expect(isValidDob(new Date('2030-01-01'), today)).toBe(false);
  });

  it('sanitizeInput keeps impossible characters out while typing', () => {
    expect(sanitizeInput('mobile', '+91 98765 43210')).toBe('9876543210');
    expect(sanitizeInput('mobile', '98a76')).toBe('9876');
    expect(sanitizeInput('pan', 'abc de1234f')).toBe('ABCDE1234F');
    expect(sanitizeInput('pincode', '12-24-13x9')).toBe('122413');
    expect(sanitizeInput('amount', '12,345.678')).toBe('12345.67');
  });
});

describe('zod field builders (fields.ts)', () => {
  it('mobile() stores the normalised 10 digits', () => {
    expect(mobile().parse('+91 98765 43210')).toBe('9876543210');
    expect(() => mobile().parse('12345')).toThrow(ZodError);
  });

  it('email() trims and lowercases', () => {
    expect(email().parse('  Neha.Exec@IRIS.local ')).toBe('neha.exec@iris.local');
  });

  it('opt() treats blank as missing; clearable() treats blank as null', () => {
    const s = z.object({ a: opt(mobile()), b: clearable(mobile()) });
    expect(s.parse({ a: '', b: '' })).toEqual({ a: undefined, b: null });
    expect(s.parse({})).toEqual({ a: undefined, b: undefined });
    expect(() => s.parse({ a: '123' })).toThrow(ZodError);
  });

  it('pan/pf/aadhaar normalise', () => {
    expect(pan().parse('abcde1234f')).toBe('ABCDE1234F');
    expect(pf().parse('mh/ban/0012345/000/0012345')).toBe('MHBAN00123450000012345');
    const valid = withVerhoeff('98765432101');
    expect(aadhaar().parse(`${valid.slice(0, 4)} ${valid.slice(4, 8)} ${valid.slice(8)}`)).toBe(valid);
  });

  it('amount() and percent()', () => {
    expect(amount().parse('2500.50')).toBe(2500.5);
    expect(() => amount().parse('0')).toThrow(ZodError);
    expect(() => percent().parse(120)).toThrow(ZodError);
  });

  it('newPassword()', () => {
    expect(newPassword().parse('Welcome2026')).toBe('Welcome2026');
    expect(() => newPassword().parse('welcome!')).toThrow(ZodError);
  });

  it('endNotBefore() flags the end field', () => {
    const s = z
      .object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() })
      .superRefine(endNotBefore('from', 'to'));
    expect(s.safeParse({ from: '2026-01-10', to: '2026-01-09' }).success).toBe(false);
    expect(s.safeParse({ from: '2026-01-10', to: '2026-01-10' }).success).toBe(true);
    const res = s.safeParse({ from: '2026-01-10', to: '2026-01-01' });
    expect(res.success ? null : res.error.issues[0].path).toEqual(['to']);
  });

  it('validation errors include dotted paths for nested fields', () => {
    const s = z.object({ contacts: z.array(z.object({ phone: mobile() })) });
    const res = s.safeParse({ contacts: [{ phone: '9876543210' }, { phone: '123' }] });
    expect(res.success).toBe(false);
    if (res.success) return;
    const details = validationDetails(res.error);
    expect(details.fieldErrors['contacts.1.phone']).toEqual(['Enter a valid 10-digit mobile number']);
    expect(details.fieldErrors.contacts).toBeDefined(); // old key kept
  });
});
