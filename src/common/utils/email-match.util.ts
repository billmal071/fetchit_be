/**
 * Prisma filter for an email in any capitalisation: people type "Ada@…" for an account
 * registered as "ada@…". Insensitive `equals` runs as ILIKE, where `_` and `%` are wildcards,
 * so they are escaped; otherwise "john_doe@…" would also match "johnxdoe@…".
 */
export const emailMatch = (email: string) => ({
  equals: email.trim().replace(/[\\%_]/g, '\\$&'),
  mode: 'insensitive' as const,
});
