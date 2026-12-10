import { isValidTrustProxy, parseTrustProxy } from './trust-proxy.util';

describe('trust-proxy util', () => {
  it.each(['loopback', 'false', '1', 'loopback, 10.0.0.0/8', '127.0.0.1', '::1', 'fc00::/7'])(
    'accepts %s',
    (value) => expect(isValidTrustProxy(value)).toBe(true),
  );

  it.each(['true', '', 'yes', 'loopback,', '10.0.0.0/33', '1.2.3.4/8/1', 'nope'])(
    'rejects %s',
    (value) => expect(isValidTrustProxy(value)).toBe(false),
  );

  it('converts to the value Express expects', () => {
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy(' loopback ')).toBe('loopback');
  });
});
