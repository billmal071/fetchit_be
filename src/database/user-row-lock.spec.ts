import { Prisma } from '@prisma/client';
import { lockUserRow } from './user-row-lock';

describe('lockUserRow', () => {
  it('bounds the transaction with SET LOCAL timeouts, then locks the user row', async () => {
    const calls: string[] = [];
    const tx = {
      $executeRawUnsafe: jest.fn(async (sql: string) => {
        calls.push(sql);
        return 0;
      }),
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push(`${strings.join('$')} [${values.join(',')}]`);
        return [];
      }),
    };

    await lockUserRow(tx as unknown as Prisma.TransactionClient, 'u1');

    expect(calls).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      "SET LOCAL statement_timeout = '8s'",
      "SET LOCAL idle_in_transaction_session_timeout = '10s'",
      'SELECT id FROM users WHERE id = $ FOR NO KEY UPDATE [u1]',
    ]);
  });
});
