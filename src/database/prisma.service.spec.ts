import { buildPrismaClientConfig, isNeonUrl, PrismaService } from './prisma.service';

/**
 * The deploy box has no outbound TCP 5432, so the Neon WebSocket adapter is
 * load-bearing: if it silently stops being installed, the app cannot reach the
 * database at all. Nothing else in the suite would notice — every other test
 * passes identically with or without the adapter — so assert the wiring here.
 */
describe('buildPrismaClientConfig', () => {
  const neonUrl =
    'postgresql://user:pass@ep-steep-pond-aboesafx-pooler.eu-west-2.aws.neon.tech/neondb?sslmode=require';
  const localUrl = 'postgresql://postgres:postgres@localhost:5432/fetchit_test?schema=public';

  it('installs the Neon adapter for a Neon URL', () => {
    const { options, adapter } = buildPrismaClientConfig(neonUrl);

    expect(adapter).not.toBeNull();
    expect(options).toHaveProperty('adapter', adapter);
  });

  it('uses the plain TCP driver for a non-Neon URL', () => {
    const { options, adapter } = buildPrismaClientConfig(localUrl);

    expect(adapter).toBeNull();
    expect(options).not.toHaveProperty('adapter');
  });

  it('falls back to the TCP driver when DATABASE_URL is missing or unparseable', () => {
    expect(buildPrismaClientConfig('').adapter).toBeNull();
    expect(buildPrismaClientConfig('not-a-url').adapter).toBeNull();
  });

  it('configures a connect timeout but no pool-wide client-side query timeout on the Neon pool', () => {
    const { adapter } = buildPrismaClientConfig(neonUrl);
    const pool = (adapter as unknown as { client: { options: Record<string, unknown> } }).client;
    expect(pool.options).toMatchObject({ connectionTimeoutMillis: 10_000 });
    // A client-side query_timeout rejects without cancelling the server
    // statement, so a slow write could commit after reporting failure.
    expect(pool.options).not.toHaveProperty('query_timeout');
  });

  it('always configures log definitions', () => {
    expect(buildPrismaClientConfig(neonUrl).options.log).toBeDefined();
    expect(buildPrismaClientConfig(localUrl).options.log).toBeDefined();
  });
});

describe('isNeonUrl', () => {
  it('matches on hostname, not anywhere in the URL', () => {
    expect(isNeonUrl('postgresql://u:p@ep-x.eu-west-2.aws.neon.tech/db')).toBe(true);
    // A password or database name containing the host must not flip the driver.
    expect(isNeonUrl('postgresql://u:neon.tech@localhost:5432/db')).toBe(false);
    expect(isNeonUrl('postgresql://u:p@localhost:5432/neon.tech')).toBe(false);
  });

  it('rejects a lookalike suffix', () => {
    expect(isNeonUrl('postgresql://u:p@evil-neon.tech.example.com/db')).toBe(false);
  });
});

describe('PrismaService.withProfileLock', () => {
  it('takes the profile row lock first, then runs the callback in the same transaction', async () => {
    const order: string[] = [];
    const tx = {
      $executeRawUnsafe: jest.fn(async (sql: string) => {
        order.push(`set:${sql}`);
        return 0;
      }),
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, id: string) => {
        order.push(`lock:${strings.join('?')}:${id}`);
        return [];
      }),
    };
    const service = Object.create(PrismaService.prototype) as PrismaService;
    const $transaction = jest.fn(async (fn: (t: unknown) => Promise<unknown>, _opts?: unknown) =>
      fn(tx),
    );
    Object.assign(service, { $transaction });

    const result = await service.withProfileLock('p-1', async (t) => {
      order.push('fn');
      expect(t).toBe(tx);
      return 'done';
    });

    expect(result).toBe('done');
    expect(order[0]).toContain('lock_timeout');
    // Server-side cap on a running statement, below the 10s transaction timeout.
    expect(order[1]).toContain('statement_timeout');
    expect(order[2]).toContain("idle_in_transaction_session_timeout = '10s'");
    expect(order[3]).toMatch(/FOR NO KEY UPDATE.*:p-1$/);
    expect(order[3]).toContain('handyman_profiles');
    expect(order[4]).toBe('fn');
    // Short transaction: bounded wait and runtime.
    expect($transaction.mock.calls[0][1]).toEqual({ maxWait: 5_000, timeout: 10_000 });
  });

  it('propagates callback errors so the transaction rolls back', async () => {
    const service = Object.create(PrismaService.prototype) as PrismaService;
    Object.assign(service, {
      $transaction: async (fn: (t: unknown) => Promise<unknown>) =>
        fn({ $queryRaw: jest.fn(), $executeRawUnsafe: jest.fn() }),
    });
    await expect(
      service.withProfileLock('p-1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('settles with the real outcome and never races the transaction against a timer', async () => {
    jest.useFakeTimers();
    try {
      let release: (() => void) | undefined;
      const tx = {
        $executeRawUnsafe: jest.fn(async () => 0),
        $queryRaw: jest.fn(() => new Promise<unknown[]>((r) => (release = () => r([])))),
      };
      const service = Object.create(PrismaService.prototype) as PrismaService;
      Object.assign(service, {
        $transaction: (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      });
      const cb = jest.fn(async () => 'x');

      let settled = false;
      const result = service.withProfileLock('p-1', cb).finally(() => (settled = true));
      // No caller-side deadline: a slow transaction is not rejected by a timer.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      expect(jest.getTimerCount()).toBe(0);

      release?.();
      await expect(result).resolves.toBe('x');
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
