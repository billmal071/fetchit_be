/**
 * Returns `requested` when it is on the allowlist, otherwise `fallback`.
 * Keeps a client-supplied `sortBy` from reaching Prisma's `orderBy` as an
 * unknown column, which surfaces as a 500.
 */
export function resolveSortField<T extends string>(
  requested: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.find((field) => field === requested) ?? fallback;
}
