import { applyTrustProxy, isValidTrustProxy, parseTrustProxy } from './trust-proxy.util';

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

  describe('applyTrustProxy', () => {
    const originalTrustProxy = process.env.TRUST_PROXY;

    beforeEach(() => {
      delete process.env.TRUST_PROXY;
    });

    afterEach(() => {
      if (originalTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = originalTrustProxy;
    });

    const run = (value?: string) => {
      const set = jest.fn();
      applyTrustProxy({ set }, value);
      return set.mock.calls[0];
    };

    it.each(['', '   ', '\t', ' \t ', undefined])(
      'defaults to loopback for unset/whitespace-only %j',
      (value) => expect(run(value)).toEqual(['trust proxy', 'loopback']),
    );

    it('preserves explicit false and trims values', () => {
      expect(run('false')).toEqual(['trust proxy', false]);
      expect(run(' 2 ')).toEqual(['trust proxy', 2]);
    });
  });
});
