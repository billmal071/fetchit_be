import { maskEmail } from './mask.util';

describe('maskEmail', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
  });

  it('does not reveal the length of a one-character local part', () => {
    expect(maskEmail('j@example.com')).toBe('j***@example.com');
  });

  it('masks each recipient of a list', () => {
    expect(maskEmail(['jane@example.com', 'bob@test.org'])).toBe('j***@example.com, b***@test.org');
  });

  it('masks entirely what is not shaped like an address', () => {
    expect(maskEmail('not-an-email')).toBe('***');
    expect(maskEmail('@example.com')).toBe('***');
    expect(maskEmail('jane@')).toBe('***');
    expect(maskEmail('')).toBe('***');
    expect(maskEmail(undefined)).toBe('***');
    expect(maskEmail(null)).toBe('***');
  });
});
