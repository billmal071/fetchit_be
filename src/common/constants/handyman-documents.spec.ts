import { readFileSync } from 'fs';
import { join } from 'path';
import { REQUIRED_HANDYMAN_DOCUMENT_TYPES } from './handyman-documents';

describe('REQUIRED_HANDYMAN_DOCUMENT_TYPES', () => {
  it('matches the database trigger that guards the move to VERIFIED', () => {
    // The trigger is the backstop for writers that skip the app check (old
    // workers during a rolling reload); the two rules must not drift apart.
    const sql = readFileSync(
      join(
        __dirname,
        '../../../prisma/migrations/20261222120000_guard_handyman_verified/migration.sql',
      ),
      'utf8',
    );
    const listed = /d\.type IN \(([^)]*)\)/.exec(sql)?.[1] ?? '';
    const types = listed.split(',').map((t) => t.trim().replace(/'/g, ''));
    expect(types.sort()).toEqual([...REQUIRED_HANDYMAN_DOCUMENT_TYPES].sort());
    expect(sql).toContain(`) < ${REQUIRED_HANDYMAN_DOCUMENT_TYPES.length} OR EXISTS`);
  });
});
