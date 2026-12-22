import { z } from 'zod';

// A true/false query-string flag. Don't use z.coerce.boolean() for query
// params: it runs Boolean("false"), which is true, so `?active=false` would
// mean active. This accepts "true"/"false" (any case), "1"/"0" and real
// booleans, and rejects anything else.
export const queryBool = () =>
  z.preprocess((v) => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (s === 'true' || s === '1') return true;
      if (s === 'false' || s === '0') return false;
    }
    return v;
  }, z.boolean());
