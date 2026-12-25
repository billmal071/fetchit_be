import { advanceTokensValidAfter } from './tokens-valid-after.util';

describe('advanceTokensValidAfter', () => {
  it('only writes when the stored cutoff is null or older (never moves backwards)', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const cutoff = new Date('2026-01-01T00:00:00Z');

    await advanceTokensValidAfter({ user: { updateMany } } as never, 'u1', cutoff);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'u1',
        OR: [{ tokensValidAfter: null }, { tokensValidAfter: { lt: cutoff } }],
      },
      data: { tokensValidAfter: cutoff },
    });
  });

  it('simulated store: an older cutoff arriving after a newer one is a no-op', async () => {
    let stored: Date | null = null;
    const updateMany = jest.fn(
      async (args: {
        where: { OR: [unknown, { tokensValidAfter: { lt: Date } }] };
        data: { tokensValidAfter: Date };
      }) => {
        const lt = args.where.OR[1].tokensValidAfter.lt;
        if (stored === null || stored < lt) {
          stored = args.data.tokensValidAfter;
          return { count: 1 };
        }
        return { count: 0 };
      },
    );
    const tx = { user: { updateMany } } as never;
    const newer = new Date('2026-01-02T00:00:00Z');
    const older = new Date('2026-01-01T00:00:00Z');

    await advanceTokensValidAfter(tx, 'u1', newer);
    await advanceTokensValidAfter(tx, 'u1', older);

    expect(stored).toEqual(newer);
  });
});
