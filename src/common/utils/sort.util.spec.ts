import { resolveSortField } from './sort.util';

describe('resolveSortField', () => {
  const allowed = ['createdAt', 'email'] as const;

  it('returns an allowed field', () => {
    expect(resolveSortField('email', allowed, 'createdAt')).toBe('email');
  });

  it.each([undefined, 'foo', '__proto__', 'constructor'])('falls back for %s', (value) => {
    expect(resolveSortField(value, allowed, 'createdAt')).toBe('createdAt');
  });
});
