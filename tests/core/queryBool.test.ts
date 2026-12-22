import { z } from 'zod';
import { queryBool } from '../../src/core/validation/queryBool';

describe('queryBool (query-string flags)', () => {
  const schema = z.object({ flag: queryBool().optional().default(false) });
  const parse = (flag: unknown) => schema.parse(flag === undefined ? {} : { flag }).flag;

  it('reads "false" as false — z.coerce.boolean() would say true', () => {
    expect(parse('false')).toBe(false);
    expect(parse('FALSE')).toBe(false);
    expect(parse('0')).toBe(false);
    expect(z.coerce.boolean().parse('false')).toBe(true); // the bug this replaces
  });

  it('reads "true"/"1"/booleans, defaults when missing, rejects junk', () => {
    expect(parse('true')).toBe(true);
    expect(parse('1')).toBe(true);
    expect(parse(true)).toBe(true);
    expect(parse(undefined)).toBe(false);
    expect(() => parse('yes')).toThrow();
  });
});
