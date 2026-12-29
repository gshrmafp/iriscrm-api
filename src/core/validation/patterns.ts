/**
 * IRIS field rules — the single source for what a valid mobile number, PAN,
 * PIN code, … looks like, and the message shown when it isn't.
 *
 * THIS FILE IS COPIED VERBATIM INTO THREE PROJECTS:
 *   Irisbackend/src/core/validation/patterns.ts
 *   IrisFrontend/src/lib/validation/patterns.ts
 *   mobileapp/AppIris/src/utils/validation/patterns.ts
 * Edit one, copy it to the other two, then run
 *   node Irisbackend/scripts/check-validation-sync.mjs
 * (also part of the backend `lint` script). Keep it dependency-free — no zod,
 * no imports — so every project can use it as is.
 */

// ── Limits ───────────────────────────────────────────────────────────────────

export const LIMITS = {
  email: 254,
  personName: { min: 2, max: 80 },
  orgName: { min: 2, max: 120 },
  shortText: 120,
  address: 500,
  note: 400,
  longNote: 1000,
  reason: { min: 3, max: 500 },
  comment: 2000,
  password: { min: 8, max: 64 },
  amountMax: 999_999_999_999.99, // fits Decimal(14,2)
  age: { min: 18, max: 80 },
} as const;

// ── Patterns (applied to the normalised value) ───────────────────────────────

export const PATTERNS = {
  mobile: /^[6-9]\d{9}$/,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
  personName: /^[A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F .'-]*$/,
  pincode: /^[1-9]\d{5}$/,
  pan: /^[A-Z]{5}\d{4}[A-Z]$/,
  aadhaar: /^[2-9]\d{11}$/,
  ifsc: /^[A-Z]{4}0[A-Z0-9]{6}$/,
  bankAccount: /^\d{9,18}$/,
  uan: /^\d{12}$/,
  esic: /^\d{17}$/,
  pf: /^[A-Z]{2}[A-Z]{3}\d{7}\d{3}\d{7}$/,
  gstin: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
  passwordLetter: /[A-Za-z]/,
  passwordDigit: /\d/,
} as const;

// ── Messages ─────────────────────────────────────────────────────────────────

export const MESSAGES = {
  required: 'This field is required',
  mobile: 'Enter a valid 10-digit mobile number',
  email: 'Enter a valid email address',
  personName: `Use letters only (${LIMITS.personName.min}–${LIMITS.personName.max} characters)`,
  orgName: `Enter ${LIMITS.orgName.min}–${LIMITS.orgName.max} characters`,
  pincode: 'Enter a valid 6-digit PIN code',
  pan: 'Enter a valid PAN (e.g. ABCDE1234F)',
  aadhaar: 'Enter a valid 12-digit Aadhaar number',
  ifsc: 'Enter a valid IFSC (e.g. HDFC0001234)',
  bankAccount: 'Account number must be 9–18 digits',
  uan: 'UAN must be 12 digits',
  esic: 'ESIC number must be 17 digits',
  pf: 'Enter a valid PF number (e.g. MH/BAN/0012345/000/0012345)',
  gstin: 'Enter a valid 15-character GSTIN',
  amount: 'Enter an amount greater than 0',
  amountMax: 'Amount is too large',
  amountDecimals: 'Use at most 2 decimal places',
  percent: 'Enter a value between 0 and 100',
  password: `At least ${LIMITS.password.min} characters with a letter and a number`,
  passwordMax: `At most ${LIMITS.password.max} characters`,
  dateRange: "End date can't be before start date",
  dob: `Enter a valid date of birth (age ${LIMITS.age.min}–${LIMITS.age.max})`,
  futureDate: 'Choose a date in the future',
  pastDate: "Date can't be in the future",
  maxChars: (max: number) => `Keep it under ${max} characters`,
  minChars: (min: number) => `Enter at least ${min} characters`,
} as const;

// ── Normalisers (what we store) ──────────────────────────────────────────────

/** Keep digits only. */
export function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

/** Upper-case and drop spaces (PAN, IFSC, GSTIN). */
export function upperNoSpace(value: string): string {
  return value.replace(/\s/g, '').toUpperCase();
}

/**
 * Indian mobile → plain 10 digits. Strips spaces, dashes, brackets and a
 * leading +91 / 91 / 0, so pasted "+91 98765-43210" becomes "9876543210".
 */
export function normalizeMobile(value: string): string {
  let d = digitsOnly(value);
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d;
}

/** PF number without separators: "MH/BAN/0012345/000/0012345" → "MHBAN00123450000012345". */
export function normalizePf(value: string): string {
  return value.replace(/[\s/-]/g, '').toUpperCase();
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

// ── Checks ───────────────────────────────────────────────────────────────────

// Verhoeff checksum tables (used by Aadhaar).
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(num: string): boolean {
  let c = 0;
  const digits = num.split('').reverse();
  for (let i = 0; i < digits.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(digits[i])]];
  }
  return c === 0;
}

export const isMobile = (v: string) => PATTERNS.mobile.test(normalizeMobile(v));
export const isEmail = (v: string) => {
  const e = normalizeEmail(v);
  return e.length <= LIMITS.email && PATTERNS.email.test(e);
};
export const isPersonName = (v: string) => {
  const t = v.trim();
  return t.length >= LIMITS.personName.min && t.length <= LIMITS.personName.max && PATTERNS.personName.test(t);
};
export const isPincode = (v: string) => PATTERNS.pincode.test(v.trim());
export const isPan = (v: string) => PATTERNS.pan.test(upperNoSpace(v));
export const isAadhaar = (v: string) => {
  const d = digitsOnly(v);
  return PATTERNS.aadhaar.test(d) && verhoeffValid(d);
};
export const isIfsc = (v: string) => PATTERNS.ifsc.test(upperNoSpace(v));
export const isBankAccount = (v: string) => PATTERNS.bankAccount.test(v.replace(/\s/g, ''));
export const isUan = (v: string) => PATTERNS.uan.test(v.replace(/\s/g, ''));
export const isEsic = (v: string) => PATTERNS.esic.test(v.replace(/\s/g, ''));
export const isPf = (v: string) => PATTERNS.pf.test(normalizePf(v));
export const isGstin = (v: string) => PATTERNS.gstin.test(upperNoSpace(v));

/** Password rule for setting/changing a password (never applied at login). */
export function passwordProblem(v: string): string | null {
  if (v.length > LIMITS.password.max) return MESSAGES.passwordMax;
  if (v.length < LIMITS.password.min || !PATTERNS.passwordLetter.test(v) || !PATTERNS.passwordDigit.test(v)) {
    return MESSAGES.password;
  }
  return null;
}

/** Money: > 0, at most 2 decimals, within Decimal(14,2). Returns the problem or null. */
export function amountProblem(n: number, opts: { allowZero?: boolean } = {}): string | null {
  if (!Number.isFinite(n) || (opts.allowZero ? n < 0 : n <= 0)) return MESSAGES.amount;
  if (n > LIMITS.amountMax) return MESSAGES.amountMax;
  if (Math.round(n * 100) / 100 !== n) return MESSAGES.amountDecimals;
  return null;
}

/** Date of birth: in the past and age within LIMITS.age. */
export function isValidDob(d: Date, today: Date = new Date()): boolean {
  if (Number.isNaN(d.getTime()) || d > today) return false;
  const age = (today.getTime() - d.getTime()) / (365.25 * 24 * 3600 * 1000);
  return age >= LIMITS.age.min && age <= LIMITS.age.max;
}

// ── Typing helpers for inputs ────────────────────────────────────────────────

export type FieldKind =
  | 'mobile' | 'pincode' | 'aadhaar' | 'bankAccount' | 'uan' | 'esic'
  | 'pan' | 'ifsc' | 'gstin' | 'pf' | 'email' | 'amount' | 'percent' | 'personName';

/** Max characters a user may type for each kind (display length, separators allowed). */
export const INPUT_MAX_LENGTH: Record<FieldKind, number | undefined> = {
  mobile: 10, pincode: 6, aadhaar: 14, bankAccount: 18, uan: 12, esic: 17,
  pan: 10, ifsc: 11, gstin: 15, pf: 26, email: LIMITS.email, amount: 16, percent: 6,
  personName: LIMITS.personName.max,
};

/** Clean a value while the user types, so impossible characters never appear. */
export function sanitizeInput(kind: FieldKind, value: string): string {
  switch (kind) {
    case 'mobile':
      // Pasted "+91 98765 43210" keeps working; typing only accepts digits.
      return normalizeMobile(value).slice(0, 10);
    case 'pincode': case 'bankAccount': case 'uan': case 'esic':
      return digitsOnly(value).slice(0, INPUT_MAX_LENGTH[kind]);
    case 'aadhaar':
      return value.replace(/[^\d ]/g, '').slice(0, 14);
    case 'pan': case 'ifsc': case 'gstin':
      return upperNoSpace(value).replace(/[^A-Z0-9]/g, '').slice(0, INPUT_MAX_LENGTH[kind]);
    case 'pf':
      return value.toUpperCase().replace(/[^A-Z0-9/ ]/g, '').slice(0, 26);
    case 'amount': case 'percent': {
      const cleaned = value.replace(/[^\d.]/g, '');
      const [int, ...rest] = cleaned.split('.');
      return rest.length ? `${int}.${rest.join('').slice(0, 2)}` : int;
    }
    case 'email':
      return value.replace(/\s/g, '');
    case 'personName':
      return value.replace(/[^A-Za-z\u00C0-\u024F .'-]/g, '');
    default:
      return value;
  }
}

// ── Indian states & union territories (address dropdowns) ───────────────────

export const INDIAN_STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana',
  'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
  'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana',
  'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi',
  'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
] as const;

export const isIndianState = (v: string) => (INDIAN_STATES as readonly string[]).includes(v);
